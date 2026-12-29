"""Express (short track) architecture API: a software architecture designed from the saved BRD, checked by rules, then improved.

Routes, all under /api/gact/architecture and all for the signed-in account only:
  POST /{intake_id}/design    Claude designs the architecture; sent as server-sent events while it works, then stored
  GET  /{intake_id}           the stored architecture (404 when none is designed yet)
  POST /{intake_id}/change    Claude proposes a change, as server-sent events; nothing is stored
  PUT  /{intake_id}           store a new revision (an accepted change or a restore)
  POST /{intake_id}/approve   approve the current revision

The screens and the PRD are used too when they are saved. Every design goes through the rules in check(). When one fails,
Claude gets the findings and improves the design once before the person sees it; anything still failing is shown.
"""
import hashlib
import json
import logging
import re
from datetime import datetime, timezone
from typing import Annotated, Any, AsyncIterator, Literal, Optional

import anthropic
import jiter
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from api import claude_client, sse
from api.express_prd import prds
from api.express_screens import _bases, _load_brd, _obj, _requirement_ids, _set_id, _slug, _utc, brd_text, screen_sets
from api.gact_db import db
from api.gact_intake import _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access("Architecture")

WHO = "The AI architect"
MAX_REVISIONS = 20
MAX_TOKENS = 48000

# One architecture per account and intake.
architectures = db["architectures"]


# ---------- The architecture ----------
Kind = Literal["person", "edge", "app", "service", "worker", "store", "external"]
Zone = Literal["users", "edge", "production", "recovery", "external"]
Text = Annotated[str, Field(max_length=1500)]
Short = Annotated[str, Field(max_length=200)]


class _Part(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)


class Driver(_Part):
    name: Short
    need: Text
    source: Short


class Option(_Part):
    name: Short
    summary: Text
    strengths: Text
    weaknesses: Text
    chosen: bool


class Component(_Part):
    id: Short
    name: Annotated[str, Field(min_length=1, max_length=80)]
    tech: Short
    kind: Kind
    zone: Zone
    purpose: Text
    why: Text
    requirements: list[Short]
    outside_dx1: bool


class Connection(_Part):
    source: Short
    target: Short
    label: Short
    detail: Text
    in_background: bool


class DataSet(_Part):
    name: Short
    store: Short
    contents: Text
    sensitivity: Literal["Public", "Internal", "Confidential", "Personal"]
    retention: Short
    recovery: Text


class FlowStep(_Part):
    component: Short
    action: Text


class Flow(_Part):
    name: Short
    steps: list[FlowStep]


class Threat(_Part):
    component: Short
    threat: Text
    control: Text


class Failure(_Part):
    component: Short
    effect: Text
    response: Text


class Decision(_Part):
    decision: Short
    choice: Text
    alternatives: Text
    reason: Text
    tradeoff: Text


class Architecture(_Part):
    summary: Annotated[str, Field(max_length=3000)]
    drivers: list[Driver]
    options: list[Option]
    components: Annotated[list[Component], Field(min_length=1, max_length=40)]
    connections: Annotated[list[Connection], Field(max_length=120)]
    data: list[DataSet]
    flows: list[Flow]
    security: list[Threat]
    failures: list[Failure]
    decisions: list[Decision]
    open_questions: list[Text]


class Check(BaseModel):
    id: str
    name: str
    # Must: approval is blocked while it fails.
    must: bool
    ok: bool
    detail: str
    components: list[str] = []


_T, _B = {"type": "string"}, {"type": "boolean"}


def _enum(kind: Any) -> dict[str, Any]:
    return {"type": "string", "enum": list(kind.__args__)}


def _list(**fields: Any) -> dict[str, Any]:
    return {"type": "array", "items": _obj(fields)}


