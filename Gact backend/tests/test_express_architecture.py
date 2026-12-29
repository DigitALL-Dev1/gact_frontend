"""Tests for the Express architecture API, with an in-memory MongoDB (see conftest.py) and a stand-in for Claude."""
import asyncio
import copy
import json

import pytest

from api import claude_client
from api.express_architecture import CHANGE_JSON_SCHEMA, NOT_DX1, Architecture, _Progress, _ready, architectures, check
from tests.test_express_screens import BRD, janet, client, empty, events, new_intake, zain  # noqa: F401  (fixtures)

URL = "/api/gact/architecture"
KNOWN = ["BR-INS-001", "BR-INS-002"]


def comp(cid, kind, zone, **over):
    return {"id": cid, "name": cid.title(), "tech": "FastAPI", "kind": kind, "zone": zone, "purpose": "p", "why": "w", "requirements": [], "outside_dx1": False, **over}


def link(a, b):
    return {"source": a, "target": b, "label": "x", "detail": "HTTPS", "in_background": False}


GOOD = {
    "summary": "One app.", "drivers": [{"name": "Safe", "need": "n", "source": "BR-INS-001"}],
    "components": [
        comp("officer", "person", "users"), comp("cloudflare", "edge", "edge"), comp("Web App", "app", "users"),
        comp("api", "service", "production", requirements=["BR-INS-001", "BR-INS-002", "BR-NOPE-001"]),
        comp("db", "store", "production", tech="PostgreSQL 16"), comp("queue", "store", "production", tech="Redis 7"),
        comp("backup", "store", "recovery", tech="restic"), comp("google", "external", "external", tech="Google Workspace")],
    "connections": [link("officer", "cloudflare"), link("cloudflare", "Web App"), link("cloudflare", "api"), link("api", "db"), link("api", "queue"),
                    link("db", "backup"), link("api", "google"), link("api", "ghost"), link("api", "db")],
    "options": [], "data": [{"name": "Records", "store": "db", "contents": "c", "sensitivity": "Internal", "retention": "To be confirmed", "recovery": "r"}],
    "flows": [{"name": "Submit", "steps": [{"component": c, "action": "a"} for c in ("officer", "cloudflare", "api", "ghost", "db")]}],
    "security": [], "failures": [{"component": "db", "effect": "e", "response": "r"}, {"component": "google", "effect": "e", "response": "r"}],
    "decisions": [], "open_questions": ["Who?"],
}


def broken(**over):
    d = copy.deepcopy(GOOD)
    for k, v in over.items():
        d[k] = v(d[k])
    return d


def failing(d, known=KNOWN):
    return [c.id for c in check(_ready(d, known), known) if not c.ok]


class FakeClaude:
    """Gives the next answer in the list each time it is asked."""
    def __init__(self):
        self.answers, self.calls = [GOOD], []

    async def stream_json(self, system, user_text, schema, **kw):
        self.calls.append((system[0]["text"], user_text))
        answer = self.answers[min(len(self.calls), len(self.answers)) - 1]
        if isinstance(answer, Exception):
            raise answer
        if schema is CHANGE_JSON_SCHEMA:
            answer = {"changes": ["Added a cache."], "not_done": "", **{k: v for k, v in answer.items() if k not in ("drivers", "options")}}
        text = json.dumps(answer)
        for i in range(0, len(text), 50):
            yield "delta", text[i:i + 50]
        yield "final", text


@pytest.fixture()
def claude(monkeypatch):
    fake = FakeClaude()
    monkeypatch.setattr(claude_client, "stream_json", fake.stream_json)
    asyncio.run(architectures.delete_many({}))
    return fake


def design(client, who, iid):
    return events(client.post(f"{URL}/{iid}/design", headers=who))


def test_references_are_cleaned():
    a = _ready(copy.deepcopy(GOOD), KNOWN)
    assert "web-app" in [c.id for c in a.components]
    assert ("cloudflare", "web-app") in [(k.source, k.target) for k in a.connections] and len(a.connections) == 7
    assert a.components[3].requirements == KNOWN
    assert [s.component for s in a.flows[0].steps] == ["officer", "cloudflare", "api", "db"]


def test_a_good_design_passes_every_check():
    assert failing(copy.deepcopy(GOOD)) == []


@pytest.mark.parametrize("rule, over", [
    ("coverage", {"components": lambda c: [{**x, "requirements": ["BR-INS-001"]} if x["id"] == "api" else x for x in c]}),
    ("connected", {"components": lambda c: [*c, comp("lonely", "service", "production")]}),
    ("private-data", {"connections": lambda c: [*c, link("Web App", "db")]}),
    ("front-door", {"connections": lambda c: [*c, link("officer", "api")]}),
    ("backup", {"connections": lambda c: [k for k in c if k["target"] != "backup"] + [link("queue", "backup")]}),
    ("stack", {"components": lambda c: [{**x, "tech": "MongoDB 7"} if x["id"] == "db" else x for x in c]}),
    ("failure", {"failures": lambda f: f[:1]}),
    ("flows", {"flows": lambda f: [{"name": "Jump", "steps": [{"component": "officer", "action": "a"}, {"component": "db", "action": "a"}]}]}),
])
def test_each_rule_finds_its_problem(rule, over):
    assert failing(broken(**over)) == [rule]


