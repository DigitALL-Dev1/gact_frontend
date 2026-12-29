"""Tests for the Express screens API, with an in-memory MongoDB and a stand-in for Claude.

Run from the backend folder:  python -m pytest tests -q
"""
import os

os.environ["GACT_MONGODB_URL"] = "mongomock://"
os.environ["APP_ENV"] = "development"
os.environ["MFA_DELIVERY"] = "console"
os.environ["GACT_SEED_DEMO"] = "true"
os.environ["GACT_DEMO_PASSWORD"] = "Demo-pass-2026"
os.environ.setdefault("ANTHROPIC_API_KEY", "test-key-not-real")

import asyncio  # noqa: E402
import json  # noqa: E402

import anthropic  # noqa: E402
import httpx2  # noqa: E402
import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402
from api import claude_client  # noqa: E402
from api.express_screens import ElementScanner, _read_elements, _wire, brd_text, brds, screen_sets  # noqa: E402
from api.gact_db import intakes  # noqa: E402

URL = "/api/gact/screens"
BRD = (
    "<h1>Inspections</h1><h2>5. Business requirements</h2><table><tbody><tr><th><p>S.No</p></th><th><p>ID</p></th></tr>"
    "<tr><td><p>1</p></td><td><p>BR\u2011INS\u2011001</p></td></tr><tr><td><p>2</p></td><td><p>BR\u2011INS\u2011002</p></td></tr></tbody></table>"
    '<img src="data:image/svg+xml;base64,AAAA" alt="Flow diagram: Sign in, then Record.">'
)


def info(sid, **over):
    return {"id": sid, "name": sid.title(), "purpose": "p", "device": "phone", "used_by": ["Officer"], "actions": ["Save"], "data": ["Date"],
            "requirements": [], "links": [], "nav_label": "", "show_nav": True, "desktop": False, **over}


PLAN = {"product": "Inspections", "screens": [
    info("sign-in", links=["home", "nowhere"], show_nav=False),
    info("home", links=["form"], requirements=["BR-INS-001", "BR-XXX-999"]),
    info("form"),
]}
ELEMENTS = [
    {"t": "header", "title": "Home"},
    {"t": "table", "title": "T", "columns": ["A", "B"], "rows": [["1"], ["1", "2", "3"]]},
    {"t": "unknown"},
]


class FakeClaude:
    """Answers with the plan or a screen, in small pieces; errors maps a screen id to what to raise."""
    def __init__(self):
        self.plan, self.errors, self.calls = PLAN, {}, []

    async def stream_json(self, system, user_text, schema, **kw):
        self.calls.append(user_text)
        if "screens" in schema["properties"]:
            answer = self.plan
        else:
            for sid, exc in self.errors.items():
                if user_text.startswith(f"Design the screen with id '{sid}'"):
                    raise exc
            answer = {"elements": ELEMENTS}
            if "changes" in schema["properties"]:
                answer = {**answer, "changes": ["Added a table"], "not_done": ""}
        text = json.dumps(answer)
        for i in range(0, len(text), 17):
            yield "delta", text[i:i + 17]
        yield "final", text


@pytest.fixture()
def claude(monkeypatch):
    fake = FakeClaude()
    monkeypatch.setattr(claude_client, "stream_json", fake.stream_json)
    return fake


@pytest.fixture(scope="module")
def client():
    with TestClient(main.app) as c:
        yield c


def sign_in(client, staff_id):
    data = client.post("/api/gact/auth/hcm-staff/login", json={"staff_id_or_email": staff_id, "password": "Demo-pass-2026"}).json()
    v = client.post("/api/gact/auth/verify-mfa", json={"challenge_id": data["challenge_id"], "code": data["dev_code"]})
    return {"Authorization": f"Bearer {v.json()['access_token']}"}


@pytest.fixture(scope="module")
def zain(client):
    return sign_in(client, "GL-0142")


@pytest.fixture(scope="module")
def janet(client):
    """Staff, but not the CEO: opens only her own projects."""
    return sign_in(client, "GL-0007")


