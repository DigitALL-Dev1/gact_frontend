"""Tests for the test centre API, with an in-memory MongoDB (see conftest.py) and a stand-in for Claude."""
import asyncio
import copy

import pytest

from api.express_tests import test_lists as lists
from tests.test_express_build import decide, give, no_boards, one, post as board_post  # noqa: F401  (fixtures)
from tests.test_express_plan import claude, estimate, planned  # noqa: F401  (fixtures)
from tests.test_express_screens import BRD, bernard, client, empty, events, janet, new_intake, zain  # noqa: F401  (fixtures)

URL = "/api/gact/tests"


def case(tid, **over):
    return {"id": tid, "title": f"Check {tid}", "area": "Sign in", "priority": "M", "as_role": "Officer", "device": "any", "before": "",
            "steps": ["Open the page", "Press Save"], "expected": "It is refused.", "requirements": ["BR-INS-001", "BR-NOPE-001"], **over}


ANSWER = {"tests": [case("TC01"), case("TC02", priority="S", requirements=[]), case("TC03")], "before_you_start": ["Two test accounts"]}
PASS = {"result": "pass", "tester": "Sara"}
FAIL = {"result": "fail", "tester": "Sara", "note": "It was saved"}


@pytest.fixture(autouse=True)
def no_lists():
    asyncio.run(lists.delete_many({}))


def write(client, who, iid):
    return events(client.post(f"{URL}/{iid}/write", headers=who))


@pytest.fixture()
def listed(client, zain, claude):
    claude.answer = ANSWER
    iid = new_intake(client, zain)
    assert write(client, zain, iid)[-1][0] == "done"
    return iid


def result(client, who, iid, tid, body):
    return client.post(f"{URL}/{iid}/items/{tid}/result", headers=who, json=body)


def states(data):
    return {t["id"]: t["state"] for t in data["tests"]}


def test_the_checklist_is_streamed_and_stored(client, zain, janet, claude):
    claude.answer = ANSWER
    iid = new_intake(client, zain)
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404
    ev = write(client, zain, iid)
    assert [t["title"] for n, d in ev if n == "tests" for t in d["items"]] == ["Check TC01", "Check TC02", "Check TC03"]
    data = ev[-1][1]
    assert "BR-INS-001" in claude.calls[-1] and "earlier_checklist" not in claude.calls[-1]
    assert data["tests"][0]["requirements"] == ["BR-INS-001"] and data["uncovered"] == ["BR-INS-002"]
    assert states(data) == {"TC01": "todo", "TC02": "todo", "TC03": "todo"} and data["blocking"] == ["TC01", "TC03"] and not data["ready"]
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404
    claude.answer = RuntimeError("boom")
    assert write(client, zain, iid)[-1][0] == "error"
    assert client.get(f"{URL}/{iid}", headers=zain).json()["tests"] == data["tests"]  # the old list stays


def test_a_person_passes_and_fails_tests(client, zain, listed):
    assert result(client, zain, listed, "TC01", {**FAIL, "note": " "}).status_code == 422
    assert result(client, zain, listed, "TC01", {**PASS, "tester": ""}).status_code == 422
    data = result(client, zain, listed, "TC01", PASS).json()
    assert data["tests"][0]["runs"][0]["tester"] == "Sara" and data["tests"][0]["runs"][0]["by"] == "Zain Israr" and data["blocking"] == ["TC03"]
    data = result(client, zain, listed, "TC03", FAIL).json()
    assert states(data)["TC03"] == "fail" and data["tests"][2]["fix_task"] == "" and not data["has_board"]
    assert client.post(f"{URL}/{listed}/items/TC03/fix", headers=zain).status_code == 409  # no board yet
    data = result(client, zain, listed, "TC03", PASS).json()
    assert data["ready"] and len(data["tests"][2]["runs"]) == 2  # a "should" test that is not done does not block


def test_a_failed_test_becomes_a_fix_task_and_comes_back(client, zain, bernard, claude):
    iid, _ = planned(client, zain)
    decide(client, bernard, iid)
    client.post(f"/api/gact/build/{iid}/sync", headers=zain)
    claude.answer = ANSWER
    write(client, zain, iid)
    data = result(client, zain, iid, "TC01", FAIL).json()
    assert data["tests"][0]["fix_task"] == "F01"
    board = client.get(f"/api/gact/build/{iid}", headers=zain)
    fix = one(board, "F01")
    assert fix["title"] == "Fix: Check TC01" and "It was saved" in fix["detail"] and fix["fix_for"] == "TC01" and board.json()["totals"]["expected"] == pytest.approx(1000)
    give(client, zain, iid, "F01", "Ali")
    for a, b in (("todo", "building"), ("building", "testing"), ("testing", "checking")):
        board_post(client, zain, iid, "F01", "move", at=a, to=b)
    assert states(client.get(f"{URL}/{iid}", headers=zain).json())["TC01"] == "fail"
    board_post(client, zain, iid, "F01", "move", at="checking", to="done", checker="Sara")
    data = client.get(f"{URL}/{iid}", headers=zain).json()
    assert states(data)["TC01"] == "retest" and "TC01" in data["blocking"]
    # It fails again: the same task goes back, no second one is made.
    assert states(result(client, zain, iid, "TC01", FAIL).json())["TC01"] == "fail"
    board = client.get(f"/api/gact/build/{iid}", headers=zain)
    assert one(board, "F01")["step"] == "todo" and [t["id"] for t in board.json()["tasks"]].count("F01") == 1 and "(again)" in one(board, "F01")["history"][-1]["text"]
    # A new plan leaves fix tasks alone.
    decide(client, bernard, iid, decision="Pivot", reason="x", baseline=None, cap=None, hours=None, days=None, params=None)
    decide(client, bernard, iid)
    assert one(client.post(f"/api/gact/build/{iid}/sync", headers=zain), "F01")["dropped"] is False


