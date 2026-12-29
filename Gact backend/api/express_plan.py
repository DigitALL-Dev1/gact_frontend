"""Express (short track) planning API: the build work estimated from the project's documents, and the CEO's decision to build.

Routes, all under /api/gact/plan. People open their own projects; the CEO opens all of them.
  POST /{intake_id}/estimate   Claude breaks the product into build tasks with hours, sent as server-sent events, then stored
  GET  /{intake_id}            the stored plan and its decision (404 when nothing is estimated yet)
  PUT  /{intake_id}/tasks      save the reviewed tasks
  PUT  /{intake_id}/settings   save the forecast settings and scenarios
  POST /{intake_id}/request    send the chosen plan to the CEO for approval; sending again replaces it
  DELETE /{intake_id}/request  take it back
  POST /{intake_id}/decision   the CEO records Go, No-go or Pivot, with the cost baseline and cap

The CEO's list of what is waiting is in approvals.py.

Claude estimates the work only. Costs and dates are calculated in the browser from the tasks and the settings, by the
simulation in the frontend's data/planModel.ts. After a Go the plan is locked until the CEO records a Pivot. A plan whose
tasks change while it waits is no longer the plan that was sent, so it leaves the CEO's list and has to be sent again.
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
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from api import claude_client, sse
from api.express_architecture import _inputs as _documents
from api.express_architecture import _product, architectures
from api.express_screens import _bases, _obj, _requirement_ids, _set_id, _utc
from api.gact_db import db
from api.gact_intake import _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access("Design and invest")

WHO = "The planner"
MAX_TASKS = 80
MAX_DECISIONS = 50

# One plan per account and intake.
plans = db["plans"]

Text = Annotated[str, Field(max_length=1500)]
Short = Annotated[str, Field(max_length=200)]
Hours = Annotated[float, Field(ge=0.5, le=400)]


class _Part(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)


class Task(_Part):
    id: str = Field(default="", max_length=20)
    title: Annotated[str, Field(min_length=1, max_length=160)]
    detail: Text = ""
    area: Short = ""
    priority: Literal["M", "S", "C"] = "M"
    # Hours for one skilled developer working without AI agents: at best, most likely, at worst.
    low: Hours
    likely: Hours
    high: Hours
    # How much of it an AI agent can do under review.
    agent_fit: Literal["high", "medium", "low"] = "medium"
    requirements: list[Short] = Field(default_factory=list, max_length=60)
    depends_on: list[str] = Field(default_factory=list, max_length=MAX_TASKS)

    @model_validator(mode="after")
    def _in_order(self) -> "Task":
        self.low, self.likely, self.high = sorted((self.low, self.likely, self.high))
        return self


class Risk(_Part):
    risk: Text
    effect: Text
    mitigation: Text


class Service(_Part):
    name: Short
    why: Text


class Estimate(_Part):
    summary: Annotated[str, Field(max_length=3000)]
    tasks: list[Task] = Field(min_length=1)
    risks: list[Risk]
    paid_services: list[Service]
    assumptions: list[Text]


class Params(BaseModel):
    """The forecast settings, as the sliders on the page set them."""
    model_config = ConfigDict(extra="forbid")
    scope: int = Field(ge=0, le=2)
    builders: int = Field(ge=1, le=10)
    hoursPerDay: float = Field(ge=1, le=12)
    automation: float = Field(ge=0, le=100)
    reviewRounds: int = Field(ge=0, le=6)
    contingency: float = Field(ge=0, le=100)
    hourlyRate: float = Field(gt=0, le=500)
    otherCosts: float = Field(ge=0, le=10_000_000)


class Scenario(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    params: Params
    source: Literal["yours", "solve"]


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    params: Params
    name: str = Field(min_length=1, max_length=80)
    target: Optional[float] = Field(default=None, gt=0, le=100_000_000, description="Target budget in USD; empty when there is none")
    scenarios: list[Scenario] = Field(default_factory=list, max_length=20)


class Decision(BaseModel):
    decision: Literal["Go", "No-go", "Pivot"]
    option: str
    reason: str
    # What Go approved: half of the simulated runs cost less than the baseline, four in five less than the cap.
    baseline: Optional[float] = None
    cap: Optional[float] = None
    hours: Optional[float] = None
    days: Optional[float] = None
    params: Optional[Params] = None
    by: str
    at: datetime
    # Who asked for it, when the plan was sent for approval.
    sent_by: str = ""


class Request(BaseModel):
    """The plan as it was sent to the CEO."""
    option: str
    note: str
    baseline: float
    cap: float
    hours: float
    days: float
    params: Params
    by: str
    at: datetime


class PlanOut(BaseModel):
    intake_id: str
    product: str
    summary: str
    tasks: list[Task]
    risks: list[Risk]
    paid_services: list[Service]
    assumptions: list[str]
    # Requirements to build, and those no task covers.
    requirements: list[str]
    uncovered: list[str]
    sources: list[str]
    # A document this was estimated from changed since.
    outdated: bool
    settings: Optional[Settings]
    # Waiting for the CEO's answer.
    request: Optional[Request]
    decision: Optional[Decision]
    decisions: list[Decision]
    revision: int
    model: str
    updated_at: datetime


_T, _N, _TEXTS = {"type": "string"}, {"type": "number"}, {"type": "array", "items": {"type": "string"}}
ESTIMATE_JSON_SCHEMA = _obj({
    "summary": _T,
    "tasks": {"type": "array", "items": _obj({
        "id": _T, "title": _T, "detail": _T, "area": _T, "priority": {"type": "string", "enum": ["M", "S", "C"]},
        "low": _N, "likely": _N, "high": _N, "agent_fit": {"type": "string", "enum": ["high", "medium", "low"]},
        "requirements": _TEXTS, "depends_on": _TEXTS})},
    "risks": {"type": "array", "items": _obj({"risk": _T, "effect": _T, "mitigation": _T})},
    "paid_services": {"type": "array", "items": _obj({"name": _T, "why": _T})},
    "assumptions": _TEXTS,
})

SYSTEM = (
    "You are the delivery planner at GREEN DigitALL. From a product's documents you list the work needed to build and release its first version, and "
    "estimate the hours. The estimate decides whether the CEO pays for the build, so be realistic, not optimistic.\n\n"
    "Tasks:\n"
    "- 15 to 45 tasks that together deliver the whole product: setup, data model, sign-in, each screen on each device it needs, each service, "
    "integrations, offline use, AI features, security, automated tests, data loading, release, training and handover. Only what the documents need.\n"
    "- Each task gives something that can be checked, and takes one skilled developer 2 to 40 hours. Split bigger ones.\n"
    "- id: T01, T02 and so on, in a sensible build order. area: the business area or 'Foundation', 'Quality' or 'Release'.\n"
    "- priority: M, S or C from the requirements it serves. Work that everything needs is M.\n"
    "- requirements: the FR ids from the PRD it delivers, or the BR ids when there is no PRD. Every requirement appears on at least one task.\n"
    "- depends_on: only the tasks that must be finished before it can start. Do not chain tasks that can run side by side. "
    "An M task must not depend on an S or C task, because those may be left out: tests and release cover whatever is built.\n\n"
    "Hours:\n"
    "- Give hours for one skilled full-stack developer who knows this stack and works without AI agents. Agents, review rounds and contingency are "
    "calculated separately, so do not allow for them here.\n"
    "- low is the best case, likely the most probable, high the worst case that could really happen. Make the spread wide where the documents are vague, "
    "the work is new or it depends on someone else. Include writing the tests for the task.\n"
    "- agent_fit: how much of the task an AI coding agent can do under review. high for well-specified screens, forms, services and tests; medium for "
    "work that needs several decisions; low for accounts, servers, security review, talking to people and release.\n\n"
    "Also return:\n"
    "- summary: 3 or 4 plain sentences for a business owner: what is being built, which parts are the most work and what makes the estimate uncertain. No totals, prices or dates: they are calculated from your tasks.\n"
    "- risks: 4 to 7 real risks to the time or cost of this build, with the effect and what to do about each.\n"
    "- paid_services: outside services that may cost money, with why they are needed. Give no prices: they must be confirmed with the supplier.\n"
    "- assumptions: 4 to 8 things you took to be true, so a person can correct them.\n"
    "Write plain British English in short sentences, with no markdown. Never invent facts that are not in the documents."
)


# ---------- Reading and cleaning ----------
async def _inputs(acc: dict, intake_id: str) -> dict[str, Any]:
    """The BRD, and the screens, PRD and architecture when they are saved."""
    docs = await _documents(acc, intake_id)
    arch = await _db(architectures.find_one({"_id": _set_id(acc, intake_id)}))
    a = arch["architecture"] if arch else None
    frs = list(dict.fromkeys(re.findall(r"\bFR-[A-Z]{2,5}-\d{1,4}\b", docs["prd"])))
    basis = hashlib.sha256(f"{docs['basis']}\n{json.dumps(a, sort_keys=True) if a else ''}".encode("utf-8")).hexdigest()
    return {**docs, "architecture": a, "to_build": frs or docs["known"], "plan_basis": basis,
            "sources": ["BRD", *(["screens"] if docs["screens"] else []), *(["PRD"] if docs["prd"] else []), *(["architecture"] if a else [])]}


def documents_prompt(inputs: dict[str, Any]) -> str:
    """The project's documents, as far as they are saved."""
    out = f"<brd>\n{inputs['brd']}\n</brd>"
    if inputs["screens"]:
        screens = inputs["screens"]["screens"]
        desktop = {s["version_of"] for s in screens if s.get("version_of")}
        view = [{**{k: s[k] for k in ("name", "purpose", "actions", "data", "requirements")},
                 "devices": "desktop" if s["device"] == "web" else "phone and desktop" if s["id"] in desktop else "phone"} for s in _bases(screens)]
        out += f"\n\n<screens>\n{json.dumps(view, ensure_ascii=False)}\n</screens>"
    if inputs["prd"]:
        out += f"\n\n<prd>\n{inputs['prd']}\n</prd>"
    if inputs["architecture"]:
        a = inputs["architecture"]
        view = {"summary": a["summary"], "parts": [{k: c[k] for k in ("name", "tech", "kind", "purpose")} for c in a["components"]],
                "decisions": [{k: d[k] for k in ("decision", "choice")} for d in a["decisions"]], "security": [s["control"] for s in a["security"]]}
        out += f"\n\n<architecture>\n{json.dumps(view, ensure_ascii=False)}\n</architecture>"
    return out