def test_dx1_names_are_not_mistaken_for_others():
    for ok in ("React 19, Vite, PWA", "Google Workspace OIDC", "PostgreSQL 16 + PostGIS", "Redis 7, RQ", "FastAPI, Python 3.12", "MapLibre", "JavaScript in the browser"):
        assert not NOT_DX1.search(ok), ok
    for bad in ("MongoDB Atlas", "Node.js 22", "AWS S3", "Kubernetes", "Apache Kafka", "Java 21"):
        assert NOT_DX1.search(bad), bad


def test_design_is_streamed_and_stored(client, zain, claude):
    iid = new_intake(client, zain)
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404
    ev = design(client, zain, iid)
    assert ev[0] == ("start", {"sources": ["BRD"]}) and ev[-1][0] == "done"
    parts = [(d["name"], len(d["items"])) for n, d in ev if n == "part"]
    assert sum(n for k, n in parts if k == "components") == 8
    assert "BR-INS-001" in claude.calls[0][0] and len(claude.calls) == 1
    saved = client.get(f"{URL}/{iid}", headers=zain).json()
    assert saved == ev[-1][1] and saved["revision"] == 1 and saved["product"] == "Inspections" and not saved["outdated"]


def test_a_failed_check_is_improved_once(client, zain, claude):
    bad = broken(connections=lambda c: [*c, link("Web App", "db")])
    iid = new_intake(client, zain)
    claude.answers = [bad, GOOD]
    ev = design(client, zain, iid)
    assert [d["stage"] for n, d in ev if n == "stage"] == ["design", "check", "improve"]
    assert "Data stores are private" in claude.calls[1][1]
    assert all(c["ok"] for c in ev[-1][1]["checks"]) and "improved" in ev[-1][1]["history"][0]["note"]
    # When the improvement fails, the first design is kept and its finding shown.
    claude.answers = [bad, RuntimeError("x")]
    claude.calls.clear()
    claude.answers[1] = ValueError("cut off")
    ev = design(client, zain, iid)
    assert ev[-1][0] == "done" and [c["id"] for c in ev[-1][1]["checks"] if not c["ok"]] == ["private-data"]
    assert client.post(f"{URL}/{iid}/approve", headers=zain).status_code == 409


def test_a_failure_is_an_event(client, zain, claude):
    claude.answers = [RuntimeError("boom")]
    iid = new_intake(client, zain)
    assert design(client, zain, iid)[-1] == ("error", {"message": "The architecture could not be designed. Please try again."})
    assert client.get(f"{URL}/{iid}", headers=zain).status_code == 404


def test_change_accept_restore_and_approve(client, zain, claude):
    iid = new_intake(client, zain)
    first = design(client, zain, iid)[-1][1]
    claude.answers = [broken(components=lambda c: [*c, comp("cache", "store", "production", tech="Redis 7")], connections=lambda c: [*c, link("api", "cache")])]
    claude.calls.clear()
    name, proposal = events(client.post(f"{URL}/{iid}/change", headers=zain, json={"instruction": "Add a cache"}))[-1]
    assert name == "proposal" and proposal["changes"] == ["Added a cache."] and proposal["revision"] == 1
    assert proposal["architecture"]["drivers"] == first["architecture"]["drivers"]  # kept, although Claude does not return them
    assert client.get(f"{URL}/{iid}", headers=zain).json()["revision"] == 1  # only a proposal
    assert client.post(f"{URL}/{iid}/approve", headers=zain).json()["status"] == "approved"
    body = {"architecture": proposal["architecture"], "note": "Added a cache.", "revision": 1}
    changed = client.put(f"{URL}/{iid}", headers=zain, json=body).json()
    assert changed["revision"] == 2 and changed["status"] == "draft" and changed["approved_by"] is None
    assert client.put(f"{URL}/{iid}", headers=zain, json=body).status_code == 409  # already replaced
    back = client.put(f"{URL}/{iid}", headers=zain, json={"architecture": first["architecture"], "note": "Restored R1", "revision": 2}).json()
    assert back["architecture"] == first["architecture"] and [h["r"] for h in back["history"]] == [1, 2, 3]


def test_brd_change_blocks_approval_and_others_cannot_see_it(client, zain, janet, claude):
    iid = new_intake(client, zain)
    design(client, zain, iid)
    client.put(f"/api/gact/brd/{iid}", headers=zain, json={"html": BRD + "<p>More</p>"})
    assert client.get(f"{URL}/{iid}", headers=zain).json()["outdated"] is True
    assert client.post(f"{URL}/{iid}/approve", headers=zain).status_code == 409
    assert client.get(f"{URL}/{iid}", headers=janet).status_code == 404
    assert client.post(f"{URL}/{new_intake(client, zain, brd=None)}/design", headers=zain).status_code == 409


def test_progress_sends_each_item_once():
    p, text, got = _Progress(), json.dumps(GOOD), {}
    for i in range(0, len(text), 13):
        for _, d in p.feed(text[i:i + 13]):
            got.setdefault(d["name"], []).extend(d["items"])
    assert got["components"] == GOOD["components"] and got["connections"] == GOOD["connections"]
    assert Architecture.model_validate(GOOD)