_TEXTS = {"type": "array", "items": _T}
# Components and connections come early, so the diagram can be drawn while the rest is written.
_ARCH_FIELDS = {
    "summary": _T,
    "drivers": _list(name=_T, need=_T, source=_T),
    "components": _list(id=_T, name=_T, tech=_T, kind=_enum(Kind), zone=_enum(Zone), purpose=_T, why=_T, requirements=_TEXTS, outside_dx1=_B),
    "connections": _list(source=_T, target=_T, label=_T, detail=_T, in_background=_B),
    "options": _list(name=_T, summary=_T, strengths=_T, weaknesses=_T, chosen=_B),
    "data": _list(name=_T, store=_T, contents=_T, sensitivity=_enum(DataSet.model_fields["sensitivity"].annotation), retention=_T, recovery=_T),
    "flows": _list(name=_T, steps=_list(component=_T, action=_T)),
    "security": _list(component=_T, threat=_T, control=_T),
    "failures": _list(component=_T, effect=_T, response=_T),
    "decisions": _list(decision=_T, choice=_T, alternatives=_T, reason=_T, tradeoff=_T),
    "open_questions": _TEXTS,
}
ARCH_JSON_SCHEMA = _obj(_ARCH_FIELDS)
# What shaped the first design does not change with a later request. (It also keeps the answer format within the size
# structured outputs accept: check any new field against the real API, because the limit is close.)
KEPT_IN_CHANGES = ("drivers", "options")
CHANGE_JSON_SCHEMA = _obj({"changes": _TEXTS, "not_done": _T, **{k: v for k, v in _ARCH_FIELDS.items() if k not in KEPT_IN_CHANGES}})


# ---------- Rules ----------
# Technology that DX1 rules out or replaces, whatever the design says about it.
NOT_DX1 = re.compile(
    r"kubernetes|\bk8s\b|\bistio\b|service mesh|mongo|mysql|mariadb|dynamo|cassandra|firebase|firestore|supabase|kafka|rabbitmq|elastic|opensearch|"
    r"\baws\b|amazon|azure|\bgcp\b|google cloud|lambda|serverless|graphql|django|flask|node\.?js|express\.js|next\.?js|angular|\bvue\b|\.net\b|\bjava\b|spring", re.I)
# A store that can be rebuilt needs no backup.
REBUILDABLE = re.compile(r"redis|cache|queue", re.I)


def check(a: Architecture, known: list[str]) -> list[Check]:
    """The rules every architecture must pass, from GREEN's DX1 standard and good practice."""
    by_id = {c.id: c for c in a.components}
    links = [(c.source, c.target) for c in a.connections]
    name = lambda i: by_id[i].name  # noqa: E731
    out: list[Check] = []

    def add(cid: str, title: str, must: bool, bad: list[str], good: str, problem: str, components: Optional[list[str]] = None) -> None:
        out.append(Check(id=cid, name=title, must=must, ok=not bad, detail=good if not bad else f"{problem} {', '.join(bad)}.", components=components or []))

    covered = {r for c in a.components for r in c.requirements}
    add("coverage", "Every BRD requirement has a part that delivers it", True, [r for r in known if r not in covered],
        f"All {len(known)} requirements are covered." if known else "The BRD has no numbered requirements to check.", "No part delivers")

    # From the people, along connections in either direction, but not through another person.
    reached = {c.id for c in a.components if c.kind == "person"}
    todo = list(reached)
    while todo:
        here = todo.pop()
        for s, t in links:
            other = t if s == here else s if t == here else None
            if other and other not in reached:
                reached.add(other)
                todo.append(other)
    lost = [c.id for c in a.components if c.id not in reached]
    add("connected", "Every part is connected", True, [name(i) for i in lost], "Every part is reached from a user.", "Not connected to anything a user uses:", lost)

    exposed = [t for s, t in links if by_id[t].kind == "store" and by_id[s].kind in ("person", "edge", "app", "external")]
    exposed += [s for s, t in links if by_id[s].kind == "store" and by_id[t].kind in ("person", "edge", "app")]
    exposed = list(dict.fromkeys(exposed))
    add("private-data", "Data stores are private", True, [name(i) for i in exposed], "Only services and workers reach the data stores.", "Reached without going through a service:", exposed)

    edges = {c.id for c in a.components if c.kind == "edge"}
    open_to_users = [t for s, t in links if by_id[s].kind == "person" and by_id[t].zone in ("production", "recovery")]
    add("front-door", "People come in through one protected front door", True, [name(i) for i in dict.fromkeys(open_to_users)] if edges else ["the edge (Cloudflare) is missing"],
        "All traffic from people passes the edge first.", "Open to people without the edge:", list(dict.fromkeys(open_to_users)))

    recovery = {c.id for c in a.components if c.zone == "recovery"}
    stores = [c for c in a.components if c.kind == "store" and c.zone == "production" and not REBUILDABLE.search(f"{c.name} {c.tech}")]
    unsafe = [c.id for c in stores if not any((s == c.id and t in recovery) or (t == c.id and s in recovery) for s, t in links)]
    add("backup", "Every data store is backed up on the second server", True, [name(i) for i in unsafe], "Every store that cannot be rebuilt has a recovery copy.", "No recovery copy for", unsafe)

    outside = [c.id for c in a.components if c.kind != "person" and (c.outside_dx1 or NOT_DX1.search(c.tech))]
    add("stack", "Only DX1 technology is used", True, [f"{name(i)} ({by_id[i].tech})" for i in outside], "Every technology is in the DX1 stack.", "Outside DX1, so the CEO must decide first:", outside)

    planned = {f.component for f in a.failures}
    unplanned = [c.id for c in a.components if (c.kind == "external" or c in stores) and c.id not in planned]
    add("failure", "There is a plan for when something fails", False, [name(i) for i in unplanned], "Every outside service and data store has a plan.", "No plan for", unplanned)

    pairs = {frozenset(p) for p in links}
    broken = [f"{f.name} ({name(x.component)} to {name(y.component)})" for f in a.flows for x, y in zip(f.steps, f.steps[1:])
              if x.component != y.component and frozenset((x.component, y.component)) not in pairs]
    add("flows", "User flows follow real connections", False, broken, f"All {len(a.flows)} flows follow the connections.", "Steps with no connection between them:")
    return out