def _prompt(inputs: dict[str, Any]) -> str:
    return documents_prompt(inputs) + "\n\nPlan and estimate the build of this product."


def _clean_tasks(tasks: list[Task], known: list[str]) -> list[Task]:
    """Unique ids in order, requirements that exist, and dependencies that never go round in a circle."""
    ids: dict[str, str] = {}
    tasks = tasks[:MAX_TASKS]
    for n, t in enumerate(tasks, 1):
        ids.setdefault(t.id or f"new-{n}", f"T{n:02d}")
    for n, t in enumerate(tasks, 1):
        t.id = f"T{n:02d}"
        t.requirements = [r for r in dict.fromkeys(t.requirements) if not known or r in known]
        t.depends_on = [d for d in dict.fromkeys(ids.get(x, "") for x in t.depends_on) if d and d != t.id]
    by_id = {t.id: t for t in tasks}

    def leads_to(start: str, goal: str) -> bool:
        todo, seen = [start], set()
        while todo:
            here = todo.pop()
            if here == goal:
                return True
            if here not in seen:
                seen.add(here)
                todo += done.get(here, [])
        return False

    done: dict[str, list[str]] = {}
    for t in tasks:
        done[t.id] = []
        for d in t.depends_on:
            if d in by_id and not leads_to(d, t.id):
                done[t.id].append(d)
        t.depends_on = done[t.id]
    return tasks


