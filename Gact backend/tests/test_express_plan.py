"""Tests for the Express planning API and CEO access, with an in-memory MongoDB (see conftest.py) and a stand-in for Claude."""
import asyncio
import copy
import json

import pytest

from api import claude_client
from api.express_plan import _Progress, plans
from tests.test_express_screens import BRD, bernard, client, empty, events, janet, new_intake, zain  # noqa: F401  (fixtures)

URL = "/api/gact/plan"
PARAMS = {"scope": 1, "builders": 2, "hoursPerDay": 6, "automation": 70, "reviewRounds": 2, "contingency": 10, "hourlyRate": 25, "otherCosts": 0}
GO = {"decision": "Go", "option": "Standard", "baseline": 1000, "cap": 1300, "hours": 60, "days": 9, "params": PARAMS}


def task(tid, **over):
    return {"id": tid, "title": f"Do {tid}", "detail": "d", "area": "Foundation", "priority": "M", "low": 4, "likely": 8, "high": 16,
            "agent_fit": "high", "requirements": [], "depends_on": [], **over}


ESTIMATE = {
    "summary": "A small build.",
    "tasks": [task("A", requirements=["BR-INS-001", "BR-NOPE-001"], depends_on=["C"]), task("B", depends_on=["A", "ghost", "B"], low=20, high=5), task("C", depends_on=["B"])],
    "risks": [{"risk": "r", "effect": "e", "mitigation": "m"}], "paid_services": [{"name": "Email", "why": "Codes"}], "assumptions": ["One product."],
}


class FakeClaude:
    def __init__(self):
        self.answer, self.calls = ESTIMATE, []

    async def stream_json(self, system, user_text, schema, **kw):
        self.calls.append(user_text)
        if isinstance(self.answer, Exception):
            raise self.answer
        text = json.dumps(self.answer)
        for i in range(0, len(text), 30):
            yield "delta", text[i:i + 30]
        yield "final", text


@pytest.fixture()
def claude(monkeypatch):
    fake = FakeClaude()
    monkeypatch.setattr(claude_client, "stream_json", fake.stream_json)
    asyncio.run(plans.delete_many({}))
    return fake


def estimate(client, who, iid):
    return events(client.post(f"{URL}/{iid}/estimate", headers=who))


def planned(client, who):
    iid = new_intake(client, who)
    return iid, estimate(client, who, iid)[-1][1]


def test_estimate_is_streamed_cleaned_and_stored(client, zain, claude):
    iid = new_intake(client, zain)
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404
    ev = estimate(client, zain, iid)
    assert ev[0] == ("start", {"sources": ["BRD"]}) and ev[-1][0] == "done"
    assert [t["title"] for n, d in ev if n == "tasks" for t in d["items"]] == ["Do A", "Do B", "Do C"]
    plan = ev[-1][1]
    assert "BR-INS-001" in claude.calls[0]
    assert [t["id"] for t in plan["tasks"]] == ["T01", "T02", "T03"]
    assert plan["tasks"][0]["requirements"] == ["BR-INS-001"] and plan["uncovered"] == ["BR-INS-002"]
    assert (plan["tasks"][1]["low"], plan["tasks"][1]["likely"], plan["tasks"][1]["high"]) == (5, 8, 20)
    # A waits for C, B for A, and C for B: the link that closes the circle is dropped.
    assert [t["depends_on"] for t in plan["tasks"]] == [["T03"], ["T01"], []]
    assert client.get(f"{URL}/{iid}", headers=zain).json() == plan


def test_a_failure_is_an_event_and_needs_a_brd(client, zain, claude):
    assert client.post(f"{URL}/{new_intake(client, zain, brd=None)}/estimate", headers=zain).status_code == 409
    claude.answer = RuntimeError("boom")
    iid = new_intake(client, zain)
    assert estimate(client, zain, iid)[-1] == ("error", {"message": "The work could not be estimated. Please try again."})
    claude.answer = {**ESTIMATE, "tasks": []}
    assert "could not be read" in estimate(client, zain, iid)[-1][1]["message"]