@pytest.fixture(scope="module")
def bernard(client):
    return sign_in(client, "GL-0001")


@pytest.fixture(autouse=True)
def empty():
    async def clear():
        for c in (intakes, brds, screen_sets):
            await c.delete_many({})
    asyncio.run(clear())


def new_intake(client, who, brd=BRD):
    iid = client.post("/api/gact/intakes", headers=who, json={"problem": "Paper forms"}).json()["id"]
    if brd:
        assert client.put(f"/api/gact/brd/{iid}", headers=who, json={"html": brd}).status_code == 200
    return iid


def planned(client, who, desktop=False):
    iid = new_intake(client, who)
    r = client.post(f"{URL}/{iid}/plan", headers=who)
    assert r.status_code == 200, r.text
    if not desktop:  # most tests are about the screens themselves, without their desktop versions
        r = save_list(client, who, iid, r.json(), desktop=False)
    return iid, r.json()


def save_list(client, who, iid, data, **over):
    keys = info("x").keys()
    return client.put(f"{URL}/{iid}/list", headers=who, json={"screens": [{**{k: s[k] for k in keys}, **over} for s in data["screens"] if not s["version_of"]]})


def events(response):
    assert response.status_code == 200, response.text
    out = []
    for part in response.text.split("\n\n"):
        if part.startswith("event: "):
            name, data = part.split("\n", 1)
            out.append((name[7:], json.loads(data[6:])))
    return out


def generate(client, who, iid, ids=None):
    return events(client.post(f"{URL}/{iid}/generate", headers=who, json={"screen_ids": ids} if ids else {}))


def test_brd_text_keeps_tables_ids_and_diagram_text_but_not_images():
    text = brd_text(BRD)
    assert "| 1 | BR-INS-001" in text and "Flow diagram: Sign in" in text and "base64" not in text


def test_scanner_finds_blocks_across_pieces():
    s, found = ElementScanner(), []
    for c in '{"elements": [{"a": "} \\" {"}, {"b": [{"c": 1}]}]}':
        found += s.feed(c)
    assert found == [{"a": '} " {'}, {"b": [{"c": 1}]}]


def test_every_block_survives_the_trip_to_claude_and_back():
    items = [{"label": "A", "value": "3", "status": "New", "tone": "info", "input": "date", "required": True, "style": "primary"}]
    types = ["header", "search", "filters", "stats", "list", "table", "form", "detail", "steps", "map", "chart", "photo", "voice", "banner", "text", "actions"]
    blocks = _read_elements([{"t": t, "title": "T", "text": "X", "tone": "warning", "back": True, "number": 1, "chart": "line", "items": items,
                              "columns": ["C"], "rows": [["1"]]} for t in types])
    assert [b["t"] for b in blocks] == types
    assert _read_elements([_wire(b) for b in blocks]) == blocks


def test_plan_reads_the_brd_and_stores_the_screens(client, zain, claude):
    iid, data = planned(client, zain)
    assert "BR-INS-001" in claude.calls[0]
    assert [s["code"] for s in data["screens"]] == ["P01", "P02", "P03"]
    assert data["screens"][0]["links"] == ["home"]  # a link to a screen that does not exist is dropped
    assert data["screens"][1]["requirements"] == ["BR-INS-001"]  # so is a requirement the BRD does not have
    assert data["uncovered"] == ["BR-INS-002"]
    assert client.get(f"{URL}/{iid}", headers=zain).json() == data


def test_plan_needs_a_saved_brd(client, zain, claude):
    iid = new_intake(client, zain, brd=None)
    assert client.post(f"{URL}/{iid}/plan", headers=zain).status_code == 409
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404
    assert claude.calls == []


def test_other_accounts_cannot_reach_the_set(client, zain, janet, claude):
    iid, _ = planned(client, zain)
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404
    assert client.post(f"{URL}/{iid}/generate", headers=janet, json={}).status_code == 404
    assert client.get(f"{URL}/{iid}").status_code == 401