async def _load(acc: dict, intake_id: str) -> dict:
    await _get_owned(acc, intake_id)
    doc = await _db(plans.find_one({"_id": _set_id(acc, intake_id)}))
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nothing is planned for this project yet.")
    return doc


def _latest(doc: Optional[dict]) -> Optional[dict]:
    return doc["decisions"][-1] if doc and doc.get("decisions") else None


def _is_go_decision(decision: Optional[dict]) -> bool:
    return bool(decision and decision["decision"] == "Go")


def _refuse_after_go(doc: Optional[dict]) -> None:
    if _is_go_decision(_latest(doc)):
        raise HTTPException(status.HTTP_409_CONFLICT, "This plan was approved with a Go, so it is locked. The CEO can record a Pivot to change it.")


def _request(doc: dict) -> Optional[dict]:
    sent = doc.get("request")
    return {**sent, "at": _utc(sent["at"])} if sent else None


async def _out(acc: dict, doc: dict) -> PlanOut:
    try:
        outdated = (await _inputs(acc, doc["intake_id"]))["plan_basis"] != doc["basis"]
    except HTTPException as exc:
        if exc.status_code != status.HTTP_409_CONFLICT:
            raise
        outdated = True  # the BRD is gone
    covered = {r for t in doc["tasks"] for r in t["requirements"]}
    decisions = [{**d, "at": _utc(d["at"])} for d in doc.get("decisions", [])]
    return PlanOut(
        **{k: doc[k] for k in ("intake_id", "product", "summary", "tasks", "risks", "paid_services", "assumptions", "requirements", "sources", "revision", "model")},
        uncovered=[r for r in doc["requirements"] if r not in covered], outdated=outdated, settings=doc.get("settings"),
        request=_request(doc), decision=decisions[-1] if decisions else None, decisions=decisions, updated_at=_utc(doc["updated_at"]))