def _ready(raw: Any, known: list[str]) -> Architecture:
    """The design with clean ids and only references to parts that exist."""
    try:
        a = Architecture.model_validate(raw)
    except ValidationError as exc:
        logger.error("gact.architecture.unreadable: %s", exc.errors()[:3])
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO}'s design could not be read. Please try again.") from exc
    ids: dict[str, str] = {}
    used: set[str] = set()
    for c in a.components:
        base = sid = _slug(c.id or c.name)
        n = 2
        while sid in used:
            sid, n = f"{base}-{n}", n + 1
        used.add(sid)
        ids.setdefault(c.id, sid)
        c.id = sid
        c.requirements = [r for r in dict.fromkeys(c.requirements) if not known or r in known]
    ref = lambda i: ids.get(i, i)  # noqa: E731
    seen: set[tuple[str, str]] = set()
    kept = []
    for k in a.connections:
        k.source, k.target = ref(k.source), ref(k.target)
        if k.source in used and k.target in used and k.source != k.target and (k.source, k.target) not in seen:
            seen.add((k.source, k.target))
            kept.append(k)
    a.connections = kept
    for f in a.flows:
        for s in f.steps:
            s.component = ref(s.component)
        f.steps = [s for s in f.steps if s.component in used]
    a.flows = [f for f in a.flows if len(f.steps) > 1]
    for d in a.data:
        d.store = ref(d.store)
    a.data = [d for d in a.data if d.store in used]
    for part in (a.security, a.failures):
        for x in part:
            x.component = ref(x.component)
    a.security = [x for x in a.security if x.component in used]
    a.failures = [x for x in a.failures if x.component in used]
    return a


