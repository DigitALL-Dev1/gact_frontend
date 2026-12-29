"""Tests for the build board API, with an in-memory MongoDB (see conftest.py) and a stand-in for Claude."""
import asyncio
from datetime import datetime, timezone

import pytest

from api.express_build import _working_days, builds
from tests.test_express_plan import GO, PARAMS, claude, planned  # noqa: F401  (fixtures)
from tests.test_express_screens import bernard, client, empty, janet, new_intake, zain  # noqa: F401  (fixtures)

URL = "/api/gact/build"


@pytest.fixture(autouse=True)
def no_boards():
    asyncio.run(builds.delete_many({}))


def decide(client, bernard, iid, **over):
    revision = client.get(f"/api/gact/plan/{iid}", headers=bernard).json()["revision"]
    r = client.post(f"/api/gact/plan/{iid}/decision", headers=bernard, json={**GO, "revision": revision, **over})
    assert r.status_code == 200, r.text


PIVOT = {"decision": "Pivot", "reason": "Change it", "baseline": None, "cap": None, "hours": None, "days": None, "params": None}


@pytest.fixture()
def board(client, zain, bernard, claude):
    """A project with a Go and its three tasks, each planned at 8 hours, on the board."""
    iid, _ = planned(client, zain)
    decide(client, bernard, iid)
    r = client.post(f"{URL}/{iid}/sync", headers=zain)
    assert r.status_code == 200, r.text
    return iid


def post(client, who, iid, tid, action, **body):
    return client.post(f"{URL}/{iid}/tasks/{tid}/{action}", headers=who, json=body)


def give(client, who, iid, tid, person):
    return client.patch(f"{URL}/{iid}/tasks/{tid}", headers=who, json={"person": person})


def one(r, tid):
    assert r.status_code == 200, r.text
    return next(t for t in r.json()["tasks"] if t["id"] == tid)


def test_nothing_moves_before_the_go(client, zain, bernard, claude):
    iid = new_intake(client, zain)
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404
    iid, _ = planned(client, zain)
    b = client.get(f"{URL}/{iid}", headers=zain).json()
    assert b["open"] is False and b["tasks"] == [] and b["gate"] is None
    assert client.post(f"{URL}/{iid}/sync", headers=zain).status_code == 409
    decide(client, bernard, iid)
    b = client.get(f"{URL}/{iid}", headers=zain).json()
    assert b["open"] and b["needs_sync"] and not b["has_board"]


def test_the_board_has_the_approved_tasks(client, zain, janet, board):
    b = client.get(f"{URL}/{board}", headers=zain).json()
    assert [t["id"] for t in b["tasks"]] == ["T01", "T02", "T03"] and not b["needs_sync"]
    assert b["totals"]["cap"] == 1300 and b["totals"]["expected"] == pytest.approx(1000) and b["totals"]["day"] in (0, 1)
    assert sum(t["planned_cost"] for t in b["tasks"]) == pytest.approx(1000)
    assert "Zain Israr" in b["people"]
    assert client.get(f"{URL}/{board}", headers=janet).status_code == 404


def test_a_task_goes_through_every_step(client, zain, board):
    start = {"at": "todo", "to": "building"}
    assert "who does this" in post(client, zain, board, "T01", "move", **start).json()["detail"]
    give(client, zain, board, "T01", "Ali")
    assert one(post(client, zain, board, "T01", "move", **start), "T01")["step"] == "building"
    assert post(client, zain, board, "T01", "move", **start).status_code == 409  # already moved
    assert post(client, zain, board, "T01", "move", at="building", to="done").status_code == 409  # no skipping
    post(client, zain, board, "T01", "move", at="building", to="testing")
    post(client, zain, board, "T01", "move", at="testing", to="checking")
    assert "Say who checked" in post(client, zain, board, "T01", "move", at="checking", to="done").json()["detail"]
    assert "someone else" in post(client, zain, board, "T01", "move", at="checking", to="done", checker=" ALI ").json()["detail"]
    assert post(client, zain, board, "T01", "move", at="checking", to="building").status_code == 409  # a reason is needed
    assert one(post(client, zain, board, "T01", "move", at="checking", to="building", reason="Button is broken"), "T01")["step"] == "building"
    for a, b in (("building", "testing"), ("testing", "checking")):
        post(client, zain, board, "T01", "move", at=a, to=b)
    r = post(client, zain, board, "T01", "move", at="checking", to="done", checker="Sara")
    t = one(r, "T01")
    assert t["step"] == "done" and t["checker"] == "Sara" and "Sent back to Building: Button is broken" in [h["text"] for h in t["history"]]
    assert r.json()["totals"]["done"] == 1 and r.json()["totals"]["progress"] == pytest.approx(1 / 3)


