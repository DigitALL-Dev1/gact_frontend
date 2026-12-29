"""Tests for the Express PRD API, with an in-memory MongoDB and a stand-in for Claude.

Run from the backend folder:  python -m pytest tests -q
"""
import asyncio
import json

import pytest

from api import claude_client
from api.express_brd import BrdOutline, BrdSection
from api.express_prd import _Progress, _with_core_sections, prds
from tests.test_express_screens import (  # noqa: F401  (fixtures)
    BRD, FakeClaude, janet, client, empty, events, generate, new_intake, planned, zain,
)

URL = "/api/gact/prd"
OUTLINE = {"title": "Inspections PRD", "sections": [{"heading": h, "content": "c"} for h in
           ("Product overview", "Screen inventory", "Screen designs", "Functional requirements", "Non-functional requirements", "Acceptance and traceability", "Open items")]}


def req(rid, sources, screens, **over):
    return {"kind": "requirement", "id": rid, "priority": "M", "sources": sources, "text": "Records it.", "acceptance": "Given a, when b, then c.", "screens": screens, **over}


DOCUMENT = {"title": "Inspections PRD", "summary": "A draft.", "sections": [
    {"heading": "Product overview", "blocks": [{"kind": "paragraph", "text": "It records."}, {"kind": "table", "caption": "Roles", "columns": ["Role", "Can"], "rows": [["Officer"]]}]},
    {"heading": "Screen inventory", "blocks": [{"kind": "paragraph", "text": "All screens."}, {"kind": "table", "caption": "Wrong", "columns": ["X"], "rows": [["y"]]}]},
    {"heading": "Screen designs", "blocks": [
        {"kind": "screen", "id": "home-web", "caption": "Start here.", "text": "Rules."}, {"kind": "screen", "id": "home", "caption": "Again.", "text": ""},
        {"kind": "screen", "id": "nowhere", "caption": "None.", "text": ""}]},
    {"heading": "Functional requirements", "blocks": [
        req("FR-INS-01", ["BR-INS-001", "BR-XXX-001"], ["home-web", "nowhere"]), req("FR-INS-01", ["BR-INS-001"], ["form"], acceptance=" "), {"kind": "mystery"}]},
    {"heading": "Acceptance and traceability", "blocks": [{"kind": "bullets", "items": ["It works."]}]},
]}


@pytest.fixture()
def claude(monkeypatch):
    class Fake(FakeClaude):
        document = DOCUMENT

        async def stream_json(self, system, user_text, schema, **kw):
            if "sections" not in schema["properties"]:
                async for item in super().stream_json(system, user_text, schema, **kw):
                    yield item
                return
            self.calls.append(user_text)
            if "prd" in self.errors:
                raise self.errors["prd"]
            text = json.dumps(self.document if "summary" in schema["properties"] else OUTLINE)
            for i in range(0, len(text), 40):
                yield "delta", text[i:i + 40]
            yield "final", text
    fake = Fake()
    monkeypatch.setattr(claude_client, "stream_json", fake.stream_json)
    asyncio.run(prds.delete_many({}))
    return fake


def ready(client, who, desktop=True):
    iid, data = planned(client, who, desktop=desktop)
    generate(client, who, iid)
    return iid


def write(client, who, iid):
    return events(client.post(f"{URL}/{iid}/document", headers=who, json=OUTLINE))


def test_needs_a_brd_and_drawn_screens(client, zain, claude):
    assert client.post(f"{URL}/{new_intake(client, zain, brd=None)}/outline", headers=zain).status_code == 409
    iid, _ = planned(client, zain)  # planned, nothing drawn
    claude.calls.clear()
    for path, body in (("outline", None), ("document", OUTLINE)):
        r = client.post(f"{URL}/{iid}/{path}", headers=zain, json=body)
        assert r.status_code == 409 and "screens" in r.json()["detail"]
    assert claude.calls == []


def test_outline_is_written_from_the_brd_and_the_screens(client, zain, claude):
    iid = ready(client, zain)
    r = client.post(f"{URL}/{iid}/outline", headers=zain)
    assert r.status_code == 200 and [s["heading"] for s in r.json()["outline"]["sections"]] == [s["heading"] for s in OUTLINE["sections"]]
    assert "BR-INS-001" in claude.calls[-1] and '"Phone and desktop"' in claude.calls[-1]