def test_generate_streams_blocks_then_stores_each_screen(client, zain, claude):
    iid, _ = planned(client, zain)
    ev = generate(client, zain, iid)
    assert ev[0][0] == "start" and ev[0][1]["ids"] == ["sign-in", "home", "form"]
    assert ev[-1] == ("done", {"done": 3, "failed": 0})
    mine = [(n, d) for n, d in ev if d.get("id") == "home"]
    assert [n for n, _ in mine] == ["screen_start", "element", "element", "screen_done"]
    assert mine[-1][1]["elements"][1]["rows"] == [["1", ""], ["1", "2"]]  # rows match the columns; the unknown block is gone
    saved = client.get(f"{URL}/{iid}", headers=zain).json()["screens"]
    assert all(s["status"] == "generated" and s["revision"] == 1 and len(s["elements"]) == 2 for s in saved)
    assert client.post(f"{URL}/{iid}/generate", headers=zain, json={}).status_code == 409


def test_one_failed_screen_can_be_retried(client, zain, claude):
    iid, _ = planned(client, zain)
    claude.errors = {"home": RuntimeError("boom")}
    ev = generate(client, zain, iid)
    assert ev[-1] == ("done", {"done": 2, "failed": 1})
    assert [d["id"] for n, d in ev if n == "screen_error"] == ["home"]
    claude.errors = {}
    assert generate(client, zain, iid)[0][1]["ids"] == ["home"]


def test_no_credits_stops_the_rest(client, zain, claude):
    iid, _ = planned(client, zain)
    res = httpx2.Response(402, request=httpx2.Request("POST", "https://api.anthropic.com"))
    claude.errors = {"sign-in": anthropic.PaymentRequiredError("no credits", response=res, body=None)}
    ev = generate(client, zain, iid)
    assert ev[-1][0] == "failed" and "credits" in ev[-1][1]["message"]
    assert [d["id"] for n, d in ev if n == "screen_start"] == ["sign-in"]


def test_reviewed_list_keeps_drawn_screens_and_marks_changed_ones(client, zain, claude):
    iid, data = planned(client, zain)
    generate(client, zain, iid)
    s = data["screens"]
    keep = [{k: v for k, v in x.items() if k in info("x")} for x in (s[1], s[2])]
    keep[1]["purpose"] = "Something else"
    r = client.put(f"{URL}/{iid}/list", headers=zain, json={"screens": [*keep, info("", name="Audit history")]})
    out = r.json()["screens"]
    assert [(x["id"], x["status"], x["outdated"]) for x in out] == [("home", "generated", False), ("form", "generated", True), ("audit-history", "planned", False)]
    assert generate(client, zain, iid)[0][1]["ids"] == ["form", "audit-history"]


def test_change_is_a_proposal_until_it_is_stored(client, zain, claude):
    iid, _ = planned(client, zain)
    assert client.post(f"{URL}/{iid}/items/home/change", headers=zain, json={"instruction": "Add a table"}).status_code == 409
    generate(client, zain, iid)
    p = client.post(f"{URL}/{iid}/items/home/change", headers=zain, json={"instruction": "Add a table"}).json()
    assert p["changes"] == ["Added a table"] and p["revision"] == 1
    assert client.get(f"{URL}/{iid}", headers=zain).json()["screens"][1]["revision"] == 1
    body = {"elements": p["elements"], "note": "Added a table", "revision": 1}
    home = client.put(f"{URL}/{iid}/items/home", headers=zain, json=body).json()["screens"][1]
    assert home["status"] == "changed" and [h["r"] for h in home["history"]] == [1, 2]
    assert client.put(f"{URL}/{iid}/items/home", headers=zain, json=body).status_code == 409  # already replaced


def test_brd_change_is_reported(client, zain, claude):
    iid, data = planned(client, zain)
    assert data["brd_changed"] is False
    client.put(f"/api/gact/brd/{iid}", headers=zain, json={"html": BRD + "<p>More</p>"})
    assert client.get(f"{URL}/{iid}", headers=zain).json()["brd_changed"] is True