def test_tasks_and_settings_are_reviewed(client, zain, claude):
    iid, plan = planned(client, zain)
    tasks = [*plan["tasks"][:2], task("", title="Train staff", depends_on=["T02"])]
    r = client.put(f"{URL}/{iid}/tasks", headers=zain, json={"tasks": tasks, "revision": plan["revision"]}).json()
    assert [t["title"] for t in r["tasks"]] == ["Do A", "Do B", "Train staff"] and r["tasks"][0]["depends_on"] == [] and r["tasks"][2]["depends_on"] == ["T02"]
    assert client.put(f"{URL}/{iid}/tasks", headers=zain, json={"tasks": tasks, "revision": plan["revision"]}).status_code == 409
    settings = {"params": PARAMS, "name": "Mine", "target": None, "scenarios": [{"name": "Mine", "params": PARAMS, "source": "yours"}]}
    assert client.put(f"{URL}/{iid}/settings", headers=zain, json=settings).json()["settings"] == settings
    assert client.put(f"{URL}/{iid}/settings", headers=zain, json={**settings, "params": {**PARAMS, "hourlyRate": 0}}).status_code == 422


def test_only_the_ceo_decides_and_a_go_locks_the_plan(client, zain, janet, bernard, claude):
    iid, plan = planned(client, zain)
    body = {**GO, "revision": plan["revision"]}
    assert client.post(f"{URL}/{iid}/decision", headers=zain, json=body).status_code == 403
    assert client.post(f"{URL}/{iid}/decision", headers=janet, json=body).status_code == 403
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404
    assert client.post(f"{URL}/{iid}/decision", headers=bernard, json={**body, "cap": None}).status_code == 422
    assert client.post(f"{URL}/{iid}/decision", headers=bernard, json={"decision": "No-go", "option": "Standard", "revision": plan["revision"]}).status_code == 422
    done = client.post(f"{URL}/{iid}/decision", headers=bernard, json=body).json()
    assert done["decision"]["decision"] == "Go" and done["decision"]["cap"] == 1300 and done["decision"]["by"] == "Bernard George"
    # The owner sees it, and nobody changes an approved plan, not even the CEO.
    assert client.get(f"{URL}/{iid}", headers=zain).json()["decision"]["decision"] == "Go"
    for who in (zain, bernard):
        assert client.put(f"{URL}/{iid}/tasks", headers=who, json={"tasks": plan["tasks"], "revision": done["revision"]}).status_code == 409
        assert client.post(f"{URL}/{iid}/estimate", headers=who).status_code == 409
    pivot = client.post(f"{URL}/{iid}/decision", headers=bernard, json={"decision": "Pivot", "option": "Standard", "reason": "Smaller first", "revision": done["revision"]}).json()
    assert [d["decision"] for d in pivot["decisions"]] == ["Go", "Pivot"] and pivot["decision"]["cap"] is None
    assert client.put(f"{URL}/{iid}/tasks", headers=zain, json={"tasks": plan["tasks"], "revision": pivot["revision"]}).status_code == 200


def test_no_go_on_an_estimate_that_is_out_of_date(client, zain, bernard, claude):
    iid, plan = planned(client, zain)
    client.put(f"/api/gact/brd/{iid}", headers=zain, json={"html": BRD + "<p>More</p>"})
    assert client.get(f"{URL}/{iid}", headers=zain).json()["outdated"] is True
    assert client.post(f"{URL}/{iid}/decision", headers=bernard, json={**GO, "revision": plan["revision"]}).status_code == 409


def test_the_ceo_edits_the_documents_of_any_project(client, zain, janet, bernard, claude):
    iid = new_intake(client, zain)
    assert client.get(f"/api/gact/brd/{iid}", headers=janet).status_code == 404
    assert client.put(f"/api/gact/brd/{iid}", headers=bernard, json={"html": BRD + "<p>From the CEO</p>"}).status_code == 200
    assert "From the CEO" in client.get(f"/api/gact/brd/{iid}", headers=zain).json()["html"]  # one document, not a copy
    assert estimate(client, bernard, iid)[-1][0] == "done"
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 200


def test_progress_sends_each_task_once():
    p, text, got = _Progress(), json.dumps(ESTIMATE), []
    for i in range(0, len(text), 9):
        got += p.feed(text[i:i + 9])
    assert got == copy.deepcopy(ESTIMATE["tasks"])


LIST = "/api/gact/approvals"
SENT = {k: v for k, v in GO.items() if k != "decision"}


def send(client, who, iid, plan, **over):
    return client.post(f"{URL}/{iid}/request", headers=who, json={**SENT, "note": "Ready", "revision": plan["revision"], **over})