# ---------- Prompts ----------
SYSTEM = (
    "You are the principal software architect at GREEN DigitALL. From a Business Requirements Document (BRD), and the screens and Product Requirements "
    "Document (PRD) when they are given, you design the architecture a small team can build, run and afford.\n\n"
    "How to work:\n"
    "- Start from what the BRD asks for: who uses the product and where, what must never be lost, what must stay private, what is slow, what must keep "
    "working when something fails. Those are the drivers; the design answers them.\n"
    "- Choose the smallest design that meets every requirement. Every part earns its place: say in 'why' which need puts it there. Leave out parts that "
    "are only there because they are fashionable, and parts for needs the BRD does not have.\n"
    "- Split services by business area only inside one deployable application, unless a requirement needs a part to run on its own.\n"
    "- Move slow or repeated work (reports, imports, AI calls, sending messages) to a worker behind a queue, only when the BRD has such work.\n"
    "- Where people approve, pay, accept or return something, keep an audit record that cannot be edited.\n"
    "- AI, when the BRD needs it, sits behind one service that limits what is sent out, and a person confirms before a record changes.\n"
    "- Use only what the documents say. Never invent volumes, prices, dates or names; put what is missing in open_questions.\n\n"
    "GREEN's DX1 stack, which the design must use:\n"
    "- Web app: React 19 and Vite, mobile first; an installable offline app (PWA) when people work without a connection. Maps: MapLibre with OpenStreetMap.\n"
    "- Application: Python 3.12 and FastAPI, one deployable with a module for each business area.\n"
    "- Data: PostgreSQL 16, with PostGIS when places matter and its own full-text search. Files: a private file store on the server.\n"
    "- Background work: Redis 7 with RQ workers. Hosting: Docker containers on VPS1 for production. VPS2 holds backups and restore drills, and a standby if "
    "the BRD needs fast recovery. No Kubernetes and no microservices.\n"
    "- Edge: Cloudflare for DNS, TLS and the web application firewall. Sign-in: Google Workspace with a second factor for staff; email and password with a "
    "code for others. Email: SMTP. Errors: Sentry. AI: the Claude API. Backups: pg_dump and restic, with a copy off site.\n"
    "Set outside_dx1 to true only when a requirement cannot be met with this stack, and explain it in decisions.\n\n"
    "What to return:\n"
    "- summary: 3 to 5 plain sentences a business owner understands: what the design is and why it fits this BRD.\n"
    "- drivers: 3 to 6 needs that shape the design; source is the BR id or the BRD section.\n"
    "- components: 8 to 18 parts. id: short lower-case words with hyphens. name: at most 24 characters. tech: at most 30 characters. kind: person (a "
    "role that uses it), edge, app (runs in a browser or phone), service, worker, store or external. zone: users, edge, production, recovery (VPS2) "
    "or external. One person part for each role that uses the product differently. Show the business modules as services in production. purpose: what it "
    "does in this product. requirements: the BR ids it delivers; every BR id appears on at least one part that is not a person.\n"
    "- connections: source calls or sends to target. label: 1 to 3 words on what passes. detail: the protocol and what is sent. in_background: true when "
    "nobody waits for it. People reach only the edge; the edge reaches only apps and services; only services and workers reach stores; every store that "
    "cannot be rebuilt sends a copy to a part in recovery. Do not draw a connection back for a reply.\n"
    "- options: the 3 shapes you considered, honestly compared for this product; exactly one is chosen.\n"
    "- data: each main group of records, the store that holds it (component id), sensitivity, retention and how it is recovered. Write 'To be confirmed' "
    "for retention the BRD does not give.\n"
    "- flows: the 3 to 5 most important things people do, step by step through component ids, each step connected to the one before it.\n"
    "- security: the real threats to this product, each on a component id with its control.\n"
    "- failures: for every external part and every store, what people notice when it fails and what the design does about it.\n"
    "- decisions: 4 to 7 choices that would be costly to change later, with the alternatives, the reason and what is given up.\n"
    "- open_questions: what must be answered before building, and by whom when the BRD says so.\n"
    "Write plain British English in short sentences, with no markdown."
)


async def _inputs(acc: dict, intake_id: str) -> dict[str, Any]:
    """The saved BRD, and the screens and PRD when there are any."""
    text = await _load_brd(acc, intake_id)
    key = _set_id(acc, intake_id)
    screens = await _db(screen_sets.find_one({"_id": key}))
    prd = await _db(prds.find_one({"_id": key}))
    prd_text = brd_text(prd["html"]) if prd else ""
    return {"brd": text, "prd": prd_text, "screens": screens, "known": _requirement_ids(text),
            "basis": hashlib.sha256(f"{text}\n{prd_text}".encode("utf-8")).hexdigest()}


