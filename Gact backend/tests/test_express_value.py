"""Tests for the operate and value API, with an in-memory MongoDB (see conftest.py) and a stand-in for Claude."""
import asyncio
from datetime import date, datetime, timedelta, timezone

import pytest

from api.express_release import releases
from api.express_value import _add_months, _goal_out, value_checks
from tests.test_express_build import no_boards, one, post as board_post  # noqa: F401  (fixtures)
from tests.test_express_plan import claude  # noqa: F401  (fixtures)
from tests.test_express_release import DRAFT, act, approved, built, no_releases  # noqa: F401  (fixtures)
from tests.test_express_screens import bernard, client, empty, janet, new_intake, zain  # noqa: F401  (fixtures)
from tests.test_express_tests import no_lists  # noqa: F401  (fixtures)

URL = "/api/gact/value"
GOAL = {"name": "Days to reach head office", "unit": "days", "better": "lower", "baseline": 15, "target": 3, "by_when": "6 months", "how": "Count them."}
TODAY = datetime.now(timezone.utc).date().isoformat()


@pytest.fixture(autouse=True)
def no_values():
    asyncio.run(value_checks.delete_many({}))


def send(client, who, iid, path, status=200, method="post", **body):
    r = client.request(method, f"{URL}/{iid}{path}", headers=who, json=body or None)
    assert r.status_code == status, r.text
    return r.json()


def number(client, who, iid, value, on=TODAY, **over):
    return send(client, who, iid, "/goals/G01/numbers", value=value, on=on, person="Sara", **over)


@pytest.fixture()
def online(client, zain, bernard, built):
    approved(client, zain, bernard, built)
    assert act(client, zain, built, "live", version="1.0", person="Ali", url="https://app.example.com").status_code == 200
    return built


def goal(**over):
    return {**GOAL, "id": "G01", "numbers": [], **over}


@pytest.mark.parametrize("over, values, state, progress", [
    ({}, [], "no-number", None), ({}, [9], "better", 0.5), ({}, [3], "reached", 1), ({}, [2], "reached", 13 / 12), ({}, [15], "same", 0), ({}, [18], "worse", -0.25), ({}, [2, 9], "better", 0.5),
    ({"better": "higher", "baseline": 10, "target": 20}, [15], "better", 0.5), ({"better": "higher", "baseline": 10, "target": 20}, [9], "worse", -0.1),
    ({"baseline": None}, [5], "same", None), ({"baseline": None}, [3], "reached", None), ({"target": None}, [5], "better", None), ({"baseline": None, "target": None}, [5], "no-target", None),
])
def test_progress(over, values, state, progress):
    at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    numbers = [{"id": str(i), "value": v, "on": f"2026-01-0{i + 1}", "person": "S", "note": "", "at": at, "by": "S"} for i, v in enumerate(values)]
    out = _goal_out(goal(**over, numbers=numbers))
    assert out.state == state and (out.progress is None if progress is None else out.progress == pytest.approx(progress))


def test_the_ai_reads_goals_and_never_touches_the_ones_there(client, zain, janet, claude):
    iid = new_intake(client, zain)
    claude.answer = {"goals": [GOAL, {**GOAL, "name": "People using it", "unit": "people", "better": "higher", "baseline": None, "target": None}]}
    data = send(client, zain, iid, "/goals/draft")
    assert [(g["id"], g["target"], g["state"]) for g in data["goals"]] == [("G01", 3, "no-number"), ("G02", None, "no-number")] and "BR-INS-001" in claude.calls[-1]
    number(client, zain, iid, 9)
    send(client, zain, iid, "/goals/G01", method="patch", **{**GOAL, "target": 5})
    claude.answer["goals"].append({**GOAL, "name": "Another one"})
    data = send(client, zain, iid, "/goals/draft")
    assert [g["name"] for g in data["goals"]] == ["Days to reach head office", "People using it", "Another one"]
    assert data["goals"][0]["target"] == 5 and data["goals"][0]["latest"]["value"] == 9
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404