def test_a_plan_from_any_user_reaches_the_ceo_and_the_answer_comes_back(client, zain, janet, bernard, claude):
    one, plan = planned(client, zain)
    two, other = planned(client, janet)
    assert client.get(LIST, headers=bernard).json() == {"waiting": [], "answered": []}  # estimated, but not sent
    sent = send(client, zain, one, plan).json()
    assert sent["request"]["by"] == "Zain Israr" and sent["request"]["cap"] == 1300 and sent["request"]["note"] == "Ready" and sent["decision"] is None
    assert send(client, janet, two, other).status_code == 200
    seen = client.get(LIST, headers=bernard).json()
    assert [(w["kind"], w["intake_id"], w["owner"], w["what"], w["cap"], w["answer"]) for w in seen["waiting"]] == [
        ("plan", one, "Zain Israr", "Standard plan", 1300, None), ("plan", two, "Janet James", "Standard plan", 1300, None)]
    assert client.get(f"{LIST}/count", headers=bernard).json() == {"waiting": 2}
    # Everyone else sees only their own.
    assert [w["intake_id"] for w in client.get(LIST, headers=zain).json()["waiting"]] == [one]
    assert client.get(f"{LIST}/count", headers=janet).json() == {"waiting": 1}
    assert client.post(f"{URL}/{two}/request", headers=zain, json={**SENT, "revision": 1}).status_code == 404

    done = client.post(f"{URL}/{one}/decision", headers=bernard, json={**GO, "revision": sent["revision"]}).json()
    assert done["request"] is None and done["decision"]["sent_by"] == "Zain Israr"
    mine = client.get(LIST, headers=zain).json()
    assert mine["waiting"] == [] and mine["answered"][0]["answer"] == "approved" and mine["answered"][0]["by"] == "Bernard George" and mine["answered"][0]["owner"] == "Zain Israr"
    assert send(client, zain, one, done).status_code == 409  # approved plans are locked
    rejected = client.post(f"{URL}/{two}/decision", headers=bernard, json={"decision": "Pivot", "option": "Standard", "reason": "Cheaper", "revision": other["revision"] + 1})
    assert rejected.status_code == 200 and client.get(f"{LIST}/count", headers=bernard).json() == {"waiting": 0}
    assert [(a["intake_id"], a["answer"]) for a in client.get(LIST, headers=bernard).json()["answered"]] == [(two, "changes"), (one, "approved")]
    assert send(client, janet, two, rejected.json()).status_code == 200  # changed and sent again


def test_the_ceo_never_approves_something_else_than_was_shown(client, zain, bernard, claude):
    iid, plan = planned(client, zain)
    assert send(client, zain, iid, plan, cap=900).status_code == 422
    sent = send(client, zain, iid, plan).json()
    assert send(client, zain, iid, plan).status_code == 409  # an old page
    again = send(client, zain, iid, sent, cap=2000).json()
    assert client.post(f"{URL}/{iid}/decision", headers=bernard, json={**GO, "revision": sent["revision"]}).status_code == 409
    # Changed tasks, a new estimate and taking it back all remove it from the CEO's list.
    changed = client.put(f"{URL}/{iid}/tasks", headers=zain, json={"tasks": plan["tasks"], "revision": again["revision"]}).json()
    assert changed["request"] is None
    assert send(client, zain, iid, changed).json()["request"]
    assert estimate(client, zain, iid)[-1][1]["request"] is None
    sent = send(client, zain, iid, client.get(f"{URL}/{iid}", headers=zain).json()).json()
    back = client.delete(f"{URL}/{iid}/request", headers=zain, params={"revision": sent["revision"]})
    assert back.json()["request"] is None and client.delete(f"{URL}/{iid}/request", headers=zain, params={"revision": back.json()["revision"]}).status_code == 409
    client.put(f"/api/gact/brd/{iid}", headers=zain, json={"html": BRD + "<p>More</p>"})
    assert send(client, zain, iid, back.json()).status_code == 409  # a document changed


def test_deleted_projects_and_other_accounts(client, zain, bernard, claude):
    iid, plan = planned(client, zain)
    send(client, zain, iid, plan)
    assert client.delete(f"/api/gact/intakes/{iid}", headers=zain).status_code == 204
    assert client.get(LIST, headers=bernard).json()["waiting"] == [] and client.get(f"{LIST}/count", headers=bernard).json() == {"waiting": 0}
    assert client.get(LIST).status_code in (401, 403)