def test_only_the_ceo_approves_and_only_a_finished_set(client, zain, bernard, claude):
    iid, _ = planned(client, zain)
    assert client.post(f"{URL}/{iid}/approve", headers=zain).status_code == 403
    iid, _ = planned(client, bernard)
    assert client.post(f"{URL}/{iid}/approve", headers=bernard).status_code == 409
    generate(client, bernard, iid)
    done = client.post(f"{URL}/{iid}/approve", headers=bernard).json()
    assert done["status"] == "approved" and all(s["status"] == "approved" for s in done["screens"])


def test_every_phone_screen_gets_a_desktop_version_drawn_from_it(client, zain, claude):
    claude.plan = {**PLAN, "screens": [*PLAN["screens"], info("queue", device="web", links=["home"])]}
    iid, data = planned(client, zain, desktop=True)
    by_id = {s["id"]: s for s in data["screens"]}
    assert [(s["id"], s["code"], s["device"], s["version_of"]) for s in data["screens"][4:]] == [
        ("sign-in-web", "P01D", "web", "sign-in"), ("home-web", "P02D", "web", "home"), ("form-web", "P03D", "web", "form")]
    assert by_id["home"]["links"] == ["form"] and by_id["home-web"]["links"] == ["form-web"] and by_id["queue"]["links"] == ["home-web"]
    ev = generate(client, zain, iid)
    assert ev[-1] == ("done", {"done": 7, "failed": 0})
    names = [(n, d.get("id")) for n, d in ev]
    assert names.index(("screen_done", "form")) < names.index(("screen_start", "form-web"))
    assert any("desktop version of the screen with id 'home'" in c and "phone version has these blocks" in c for c in claude.calls)


def test_desktop_versions_can_be_added_later_and_turned_off(client, zain, claude):
    iid, data = planned(client, zain)
    generate(client, zain, iid)
    data = save_list(client, zain, iid, data, desktop=True).json()
    assert [(s["id"], s["status"]) for s in data["screens"]] == [
        ("sign-in", "generated"), ("home", "generated"), ("form", "generated"), ("sign-in-web", "planned"), ("home-web", "planned"), ("form-web", "planned")]
    assert generate(client, zain, iid)[0][1]["ids"] == ["sign-in-web", "home-web", "form-web"]
    # Saving or planning again keeps what is drawn, on both devices.
    data = client.post(f"{URL}/{iid}/plan", headers=zain).json()
    assert len(data["screens"]) == 6 and all(s["status"] == "generated" and not s["outdated"] for s in data["screens"])
    # A change to the plan of a phone screen reaches its desktop version too.
    data["screens"][1]["purpose"] = "Something else"
    changed = save_list(client, zain, iid, data).json()["screens"]
    assert [s["id"] for s in changed if s["outdated"]] == ["home", "home-web"]
    off = save_list(client, zain, iid, data, desktop=False).json()["screens"]
    assert [s["id"] for s in off] == ["sign-in", "home", "form"]
    assert len(client.post(f"{URL}/{iid}/plan", headers=zain).json()["screens"]) == 3  # planning again keeps that choice


def test_sets_stored_before_desktop_versions_still_work(client, zain, claude):
    iid, _ = planned(client, zain)

    async def strip():
        doc = await screen_sets.find_one({})
        for s in doc["screens"]:
            del s["desktop"], s["version_of"]
        await screen_sets.update_one({"_id": doc["_id"]}, {"$set": {"screens": doc["screens"]}})
    asyncio.run(strip())
    data = client.get(f"{URL}/{iid}", headers=zain).json()
    assert generate(client, zain, iid)[-1] == ("done", {"done": 3, "failed": 0})
    assert len(save_list(client, zain, iid, data).json()["screens"]) == 6


def test_a_desktop_version_is_still_drawn_when_its_phone_screen_fails(client, zain, claude):
    iid, _ = planned(client, zain, desktop=True)
    claude.errors = {"home": RuntimeError("boom")}
    ev = generate(client, zain, iid)
    assert ev[-1] == ("done", {"done": 5, "failed": 1})
    assert ("screen_done", "home-web") in [(n, d.get("id")) for n, d in ev]