# ---------- 1. Estimate ----------
class _Progress:
    """The items finished so far in the first list of an answer whose JSON is still arriving; `after` is the field behind it."""
    def __init__(self, key: str = "tasks", after: str = "risks") -> None:
        self.key, self.after = key, after
        self.buf, self.sent = "", 0

    def feed(self, piece: str) -> list[dict]:
        self.buf += piece
        if "}" not in piece and "]" not in piece:
            return []
        try:
            data = jiter.from_json(self.buf.encode("utf-8"), partial_mode=True)
        except ValueError:
            return []
        items = data.get(self.key) or []
        ready = len(items) if self.after in data else len(items) - 1  # the last one is still being written
        new = items[self.sent:max(ready, self.sent)]
        self.sent += len(new)
        return new


@router.post("/{intake_id}/estimate", summary="Claude estimates the build work, streamed as server-sent events",
             responses={200: {"content": {"text/event-stream": {}}}})
async def estimate(intake_id: str, acc: dict = Depends(access)):
    inputs = await _inputs(acc, intake_id)
    key = _set_id(acc, intake_id)
    _refuse_after_go(await _db(plans.find_one({"_id": key})))
    claude_client.get_client(WHO)  # a missing key is an ordinary error, not a broken stream

    async def run() -> AsyncIterator[tuple[str, dict]]:
        yield "start", {"sources": inputs["sources"]}
        try:
            progress, final = _Progress(), ""
            async for kind, piece in claude_client.stream_json(SYSTEM, _prompt(inputs), ESTIMATE_JSON_SCHEMA, who=WHO, model=claude_client.default_model(), max_tokens=48000):
                if kind == "final":
                    final = piece
                    continue
                new = progress.feed(piece)
                if new:
                    yield "tasks", {"items": [{k: t.get(k) for k in ("id", "title", "area", "priority", "likely")} for t in new]}
            est = Estimate.model_validate_json(final)
            est.tasks = _clean_tasks(est.tasks, inputs["to_build"])
            now = datetime.now(timezone.utc)
            old = await _db(plans.find_one({"_id": key}))
            _refuse_after_go(old)  # a Go recorded while this was being written
            await _db(plans.update_one({"_id": key}, {"$set": {
                "account_id": acc["_id"], "intake_id": intake_id, "product": _product(inputs), **est.model_dump(), "requirements": inputs["to_build"],
                "sources": inputs["sources"], "basis": inputs["plan_basis"], "model": claude_client.default_model(), "updated_at": now, "request": None},
                "$inc": {"revision": 1}, "$setOnInsert": {"created_at": now, "decisions": []}}, upsert=True))
            logger.info("gact.plan.estimated: intake=%s account=%s tasks=%s", intake_id, acc.get("actor_id", acc["_id"]), len(est.tasks))
            yield "done", (await _out(acc, await _load(acc, intake_id))).model_dump(mode="json")
        except anthropic.APIError as exc:
            yield "error", {"message": claude_client.model_error(exc, WHO).detail}
        except HTTPException as exc:
            yield "error", {"message": exc.detail}
        except ValidationError as exc:
            logger.error("gact.plan.unreadable: %s", exc.errors()[:3])
            yield "error", {"message": f"{WHO}'s answer could not be read. Please try again."}
        except Exception:
            logger.exception("gact.plan.failed")
            yield "error", {"message": "The work could not be estimated. Please try again."}

    return sse.stream(run())