def test_missing_core_sections_are_put_back_in_place():
    o = BrdOutline(title="T", sections=[BrdSection(heading=h) for h in ("Overview", "Non-functional requirements", "Open items")])
    assert [s.heading for s in _with_core_sections(o).sections] == [
        "Overview", "Screen inventory", "Screen designs", "Functional requirements", "Non-functional requirements", "Acceptance and traceability", "Open items"]


def test_prd_references_come_from_the_stored_screens(client, zain, claude):
    iid = ready(client, zain)
    ev = write(client, zain, iid)
    assert ev[0][0] == "start" and ev[-1][0] == "done"
    assert '"drawn"' in claude.calls[-1]
    overview, inventory, designs, functional, trace = [s["blocks"] for s in ev[-1][1]["document"]["sections"]]
    assert overview[1]["rows"] == [["Officer", ""]]
    # Every screen once, shown by its desktop drawing; screens Claude left out are added.
    assert [(b["id"], b["figure"]) for b in designs] == [("home", "home-web"), ("sign-in", "sign-in-web"), ("form", "form-web")]
    assert designs[0]["refs"] == ["BR-INS-001", "FR-INS-01"]
    # The inventory is the stored one, not Claude's.
    assert [b["kind"] for b in inventory] == ["paragraph", "table"]
    assert inventory[1]["rows"][1] == ["P02 Home", "p", "BR-INS-001", "Phone and desktop"]
    # Ids are unique and references exist.
    assert [(b["id"], b["sources"], b["screens"]) for b in functional] == [("FR-INS-01", ["BR-INS-001"], ["home"]), ("FR-INS-02", ["BR-INS-001"], ["form"])]
    assert functional[1]["acceptance"] == "To be confirmed"
    assert trace[-1]["rows"] == [["BR-INS-001", "FR-INS-01, FR-INS-02", "P02 Home, P03 Form"], ["BR-INS-002", "None yet", "None"]]


def test_phone_drawings_are_used_without_desktop_versions(client, zain, claude):
    iid = ready(client, zain, desktop=False)
    designs = write(client, zain, iid)[-1][1]["document"]["sections"][2]["blocks"]
    assert designs[0]["figure"] == "home"


def test_blocks_are_sent_once_each_while_writing():
    p, text, out = _Progress(), json.dumps(DOCUMENT), []
    for i in range(0, len(text), 11):
        out += p.feed(text[i:i + 11])
    assert out[0] == ("title", {"title": "Inspections PRD", "summary": "A draft."})
    assert [d["heading"] for n, d in out if n == "section"] == [s["heading"] for s in DOCUMENT["sections"]]
    sent = [(d["section"], d["block"]["kind"]) for n, d in out if n == "block"]
    # The very last block only arrives with the finished document.
    assert sent == [(0, "paragraph"), (0, "table"), (1, "paragraph"), (1, "table"), (2, "screen"), (2, "screen"), (2, "screen"), (3, "requirement"), (3, "requirement")]


def test_a_failure_while_writing_is_an_event(client, zain, claude):
    iid = ready(client, zain)
    claude.errors = {"prd": RuntimeError("boom")}
    assert write(client, zain, iid)[-1] == ("error", {"message": "The PRD could not be written. Please try again."})


def test_save_and_out_of_date(client, zain, janet, claude):
    iid = ready(client, zain)
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404
    basis = write(client, zain, iid)[-1][1]["basis"]
    assert client.put(f"{URL}/{iid}", headers=zain, json={"html": "<h1>PRD</h1>", "source": "ai", "basis": basis}).json()["outdated"] is False
    # An edit keeps the basis; a BRD change makes the PRD out of date.
    assert client.put(f"{URL}/{iid}", headers=zain, json={"html": "<h1>PRD 2</h1>", "source": "ai"}).json()["outdated"] is False
    client.put(f"/api/gact/brd/{iid}", headers=zain, json={"html": BRD + "<p>More</p>"})
    saved = client.get(f"{URL}/{iid}", headers=zain).json()
    assert saved["html"] == "<h1>PRD 2</h1>" and saved["outdated"] is True
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404