def test_a_fix_task_can_be_made_later(client, zain, bernard, claude):
    iid, _ = planned(client, zain)
    claude.answer = ANSWER
    write(client, zain, iid)
    result(client, zain, iid, "TC01", FAIL)
    decide(client, bernard, iid)
    client.post(f"/api/gact/build/{iid}/sync", headers=zain)
    assert client.post(f"{URL}/{iid}/items/TC01/fix", headers=zain).json()["tests"][0]["fix_task"] == "F01"
    assert client.post(f"{URL}/{iid}/items/TC01/fix", headers=zain).status_code == 409
    assert client.post(f"{URL}/{iid}/items/TC02/fix", headers=zain).status_code == 409


def test_people_change_the_list(client, zain, listed):
    new = {k: v for k, v in case("x", title="By hand").items() if k != "id"}
    data = client.post(f"{URL}/{listed}/items", headers=zain, json=new).json()
    assert data["tests"][-1]["id"] == "TC04" and data["tests"][-1]["by_hand"]
    result(client, zain, listed, "TC01", PASS)
    fields = {k: v for k, v in case("x").items() if k != "id"}
    assert states(client.patch(f"{URL}/{listed}/items/TC01", headers=zain, json={**fields, "title": "Clearer"}).json())["TC01"] == "pass"
    data = client.patch(f"{URL}/{listed}/items/TC01", headers=zain, json={**fields, "expected": "Something else."}).json()
    assert states(data)["TC01"] == "todo" and len(data["tests"][0]["runs"]) == 1  # must be done again
    assert "TC02" not in states(client.delete(f"{URL}/{listed}/items/TC02", headers=zain).json())
    assert client.patch(f"{URL}/{listed}/items/TC01", headers=zain, json={**fields, "steps": []}).status_code == 422


def test_writing_again_keeps_results_that_still_count(client, zain, listed, claude):
    client.post(f"{URL}/{listed}/items", headers=zain, json={k: v for k, v in case("x", title="By hand").items() if k != "id"})
    for tid in ("TC01", "TC03"):
        result(client, zain, listed, tid, PASS)
    client.put(f"/api/gact/brd/{listed}", headers=zain, json={"html": BRD + "<p>More</p>"})
    assert client.get(f"{URL}/{listed}", headers=zain).json()["outdated"] is True
    again = copy.deepcopy(ANSWER)
    again["tests"] = [case("TC01"), case("TC03", steps=["Another way"]), case("TC99", title="New one"), case("TC01", title="Same id twice")]
    claude.answer = again
    data = write(client, zain, listed)[-1][1]
    assert "earlier_checklist" in claude.calls[-1] and data["outdated"] is False
    got = {t["title"]: (t["id"], t["state"]) for t in data["tests"]}
    assert got["Check TC01"] == ("TC01", "pass") and got["Check TC03"] == ("TC03", "todo") and got["By hand"] == ("TC04", "todo")
    assert len({t["id"] for t in data["tests"]}) == 5


def test_only_the_ceo_releases_anyway_and_not_for_later_failures(client, zain, bernard, listed):
    result(client, zain, listed, "TC01", FAIL)
    assert client.post(f"{URL}/{listed}/waiver", headers=zain, json={"reason": "Small"}).status_code == 403
    assert client.post(f"{URL}/{listed}/waiver", headers=bernard, json={"reason": " "}).status_code == 422
    data = client.post(f"{URL}/{listed}/waiver", headers=bernard, json={"reason": "Fixed next week"}).json()
    assert data["ready"] and data["waiver"]["by"] == "Bernard George" and set(data["waiver"]["covers"]) == {"TC01", "TC03"}
    assert client.post(f"{URL}/{listed}/waiver", headers=bernard, json={"reason": "Again"}).status_code == 409
    data = result(client, zain, listed, "TC03", FAIL).json()
    assert not data["ready"] and data["blocking"] == ["TC03"]