def _prompt(inputs: dict[str, Any]) -> list[dict[str, Any]]:
    """The rules and documents. The same for a design, its improvement and later changes, so it is cached."""
    body = f"{SYSTEM}\n\n<brd>\n{inputs['brd']}\n</brd>"
    if inputs["screens"]:
        view = [{k: s[k] for k in ("name", "purpose", "device", "used_by", "actions", "data", "requirements")} for s in _bases(inputs["screens"]["screens"])]
        body += f"\n\n<screens>\n{json.dumps(view, ensure_ascii=False)}\n</screens>"
    if inputs["prd"]:
        body += f"\n\n<prd>\n{inputs['prd']}\n</prd>"
    return [{"type": "text", "text": body, "cache_control": {"type": "ephemeral"}}]


def _findings(checks: list[Check]) -> str:
    return "\n".join(f"- {c.name}: {c.detail}" for c in checks if not c.ok)


# ---------- Designing, as a stream ----------
class _Progress:
    """The items finished so far in each list of a design whose JSON is still arriving."""
    def __init__(self) -> None:
        self.buf = ""
        self.sent: dict[str, int] = {}

    def feed(self, piece: str) -> list[tuple[str, dict]]:
        self.buf += piece
        if "}" not in piece and "]" not in piece:
            return []
        try:
            data = jiter.from_json(self.buf.encode("utf-8"), partial_mode=True)
        except ValueError:
            return []
        out = []
        keys = [k for k in data if isinstance(data[k], list) and k != "changes"]
        for k in keys:
            ready = len(data[k]) - (1 if k == list(data)[-1] else 0)  # the last item is still being written
            if ready > self.sent.get(k, 0):
                out.append(("part", {"name": k, "items": data[k][self.sent.get(k, 0):ready]}))
                self.sent[k] = ready
        return out


async def _ask(system: list[dict[str, Any]], prompt: str, schema: dict, answer: dict[str, Any]) -> AsyncIterator[tuple[str, dict]]:
    """Streams progress, and leaves the finished JSON in answer["data"]."""
    progress = _Progress()
    async for kind, piece in claude_client.stream_json(system, prompt, schema, who=WHO, model=claude_client.default_model(), max_tokens=MAX_TOKENS):
        if kind == "final":
            answer["data"] = json.loads(piece)
        else:
            for item in progress.feed(piece):
                yield item


async def _work(inputs: dict[str, Any], prompt: str, schema: dict, result: dict[str, Any], kept: Optional[dict[str, Any]] = None) -> AsyncIterator[tuple[str, dict]]:
    """Design, check and, when a rule fails, improve once. Leaves the best design in result. `kept` holds parts Claude does not return."""
    system, answer = _prompt(inputs), {}
    yield "stage", {"stage": "design"}
    async for item in _ask(system, prompt, schema, answer):
        yield item
    first = _ready({**(kept or {}), **answer["data"]}, inputs["known"])
    checks = check(first, inputs["known"])
    result.update(architecture=first, checks=checks, data=answer["data"], improved=False)
    yield "stage", {"stage": "check", "failed": [c.name for c in checks if not c.ok]}
    if all(c.ok for c in checks):
        return
    yield "stage", {"stage": "improve"}
    fix = (
        f"{prompt}\n\nThis is your draft:\n<draft>\n{json.dumps(answer['data'], ensure_ascii=False)}\n</draft>\n\nThe review found these problems:\n{_findings(checks)}\n\n"
        "Return the whole design with these problems solved by better design, not by removing what the BRD needs. Keep everything else, with the same ids."
        + (" If the person asked for something that breaks a rule, keep what they asked for." if schema is CHANGE_JSON_SCHEMA else "")
    )
    try:
        second_answer: dict[str, Any] = {}
        async for _ in _ask(system, fix, schema, second_answer):
            yield "working", {}
        second = _ready({**(kept or {}), **second_answer["data"]}, inputs["known"])
    except (anthropic.APIError, HTTPException, ValueError) as exc:
        logger.warning("gact.architecture.improve_failed: %s", type(exc).__name__)
        return  # the first design is still good to show, with its findings
    better = check(second, inputs["known"])
    score = lambda cs: (sum(c.must and not c.ok for c in cs), sum(not c.ok for c in cs))  # noqa: E731
    if score(better) <= score(checks):
        result.update(architecture=second, checks=better, data=second_answer["data"], improved=True)