def test_people_record_numbers(client, zain):
    iid = new_intake(client, zain)
    assert "must be lower" in send(client, zain, iid, "/goals", status=422, **{**GOAL, "target": 20})["detail"]
    send(client, zain, iid, "/goals", **GOAL)
    number(client, zain, iid, 3)
    data = number(client, zain, iid, 12, on="2026-01-05")  # an earlier day, entered later
    g = data["goals"][0]
    assert g["latest"]["value"] == 3 and [n["value"] for n in g["numbers"]] == [12, 3] and data["reached"] == 1 and g["latest"]["by"] == "Zain Israr"
    late = (datetime.now(timezone.utc) + timedelta(days=5)).date().isoformat()
    send(client, zain, iid, "/goals/G01/numbers", status=422, value=1, on=late, person="Sara")
    data = send(client, zain, iid, f"/goals/G01/numbers/{g['latest']['id']}", method="delete")
    assert data["goals"][0]["state"] == "better" and data["reached"] == 0
    assert send(client, zain, iid, "/goals/G01", method="delete")["goals"] == []


def test_a_problem_gets_a_fix_task(client, zain, online):
    data = send(client, zain, online, "/problems", title="The map is empty", detail="Since Monday", effect="stops", person="Mary")
    p = data["problems"][0]
    assert p["id"] == "PB01" and p["fix_task"] == "F01" and data["open_problems"] == 1
    fix = one(client.get(f"/api/gact/build/{online}", headers=zain), "F01")
    assert fix["fix_for"] == "PB01" and "Mary" in fix["history"][0]["text"]
    client.patch(f"/api/gact/build/{online}/tasks/F01", headers=zain, json={"person": "Ali"})
    for a, b in (("todo", "building"), ("building", "testing"), ("testing", "checking")):
        board_post(client, zain, online, "F01", "move", at=a, to=b)
    board_post(client, zain, online, "F01", "move", at="checking", to="done", checker="Sara")
    data = client.get(f"{URL}/{online}", headers=zain).json()
    assert data["problems"][0]["fix_done"] and data["open_problems"] == 1  # a person closes it
    data = send(client, zain, online, "/problems/PB01/solve", how="New map key")
    assert data["open_problems"] == 0 and data["problems"][0]["solved_by"] == "Zain Israr" and not data["problems"][0]["fix_done"]
    send(client, zain, online, "/problems/PB01/solve", status=409, how="Again")
    assert send(client, zain, online, "/problems", title="Small", person="Mary", make_task=False)["problems"][0]["fix_task"] == ""


def test_the_ceo_reviews_every_three_months(client, zain, bernard, online):
    data = client.get(f"{URL}/{online}", headers=zain).json()
    today = datetime.now(timezone.utc).date()
    assert data["live"]["version"] == "1.0" and data["review_on"] == _add_months(today, 3).isoformat() and data["review_due"] is False
    send(client, zain, online, "/decision", status=403, decision="continue", reason="Good")
    send(client, bernard, online, "/decision", status=422, decision="continue", reason=" ")

    async def earlier():
        doc = await releases.find_one({})
        doc["releases"][0]["online"]["at"] = datetime.now(timezone.utc) - timedelta(days=100)
        await releases.replace_one({"_id": doc["_id"]}, doc)
    asyncio.run(earlier())
    assert client.get(f"{URL}/{online}", headers=zain).json()["review_due"] is True
    data = send(client, bernard, online, "/decision", decision="scale", reason="Works in Lae, so use it everywhere")
    assert data["decisions"][0]["by"] == "Bernard George" and data["review_due"] is False and data["review_on"] == _add_months(today, 3).isoformat()
    assert send(client, bernard, online, "/decision", decision="retire", reason="Replaced")["review_on"] is None


def test_nothing_to_review_before_it_is_online(client, zain, bernard):
    iid = new_intake(client, zain)
    data = client.get(f"{URL}/{iid}", headers=zain).json()
    assert data["live"] is None and data["review_on"] is None and data["goals"] == []
    send(client, bernard, iid, "/decision", status=409, decision="continue", reason="Good")


def test_months_end_well():
    assert _add_months(date(2026, 11, 30), 3) == date(2027, 2, 28) and _add_months(date(2027, 11, 30), 3) == date(2028, 2, 29) and _add_months(date(2026, 12, 25), 3) == date(2027, 3, 25)