@router.get("/{intake_id}", response_model=PlanOut, summary="The stored plan and its decision")
async def get_plan(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, await _load(acc, intake_id))


# ---------- 2. Review and settings ----------
class TasksIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tasks: list[Task] = Field(min_length=1, max_length=MAX_TASKS)
    revision: int = Field(description="The revision these replace, so two people cannot overwrite each other")


@router.put("/{intake_id}/tasks", response_model=PlanOut, summary="Save the reviewed tasks")
async def save_tasks(intake_id: str, body: TasksIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    _refuse_after_go(doc)
    tasks = [t.model_dump() for t in _clean_tasks(body.tasks, doc["requirements"])]
    res = await _db(plans.update_one({"_id": doc["_id"], "revision": body.revision}, {
        "$set": {"tasks": tasks, "updated_at": datetime.now(timezone.utc), "request": None}, "$inc": {"revision": 1}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "The plan changed since you opened it. Reload the page and try again.")
    return await _out(acc, await _load(acc, intake_id))


@router.put("/{intake_id}/settings", response_model=PlanOut, summary="Save the forecast settings and scenarios")
async def save_settings(intake_id: str, body: Settings, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    _refuse_after_go(doc)
    await _db(plans.update_one({"_id": doc["_id"]}, {"$set": {"settings": body.model_dump()}}))
    return await _out(acc, await _load(acc, intake_id))


# ---------- 3. Ask the CEO ----------
class RequestIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    option: str = Field(min_length=1, max_length=80)
    note: str = Field(default="", max_length=2000)
    revision: int = Field(description="The plan revision that is sent")
    baseline: float = Field(gt=0)
    cap: float = Field(gt=0)
    hours: float = Field(gt=0)
    days: float = Field(gt=0)
    params: Params

    @model_validator(mode="after")
    def _in_order(self) -> "RequestIn":
        if self.cap < self.baseline:
            raise ValueError("The cap cannot be below the baseline")
        return self


async def _set_request(acc: dict, doc: dict, revision: int, request: Optional[dict]) -> PlanOut:
    # The revision moves on, so the CEO can never approve something else than the page showed.
    res = await _db(plans.update_one({"_id": doc["_id"], "revision": revision}, {"$set": {"request": request}, "$inc": {"revision": 1}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "The plan changed since you opened it. Reload the page and try again.")
    return await _out(acc, await _load(acc, doc["intake_id"]))


@router.post("/{intake_id}/request", response_model=PlanOut, summary="Send the chosen plan to the CEO for approval")
async def send_request(intake_id: str, body: RequestIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    _refuse_after_go(doc)
    if (await _out(acc, doc)).outdated:
        raise HTTPException(status.HTTP_409_CONFLICT, "A document changed after this estimate. Estimate the work again before you send it.")
    actor = acc.get("actor_id", acc["_id"])
    out = await _set_request(acc, doc, body.revision, {
        **body.model_dump(exclude={"revision"}), "by": acc.get("name") or "GREEN staff", "by_id": actor, "at": datetime.now(timezone.utc)})
    logger.info("gact.plan.sent: intake=%s actor=%s cap=%s", intake_id, actor, body.cap)
    return out


@router.delete("/{intake_id}/request", response_model=PlanOut, summary="Take the plan back before the CEO answers")
async def take_back(intake_id: str, revision: int, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    if not doc.get("request"):
        raise HTTPException(status.HTTP_409_CONFLICT, "This plan is not waiting for the CEO any more.")
    return await _set_request(acc, doc, revision, None)


# ---------- 4. Decide ----------
class DecisionIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    decision: Literal["Go", "No-go", "Pivot"]
    option: str = Field(min_length=1, max_length=80)
    reason: str = Field(default="", max_length=2000)
    revision: int = Field(description="The plan revision the decision is about")
    baseline: Optional[float] = Field(default=None, gt=0)
    cap: Optional[float] = Field(default=None, gt=0)
    hours: Optional[float] = Field(default=None, gt=0)
    days: Optional[float] = Field(default=None, gt=0)
    params: Optional[Params] = None

    @model_validator(mode="after")
    def _complete(self) -> "DecisionIn":
        if self.decision == "Go":
            if None in (self.baseline, self.cap, self.hours, self.days, self.params):
                raise ValueError("Go needs the baseline, cap, hours, days and settings it approves")
            if self.cap < self.baseline:
                raise ValueError("The cap cannot be below the baseline")
        elif not self.reason:
            raise ValueError("Give a reason")
        return self


@router.post("/{intake_id}/decision", response_model=PlanOut, summary="The CEO records Go, No-go or Pivot")
async def decide(intake_id: str, body: DecisionIn, acc: dict = Depends(access)):
    if acc.get("role") != "CEO":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the CEO decides whether to build.")
    doc = await _load(acc, intake_id)
    if body.decision == "Go":
        _refuse_after_go(doc)
        if (await _out(acc, doc)).outdated:
            raise HTTPException(status.HTTP_409_CONFLICT, "A document changed after this estimate. Estimate the work again before a Go.")
    now = datetime.now(timezone.utc)
    fields = body.model_dump(exclude={"revision"})
    if body.decision != "Go":
        fields.update(baseline=None, cap=None, hours=None, days=None, params=None)
    entry = {**fields, "by": acc.get("name") or "CEO", "by_id": acc.get("actor_id", acc["_id"]), "at": now,
             "sent_by": (doc.get("request") or {}).get("by", "")}
    decisions = [*doc.get("decisions", []), entry][-MAX_DECISIONS:]
    res = await _db(plans.update_one({"_id": doc["_id"], "revision": body.revision}, {"$set": {"decisions": decisions, "updated_at": now, "request": None}, "$inc": {"revision": 1}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "The plan changed since you opened it. Check it and decide again.")
    logger.info("gact.plan.decided: intake=%s decision=%s actor=%s cap=%s", intake_id, body.decision, entry["by_id"], entry["cap"])
    return await _out(acc, await _load(acc, intake_id))
