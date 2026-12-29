"""Tests for the release API, with an in-memory MongoDB (see conftest.py) and a stand-in for Claude."""
import asyncio

import pytest

from api.express_release import _next_version, releases
from tests.test_express_build import decide, give, no_boards, post as board_post  # noqa: F401  (fixtures)
from tests.test_express_plan import GO, claude, planned  # noqa: F401  (fixtures)
from tests.test_express_screens import BRD, bernard, client, empty, janet, new_intake, zain  # noqa: F401  (fixtures)
from tests.test_express_tests import ANSWER, FAIL, PASS, no_lists, result, write  # noqa: F401  (fixtures)

URL = "/api/gact/release"
DRAFT = {"version": "1.0", "notes": "You can record problems.", "rollback": "Start the old version again."}


@pytest.fixture(autouse=True)
def no_releases():
    asyncio.run(releases.delete_many({}))


def get(client, who, iid):
    r = client.get(f"{URL}/{iid}", headers=who)
    assert r.status_code == 200, r.text
    return r.json()


def act(client, who, iid, action, **body):
    return client.post(f"{URL}/{iid}/{action}", headers=who, json=body)


def failing(data):
    return [c["id"] for c in data["checks"] if c["must"] and not c["ok"]]


def finish(client, who, iid, tid):
    give(client, who, iid, tid, "Ali")
    for a, b in (("todo", "building"), ("building", "testing"), ("testing", "checking")):
        board_post(client, who, iid, tid, "move", at=a, to=b)
    assert board_post(client, who, iid, tid, "move", at="checking", to="done", checker="Sara").status_code == 200


@pytest.fixture()
def built(client, zain, bernard, claude):
    """A project with a Go, every task done and every must-pass test passed."""
    iid, _ = planned(client, zain)
    decide(client, bernard, iid)
    client.post(f"/api/gact/build/{iid}/sync", headers=zain)
    for tid in ("T01", "T02", "T03"):
        finish(client, zain, iid, tid)
    claude.answer = ANSWER
    write(client, zain, iid)
    for tid in ("TC01", "TC03"):
        result(client, zain, iid, tid, PASS)
    return iid


def approved(client, zain, bernard, iid, **over):
    draft = {**DRAFT, **over}
    r = client.put(f"{URL}/{iid}/draft", headers=zain, json=draft)
    assert r.status_code == 200, r.text
    r = act(client, bernard, iid, "approve", version=draft["version"])
    assert r.status_code == 200, r.text
    return r.json()


def test_an_empty_project_shows_what_is_missing(client, zain, janet):
    iid = new_intake(client, zain)
    data = get(client, zain, iid)
    assert failing(data) == ["go", "tasks", "tests", "notes", "rollback"] and data["next_version"] == "1.0" and not data["can_approve"]
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404


def test_the_checks_follow_the_other_pages(client, zain, bernard, built):
    assert failing(get(client, zain, built)) == ["notes", "rollback"]
    client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT)
    assert get(client, zain, built)["can_approve"] is True
    result(client, zain, built, "TC01", FAIL)  # also makes a fix task, which the test check stands for
    assert failing(get(client, zain, built)) == ["tests"]
    assert "Not ready yet" in act(client, bernard, built, "approve", version="1.0").json()["detail"]
    result(client, zain, built, "TC01", PASS)
    board_post(client, zain, built, "T01", "move", at="done", to="building", reason="Broken")
    data = get(client, zain, built)
    assert failing(data) == ["tasks"] and "2 of 3" in next(c for c in data["checks"] if c["id"] == "tasks")["detail"]
    client.put(f"/api/gact/brd/{built}", headers=zain, json={"html": BRD + "<p>More</p>"})
    assert "current-tests" in failing(get(client, zain, built))


def test_only_the_ceo_approves_what_is_on_the_page(client, zain, bernard, built):
    client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT)
    assert act(client, zain, built, "approve", version="1.0").status_code == 403
    assert act(client, bernard, built, "approve", version="1.1").status_code == 409
    data = act(client, bernard, built, "approve", version="1.0").json()
    assert data["current"]["status"] == "approved" and data["current"]["approval"]["by"] == "Bernard George" and len(data["current"]["approval"]["checks"]) == 7
    assert client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT).status_code == 409  # approved text cannot change
    data = act(client, zain, built, "reopen", version="1.0").json()
    assert data["current"]["status"] == "draft" and data["current"]["approval"] is None


def test_going_online_and_back(client, zain, bernard, built):
    client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT)
    assert act(client, zain, built, "live", version="1.0", person="Ali").status_code == 409  # not approved
    act(client, bernard, built, "approve", version="1.0")
    result(client, zain, built, "TC03", FAIL)
    assert "after the approval" in act(client, zain, built, "live", version="1.0", person="Ali").json()["detail"]
    result(client, zain, built, "TC03", PASS)
    assert act(client, zain, built, "live", version="1.0", person="Ali", url="javascript:alert(1)").status_code == 422
    data = act(client, zain, built, "live", version="1.0", person="Ali", url="https://app.example.com").json()
    assert data["current"] is None and data["history"][0]["status"] == "live" and data["next_version"] == "1.1"
    fresh = next(c for c in data["checks"] if c["id"] == "fresh")
    assert not fresh["ok"] and not fresh["must"]  # shown, but it does not stop the next version
    assert client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT).status_code == 409  # 1.0 is used
    approved(client, zain, bernard, built, version="1.1")
    data = act(client, zain, built, "live", version="1.1", person="Ali").json()
    assert [(r["version"], r["status"]) for r in data["history"]] == [("1.1", "live"), ("1.0", "replaced")]
    assert act(client, zain, built, "back", version="1.1", person="Ali", reason=" ").status_code == 422
    data = act(client, zain, built, "back", version="1.1", person="Ali", reason="People could not sign in").json()
    assert [(r["version"], r["status"]) for r in data["history"]] == [("1.1", "taken_back"), ("1.0", "live")]
    assert act(client, zain, built, "back", version="1.1", person="Ali", reason="Again").status_code == 409