async def _guarded(source: AsyncIterator[tuple[str, dict]]) -> AsyncIterator[tuple[str, dict]]:
    """Turns errors into an event the page can show."""
    try:
        async for item in source:
            yield item
    except anthropic.APIError as exc:
        yield "error", {"message": claude_client.model_error(exc, WHO).detail}
    except HTTPException as exc:
        yield "error", {"message": exc.detail}
    except Exception:
        logger.exception("gact.architecture.failed")
        yield "error", {"message": "The architecture could not be designed. Please try again."}


class Revision(BaseModel):
    r: int
    note: str
    at: datetime
    architecture: Architecture


class ArchitectureOut(BaseModel):
    intake_id: str
    product: str
    architecture: Architecture
    checks: list[Check]
    requirements: list[str]
    status: Literal["draft", "approved"]
    approved_by: Optional[str] = None
    approved_at: Optional[datetime] = None
    # What it was designed from, and whether that changed since.
    sources: list[str]
    outdated: bool
    revision: int
    history: list[Revision]
    model: str
    updated_at: datetime


async def _load(acc: dict, intake_id: str) -> dict:
    await _get_owned(acc, intake_id)
    doc = await _db(architectures.find_one({"_id": _set_id(acc, intake_id)}))
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No architecture designed for this intake yet.")
    return doc


async def _out(acc: dict, doc: dict) -> ArchitectureOut:
    try:
        outdated = (await _inputs(acc, doc["intake_id"]))["basis"] != doc["basis"]
    except HTTPException as exc:
        if exc.status_code != status.HTTP_409_CONFLICT:
            raise
        outdated = True  # the BRD is gone
    a = Architecture.model_validate(doc["architecture"])
    return ArchitectureOut(
        **{k: doc.get(k) for k in ("intake_id", "product", "status", "approved_by", "sources", "revision", "model", "requirements")},
        architecture=a, checks=check(a, doc["requirements"]), outdated=outdated,
        approved_at=_utc(doc["approved_at"]) if doc.get("approved_at") else None,
        history=[{**h, "at": _utc(h["at"])} for h in doc["history"]], updated_at=_utc(doc["updated_at"]))


async def _store(acc: dict, intake_id: str, a: Architecture, note: str, extra: dict[str, Any], expected: Optional[int]) -> None:
    """Adds a revision. With `expected`, only when the stored one is still that revision."""
    key, now = _set_id(acc, intake_id), datetime.now(timezone.utc)
    old = await _db(architectures.find_one({"_id": key}))
    current = old["revision"] if old else 0
    if expected is not None and expected != current:
        raise HTTPException(status.HTTP_409_CONFLICT, "The architecture changed since you opened it. Reload the page and try again.")
    body = a.model_dump()
    history = [*(old["history"] if old else []), {"r": current + 1, "note": note, "at": now, "architecture": body}][-MAX_REVISIONS:]
    fields = {"account_id": acc["_id"], "intake_id": intake_id, "architecture": body, "history": history, "revision": current + 1, "status": "draft",
              "approved_by": None, "approved_at": None, "updated_at": now, **extra}
    if old:
        res = await _db(architectures.update_one({"_id": key, "revision": current}, {"$set": fields}))
        if res.matched_count != 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "The architecture changed while this was being saved. Reload the page and try again.")
    else:
        await _db(architectures.insert_one({"_id": key, "created_at": now, **fields}))


def _product(inputs: dict[str, Any]) -> str:
    if inputs["screens"]:
        return inputs["screens"]["product"]
    title = re.search(r"^# (.+)$", inputs["brd"], re.M)
    return re.sub(r"[\s:,-]*(business requirements document|\bbrd\b).*$", "", title.group(1), flags=re.I).strip()[:80] or "Product" if title else "Product"


@router.post("/{intake_id}/design", summary="Claude designs the architecture from the BRD, streamed as server-sent events",
             responses={200: {"content": {"text/event-stream": {}}}})