def test_a_stuck_task_waits(client, zain, board):
    give(client, zain, board, "T02", "Ali")
    r = post(client, zain, board, "T02", "stuck", reason="Waiting for the server")
    assert one(r, "T02")["stuck"] and r.json()["totals"]["stuck"] == 1
    assert post(client, zain, board, "T02", "move", at="todo", to="building").status_code == 409
    post(client, zain, board, "T02", "stuck", reason="")
    assert post(client, zain, board, "T02", "move", at="todo", to="building").status_code == 200


def test_money_is_counted_and_the_cap_stops_new_tasks(client, zain, board):
    give(client, zain, board, "T01", "Ali")
    give(client, zain, board, "T02", "Sara")
    assert post(client, zain, board, "T01", "work", person="Ali").status_code == 422
    r = post(client, zain, board, "T01", "work", person="Ali", hours=8, other=50, note="First part")
    t = r.json()["totals"]
    assert one(r, "T01")["cost"] == 250 and t["spent"] == 250 and t["hours"] == 8
    assert t["expected"] == pytest.approx(1000)  # still within this task's share of the plan
    r = post(client, zain, board, "T01", "work", person="Ali", hours=42)
    assert r.json()["totals"]["spent"] == 1300 and r.json()["totals"]["expected"] == pytest.approx(1300 + 2000 / 3)
    assert "cap is reached" in post(client, zain, board, "T02", "move", at="todo", to="building").json()["detail"]
    wrong = one(r, "T01")["work"][1]["id"]
    r = client.delete(f"{URL}/{board}/tasks/T01/work/{wrong}", headers=zain)
    assert r.json()["totals"]["spent"] == 250
    assert client.delete(f"{URL}/{board}/tasks/T01/work/{wrong}", headers=zain).status_code == 404
    assert post(client, zain, board, "T02", "move", at="todo", to="building").status_code == 200


def test_a_pivot_locks_the_board_and_a_new_go_keeps_the_work(client, zain, bernard, board):
    give(client, zain, board, "T02", "Ali")
    post(client, zain, board, "T02", "move", at="todo", to="building")
    post(client, zain, board, "T02", "work", person="Ali", hours=2)
    decide(client, bernard, board, **PIVOT)
    assert client.get(f"{URL}/{board}", headers=zain).json()["open"] is False
    assert post(client, zain, board, "T02", "move", at="building", to="testing").status_code == 409
    assert post(client, zain, board, "T02", "work", person="Ali", hours=1).status_code == 200  # money spent is still recorded
    # The new plan drops the first and second tasks and adds another one in front.
    plan = client.get(f"/api/gact/plan/{board}", headers=zain).json()
    tasks = [{**plan["tasks"][0], "id": "N", "title": "Something new", "depends_on": []}, {**plan["tasks"][2], "depends_on": ["N"]}]
    client.put(f"/api/gact/plan/{board}/tasks", headers=zain, json={"tasks": tasks, "revision": plan["revision"]})
    decide(client, bernard, board, baseline=2000, cap=2500)
    assert post(client, zain, board, "T02", "move", at="building", to="testing").status_code == 409  # update the board first
    b = client.post(f"{URL}/{board}/sync", headers=zain).json()
    got = {t["title"]: t for t in b["tasks"]}
    assert set(got) == {"Something new", "Do C", "Do B"}
    assert got["Do B"]["dropped"] and got["Do B"]["hours"] == 3 and got["Do B"]["id"] == "T02"
    assert got["Do C"]["id"] == "T03" and len({t["id"] for t in b["tasks"]}) == 3 and got["Do C"]["waits_for"] == [got["Something new"]["id"]]
    assert b["totals"]["tasks"] == 2 and b["totals"]["spent"] == 75 and b["totals"]["cap"] == 2500


def test_only_the_approved_scope_is_on_the_board(client, zain, bernard, claude):
    iid, plan = planned(client, zain)
    plan["tasks"][2]["priority"] = "C"
    client.put(f"/api/gact/plan/{iid}/tasks", headers=zain, json={"tasks": plan["tasks"], "revision": plan["revision"]})
    decide(client, bernard, iid, params={**PARAMS, "scope": 1})
    assert [t["title"] for t in client.post(f"{URL}/{iid}/sync", headers=bernard).json()["tasks"]] == ["Do A", "Do B"]


def test_working_days_skip_weekends():
    day = lambda d: datetime(2026, 12, d, 23, tzinfo=timezone.utc)  # noqa: E731
    assert _working_days(day(25), day(25)) == 1  # a Friday
    assert _working_days(day(25), day(27)) == 1
    assert _working_days(day(25), day(28)) == 2