def test_the_ai_only_drafts_the_note(client, zain, claude, built):
    claude.answer = {"summary": "A tool for officers.", "new": ["You can record a problem.", "- You can see builds."], "good_to_know": []}
    r = act(client, zain, built, "notes")
    assert r.json() == {"notes": "A tool for officers.\n\n- You can record a problem.\n- You can see builds."}
    assert "Do A" in claude.calls[-1] and get(client, zain, built)["current"] is None
    empty_one = new_intake(client, zain)
    assert act(client, zain, empty_one, "notes").status_code == 409


def test_version_numbers():
    r = lambda v: {"version": v}  # noqa: E731
    assert _next_version([]) == "1.0" and _next_version([r("1.9"), r("1.10"), r("1.2.3")]) == "1.11"


LIST = "/api/gact/approvals"


def waiting(client, who):
    data = client.get(LIST, headers=who).json()["waiting"]
    assert client.get(f"{LIST}/count", headers=who).json() == {"waiting": len(data)}
    return [(w["kind"], w["intake_id"], w["what"], w["by"]) for w in data]


def test_a_release_goes_to_the_ceo_and_the_answer_comes_back(client, zain, janet, bernard, built):
    client.put(f"{URL}/{built}/draft", headers=zain, json={**DRAFT, "notes": ""})
    assert "Not ready yet" in act(client, zain, built, "request", version="1.0").json()["detail"]
    client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT)
    assert waiting(client, bernard) == []
    sent = act(client, zain, built, "request", version="1.0", note="Please check").json()
    assert sent["current"]["request"]["note"] == "Please check" and sent["current"]["status"] == "draft"
    assert waiting(client, bernard) == waiting(client, zain) == [("release", built, "Version 1.0", "Zain Israr")] and waiting(client, janet) == []
    row = client.get(LIST, headers=bernard).json()["waiting"][0]
    assert row["owner"] == "Zain Israr" and row["product"] == sent["product"]
    assert act(client, janet, built, "request", version="1.0").status_code == 404

    assert act(client, zain, built, "refuse", version="1.0", reason="No").status_code == 403
    assert act(client, bernard, built, "refuse", version="1.0", reason=" ").status_code == 422
    no = act(client, bernard, built, "refuse", version="1.0", reason="Explain the way back").json()
    assert no["current"]["request"] is None and no["current"]["refused"]["reason"] == "Explain the way back" and waiting(client, bernard) == []
    answers = [(a["kind"], a["answer"]) for a in client.get(LIST, headers=zain).json()["answered"]]
    assert answers == [("release", "changes"), ("plan", "approved")]

    saved = client.put(f"{URL}/{built}/draft", headers=zain, json={**DRAFT, "rollback": "1. Stop. 2. Start the old one."}).json()
    assert saved["current"]["refused"]  # the reason stays until the CEO approves
    act(client, zain, built, "request", version="1.0")
    done = act(client, bernard, built, "approve", version="1.0").json()["current"]
    assert done["approval"]["sent_by"] == "Zain Israr" and done["request"] is None and done["refused"] is None and waiting(client, bernard) == []
    latest = client.get(LIST, headers=bernard).json()["answered"][0]
    assert (latest["kind"], latest["answer"], latest["by"]) == ("release", "approved", "Bernard George")
    act(client, zain, built, "live", version="1.0", person="Ali")
    assert client.get(LIST, headers=bernard).json()["answered"][0]["what"] == "Version 1.0"  # still there when it is online


def test_the_ceo_answers_the_text_that_was_shown(client, zain, bernard, built):
    client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT)
    seen = act(client, zain, built, "request", version="1.0").json()
    client.put(f"{URL}/{built}/draft", headers=zain, json={**DRAFT, "notes": "Something else"})
    assert waiting(client, bernard) == []  # new text has to be sent again
    act(client, zain, built, "request", version="1.0")
    for action, body in (("approve", {}), ("refuse", {"reason": "No"})):
        assert act(client, bernard, built, action, version="1.0", revision=seen["revision"], **body).status_code == 409
    back = client.delete(f"{URL}/{built}/request", headers=zain, params={"version": "1.0"})
    assert back.status_code == 200 and back.json()["current"]["request"] is None and waiting(client, bernard) == []
    assert act(client, bernard, built, "approve", version="1.0", revision=back.json()["revision"]).status_code == 200


def test_approvals_follow_the_modules_of_the_account(client, zain, built):
    from api.gact_db import accounts
    client.put(f"{URL}/{built}/draft", headers=zain, json=DRAFT)
    act(client, zain, built, "request", version="1.0")
    who = client.get("/api/gact/auth/me", headers=zain).json()["id"]
    try:
        for modules, kinds in ((["Verify and test"], {"release"}), (["Design and invest"], {"plan"}), (["Home"], None)):
            asyncio.run(accounts.update_one({"_id": who}, {"$set": {"modules": modules}}))
            r = client.get(LIST, headers=zain)
            if kinds is None:
                assert r.status_code == 403
            else:
                assert {a["kind"] for a in r.json()["waiting"] + r.json()["answered"]} == kinds
    finally:
        asyncio.run(accounts.update_one({"_id": who}, {"$unset": {"modules": ""}}))