async def design(intake_id: str, acc: dict = Depends(access)):
    inputs = await _inputs(acc, intake_id)
    claude_client.get_client(WHO)  # a missing key is an ordinary error, not a broken stream
    sources = ["BRD", *(["screens"] if inputs["screens"] else []), *(["PRD"] if inputs["prd"] else [])]

    async def run() -> AsyncIterator[tuple[str, dict]]:
        result: dict[str, Any] = {}
        yield "start", {"sources": sources}
        async for item in _work(inputs, "Design the architecture for this product.", ARCH_JSON_SCHEMA, result):
            yield item
        note = f"Designed from the {', '.join(sources)}" + (", then improved after the checks" if result["improved"] else "")
        await _store(acc, intake_id, result["architecture"], note, {
            "product": _product(inputs), "sources": sources, "basis": inputs["basis"], "requirements": inputs["known"], "model": claude_client.default_model()}, None)
        logger.info("gact.architecture.designed: intake=%s account=%s parts=%s improved=%s", intake_id, acc["_id"], len(result["architecture"].components), result["improved"])
        yield "done", (await _out(acc, await _load(acc, intake_id))).model_dump(mode="json")

    return sse.stream(_guarded(run()))


@router.get("/{intake_id}", response_model=ArchitectureOut, summary="The stored architecture for this intake")
async def get_architecture(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, await _load(acc, intake_id))


class ChangeIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    instruction: str = Field(min_length=1, max_length=2000)


@router.post("/{intake_id}/change", summary="Claude proposes a change to the architecture, streamed; nothing is stored",
             responses={200: {"content": {"text/event-stream": {}}}})
async def change(intake_id: str, body: ChangeIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    inputs = await _inputs(acc, intake_id)
    claude_client.get_client(WHO)
    prompt = (
        f"This is the current architecture:\n<current>\n{json.dumps(doc['architecture'], ensure_ascii=False)}\n</current>\n\n"
        f"The person asked for this change:\n<request>\n{body.instruction}\n</request>\n\n"
        "Return the whole architecture with the change made well: update the connections, data, flows, security, failures and decisions it touches, and copy "
        "everything else exactly, with the same ids. changes lists what is different and why it matters, one short sentence each. If part of the request is "
        "unclear, unnecessary for this BRD or would do harm, say so in not_done; otherwise leave not_done empty."
    )

    async def run() -> AsyncIterator[tuple[str, dict]]:
        result: dict[str, Any] = {}
        async for name, data in _work(inputs, prompt, CHANGE_JSON_SCHEMA, result, {k: doc["architecture"][k] for k in KEPT_IN_CHANGES}):
            yield ("working", {}) if name == "part" else (name, data)
        yield "proposal", {
            "architecture": result["architecture"].model_dump(), "checks": [c.model_dump() for c in result["checks"]],
            "changes": [str(c) for c in result["data"].get("changes", [])], "not_done": str(result["data"].get("not_done", "")), "revision": doc["revision"]}

    return sse.stream(_guarded(run()))


class RevisionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    architecture: dict[str, Any]
    note: str = Field(min_length=1, max_length=2000)
    revision: int = Field(description="The revision this replaces, so two people cannot overwrite each other")


@router.put("/{intake_id}", response_model=ArchitectureOut, summary="Store a new revision of the architecture")
async def save_revision(intake_id: str, body: RevisionIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    await _store(acc, intake_id, _ready(body.architecture, doc["requirements"]), body.note, {}, body.revision)
    return await _out(acc, await _load(acc, intake_id))


@router.post("/{intake_id}/approve", response_model=ArchitectureOut, summary="Approve the current revision")
async def approve(intake_id: str, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    out = await _out(acc, doc)
    if out.outdated:
        raise HTTPException(status.HTTP_409_CONFLICT, "The BRD or PRD changed. Design the architecture again before approving it.")
    failing = [c.name for c in out.checks if c.must and not c.ok]
    if failing:
        raise HTTPException(status.HTTP_409_CONFLICT, f"Fix this check first: {failing[0]}.")
    now = datetime.now(timezone.utc)
    res = await _db(architectures.update_one({"_id": doc["_id"], "revision": doc["revision"]}, {"$set": {
        "status": "approved", "approved_by": acc.get("name") or acc["_id"], "approved_at": now, "updated_at": now}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "The architecture changed while you were approving it. Check it and try again.")
    logger.info("gact.architecture.approved: intake=%s account=%s", intake_id, acc["_id"])
    return await _out(acc, await _load(acc, intake_id))
