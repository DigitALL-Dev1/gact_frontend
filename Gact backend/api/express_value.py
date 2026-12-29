"""Express (short track) operate and value API: did the product help, what is going wrong, and does it go on.

Routes, all under /api/gact/value. People open their own projects; the CEO opens all of them.
  GET    /{intake_id}                              goals with their numbers, problems, decisions and whether a review is due
  POST   /{intake_id}/goals/draft                  Claude reads the goals from the BRD and PRD; goals already there stay as they are
  POST   /{intake_id}/goals                        add a goal by hand
  PATCH  /{intake_id}/goals/{id}                   change a goal
  DELETE /{intake_id}/goals/{id}                   remove a goal
  POST   /{intake_id}/goals/{id}/numbers           record a measured number
  DELETE /{intake_id}/goals/{id}/numbers/{n}       remove a wrong number
  POST   /{intake_id}/problems                     report a problem, with a fix task on the build board when wanted
  POST   /{intake_id}/problems/{id}/solve          say how it was solved
  POST   /{intake_id}/decision                     the CEO's review: continue, scale, fix or retire

Claude only copies goals out of the documents. Every measured number comes from a person, and progress is calculated here.
"""
import logging
import secrets
from datetime import date, datetime, timezone
from typing import Annotated, Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, ValidationError

from api import claude_client
from api.express_build import add_fix, builds, fix_steps
from api.express_plan import _inputs, documents_prompt, plans
from api.express_release import _split, releases
from api.express_screens import _obj, _set_id, _utc
from api.gact_db import db
from api.gact_intake import _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access("Run and value")

WHO = "The goal reader"
MAX_GOALS = 30
MAX_NUMBERS = 200
MAX_PROBLEMS = 500
REVIEW_MONTHS = 3

# One document per account and intake.
value_checks = db["value_checks"]

When = Annotated[datetime, AfterValidator(_utc)]
Number = Annotated[float, Field(ge=-1e12, le=1e12, allow_inf_nan=False)]


# ---------- Shapes ----------
class GoalFields(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=160)
    unit: str = Field(default="", max_length=30)
    better: Literal["higher", "lower"] = "higher"
    # Before the product, and what it should become. Empty when the documents do not say.
    baseline: Optional[Number] = None
    target: Optional[Number] = None
    by_when: str = Field(default="", max_length=80)
    how: str = Field(default="", max_length=500)


class Reading(BaseModel):
    id: str
    value: float
    on: str
    person: str
    note: str
    at: When
    by: str


class GoalOut(GoalFields):
    id: str
    numbers: list[Reading]
    latest: Optional[Reading]
    # 0 at the baseline, 1 at the target; empty when it cannot be calculated.
    progress: Optional[float]
    state: Literal["no-target", "no-number", "reached", "better", "same", "worse"]


class Problem(BaseModel):
    id: str
    title: str
    detail: str
    effect: Literal["stops", "hinders", "small"]
    person: str
    at: When
    by: str
    fix_task: str
    solved: str
    solved_at: Optional[When] = None
    solved_by: str = ""
    # The fix task is done, so someone can check it and close the problem.
    fix_done: bool = False


class Decision(BaseModel):
    decision: Literal["continue", "scale", "fix", "retire"]
    reason: str
    by: str
    at: When
    # How the goals stood at that moment.
    reached: int
    goals: int


class LiveOut(BaseModel):
    version: str
    since: When
    url: str


class ValueOut(BaseModel):
    intake_id: str
    product: str
    # The version people use now, and the day the product first went online.
    live: Optional[LiveOut]
    online_since: Optional[When]
    goals: list[GoalOut]
    reached: int
    problems: list[Problem]
    open_problems: int
    decisions: list[Decision]
    review_on: Optional[date]
    review_due: bool
    spent: Optional[float]
    has_board: bool


# ---------- Calculating ----------
def _add_months(day: date, months: int) -> date:
    month = day.month - 1 + months
    year, month = day.year + month // 12, month % 12 + 1
    last = [31, 29 if year % 4 == 0 and (year % 100 or year % 400 == 0) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
    return date(year, month, min(day.day, last))


def _goal_out(g: dict) -> GoalOut:
    numbers = sorted(g["numbers"], key=lambda n: (n["on"], _utc(n["at"])))
    latest = numbers[-1] if numbers else None
    base, target = g["baseline"], g["target"]
    up = g["better"] == "higher"
    ahead = lambda a, b: a > b if up else a < b  # noqa: E731
    progress = None
    if latest is None:
        state = "no-number"
    else:
        now = latest["value"]
        if base is not None and target is not None and ahead(target, base):
            progress = (now - base) / (target - base)
        if target is not None and not ahead(target, now):
            state = "reached"
        elif base is not None:
            state = "better" if ahead(now, base) else "same" if now == base else "worse"
        else:
            state = "same" if target is not None else "no-target"
        if target is None and state != "worse" and base is None:
            state = "no-target"
    return GoalOut(**{k: g[k] for k in ("id", *GoalFields.model_fields)}, numbers=numbers, latest=latest, progress=progress, state=state)


async def _load(acc: dict, intake_id: str) -> Optional[dict]:
    await _get_owned(acc, intake_id)
    return await _db(value_checks.find_one({"_id": _set_id(acc, intake_id)}))


async def _out(acc: dict, intake_id: str) -> ValueOut:
    doc = await _load(acc, intake_id) or {}
    key = _set_id(acc, intake_id)
    _, versions = _split(await _db(releases.find_one({"_id": key})))
    board = await _db(builds.find_one({"_id": key}, {"product": 1, "tasks.work": 1}))
    plan = await _db(plans.find_one({"_id": key}, {"product": 1}))
    has_board, steps = await fix_steps(acc, intake_id)
    live = next((r for r in versions if r["status"] == "live"), None)
    first = min((_utc(r["online"]["at"]) for r in versions), default=None)
    decisions = doc.get("decisions", [])
    # The first review is three months after the product went online, the next ones three months after each decision.
    retired = bool(decisions) and decisions[-1]["decision"] == "retire"
    start = _utc(decisions[-1]["at"]) if decisions else first
    review_on = _add_months(start.date(), REVIEW_MONTHS) if start and first and not retired else None
    goals = [_goal_out(g) for g in doc.get("goals", [])]
    problems = [Problem(**{**p, "fix_done": not p["solved"] and steps.get(p["fix_task"]) == "done"}) for p in doc.get("problems", [])]
    return ValueOut(
        intake_id=intake_id, product=(plan or board or {}).get("product") or "Your product",
        live=LiveOut(version=live["version"], since=live["online"]["at"], url=live["online"]["url"]) if live else None, online_since=first,
        goals=goals, reached=sum(g.state == "reached" for g in goals), problems=list(reversed(problems)), open_problems=sum(not p.solved for p in problems),
        decisions=list(reversed(decisions)), review_on=review_on, review_due=bool(review_on and review_on <= datetime.now(timezone.utc).date()),
        spent=sum(w["hours"] * w["rate"] + w["other"] for t in board["tasks"] for w in t["work"]) if board else None, has_board=has_board)


async def _save(acc: dict, intake_id: str, doc: Optional[dict], **changes: Any) -> ValueOut:
    now, key = datetime.now(timezone.utc), _set_id(acc, intake_id)
    fields = {**changes, "version": secrets.token_hex(6), "updated_at": now}
    if doc:
        res = await _db(value_checks.update_one({"_id": key, "version": doc["version"]}, {"$set": fields}))
        if res.matched_count != 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "Someone changed this page at the same moment. Please try again.")
    else:
        await _db(value_checks.insert_one({"_id": key, "account_id": acc["_id"], "intake_id": intake_id, "created_at": now, "goals": [], "problems": [], "decisions": [], **fields}))
    return await _out(acc, intake_id)


def _find(doc: Optional[dict], kind: str, item_id: str, name: str) -> dict:
    item = next((x for x in (doc or {}).get(kind, []) if x["id"] == item_id), None)
    if not item:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"That {name} is not here any more.")
    return item


def _next_id(prefix: str, items: list[dict]) -> str:
    used, n = {x["id"] for x in items}, 1
    while f"{prefix}{n:02d}" in used:
        n += 1
    return f"{prefix}{n:02d}"


def _replace(items: list[dict], new: dict) -> list[dict]:
    return [new if x["id"] == new["id"] else x for x in items]


def _person(acc: dict) -> str:
    return acc.get("name") or acc["_id"]


@router.get("/{intake_id}", response_model=ValueOut, summary="Goals, problems, decisions and the next review")
async def get_value(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, intake_id)


# ---------- Goals ----------
_T, _N = {"type": "string"}, {"anyOf": [{"type": "number"}, {"type": "null"}]}
GOALS_JSON_SCHEMA = _obj({"goals": {"type": "array", "items": _obj({
    "name": _T, "unit": _T, "better": {"type": "string", "enum": ["higher", "lower"]}, "baseline": _N, "target": _N, "by_when": _T, "how": _T})}})
GOALS_SYSTEM = (
    "You read the success measures of a product from its documents at GREEN DigitALL, so people can record real numbers for them after it goes online.\n\n"
    "- Return 2 to 8 goals. Take them from the 'Success measures' section when there is one; otherwise from the problem and objectives.\n"
    "- name: what is measured, in plain words, at most 12 words. One goal measures one thing with one number.\n"
    "- unit: days, hours, per cent, people, USD and so on; short.\n"
    "- better: higher when a bigger number is better, lower when a smaller one is.\n"
    "- baseline and target: the numbers in the documents. When a document gives no number or says 'To be confirmed', return null. Never estimate or invent a number.\n"
    "- by_when: the time in the documents, or empty.\n"
    "- how: one sentence on how an ordinary person can find the number, for example where to count it.\n"
    "Write plain British English with no markdown and no requirement ids."
)


class _Goals(BaseModel):
    goals: list[GoalFields]


@router.post("/{intake_id}/goals/draft", response_model=ValueOut, summary="Claude reads the goals from the documents")
async def draft_goals(intake_id: str, acc: dict = Depends(access)):
    inputs = await _inputs(acc, intake_id)
    # The screens and architecture do not say what success is.
    prompt = documents_prompt({**inputs, "screens": None, "architecture": None}) + "\n\nReturn the goals of this product."
    answer = await claude_client.ask_json(GOALS_SYSTEM, prompt, GOALS_JSON_SCHEMA, who=WHO, model=claude_client.default_model(), effort="low", max_tokens=8000)
    try:
        found = _Goals.model_validate_json(answer).goals
    except ValidationError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO}'s answer could not be read. Please try again.") from exc
    doc = await _load(acc, intake_id)
    goals = list((doc or {}).get("goals", []))
    names = {g["name"].lower() for g in goals}
    for g in found:
        if g.name.lower() not in names and len(goals) < MAX_GOALS:
            names.add(g.name.lower())
            goals.append({**g.model_dump(), "id": _next_id("G", goals), "numbers": []})
    return await _save(acc, intake_id, doc, goals=goals)


class GoalIn(GoalFields):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


def _check_direction(g: GoalFields) -> None:
    if g.baseline is not None and g.target is not None and (g.target <= g.baseline if g.better == "higher" else g.target >= g.baseline):
        raise HTTPException(422, f"The target must be {'higher' if g.better == 'higher' else 'lower'} than the number before, because {g.better} is better.")


@router.post("/{intake_id}/goals", response_model=ValueOut, summary="Add a goal by hand")
async def add_goal(intake_id: str, body: GoalIn, acc: dict = Depends(access)):
    _check_direction(body)
    doc = await _load(acc, intake_id)
    goals = (doc or {}).get("goals", [])
    if len(goals) >= MAX_GOALS:
        raise HTTPException(status.HTTP_409_CONFLICT, f"There are {MAX_GOALS} goals already.")
    return await _save(acc, intake_id, doc, goals=[*goals, {**body.model_dump(), "id": _next_id("G", goals), "numbers": []}])


@router.patch("/{intake_id}/goals/{goal_id}", response_model=ValueOut, summary="Change a goal")
async def change_goal(intake_id: str, goal_id: str, body: GoalIn, acc: dict = Depends(access)):
    _check_direction(body)
    doc = await _load(acc, intake_id)
    goal = _find(doc, "goals", goal_id, "goal")
    return await _save(acc, intake_id, doc, goals=_replace(doc["goals"], {**goal, **body.model_dump()}))


@router.delete("/{intake_id}/goals/{goal_id}", response_model=ValueOut, summary="Remove a goal")
async def remove_goal(intake_id: str, goal_id: str, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    _find(doc, "goals", goal_id, "goal")
    return await _save(acc, intake_id, doc, goals=[g for g in doc["goals"] if g["id"] != goal_id])


class NumberIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    value: Number
    on: date = Field(description="The day it was measured")
    person: str = Field(min_length=1, max_length=80)
    note: str = Field(default="", max_length=500)


@router.post("/{intake_id}/goals/{goal_id}/numbers", response_model=ValueOut, summary="Record a measured number")
async def add_number(intake_id: str, goal_id: str, body: NumberIn, acc: dict = Depends(access)):
    # A day of room, because the person may be in a time zone ahead of the server.
    if (body.on - datetime.now(timezone.utc).date()).days > 1:
        raise HTTPException(422, "The day cannot be in the future.")
    doc = await _load(acc, intake_id)
    goal = _find(doc, "goals", goal_id, "goal")
    if len(goal["numbers"]) >= MAX_NUMBERS:
        raise HTTPException(status.HTTP_409_CONFLICT, "This goal has too many numbers.")
    entry = {"id": secrets.token_hex(5), **body.model_dump(mode="json"), "at": datetime.now(timezone.utc), "by": _person(acc)}
    return await _save(acc, intake_id, doc, goals=_replace(doc["goals"], {**goal, "numbers": [*goal["numbers"], entry]}))


@router.delete("/{intake_id}/goals/{goal_id}/numbers/{number_id}", response_model=ValueOut, summary="Remove a wrong number")
async def remove_number(intake_id: str, goal_id: str, number_id: str, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    goal = _find(doc, "goals", goal_id, "goal")
    left = [n for n in goal["numbers"] if n["id"] != number_id]
    if len(left) == len(goal["numbers"]):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That number is already removed.")
    return await _save(acc, intake_id, doc, goals=_replace(doc["goals"], {**goal, "numbers": left}))


# ---------- Problems ----------
class ProblemIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=160)
    detail: str = Field(default="", max_length=2000)
    effect: Literal["stops", "hinders", "small"] = "hinders"
    person: str = Field(min_length=1, max_length=80)
    make_task: bool = True


@router.post("/{intake_id}/problems", response_model=ValueOut, summary="Report a problem")
async def add_problem(intake_id: str, body: ProblemIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    problems = (doc or {}).get("problems", [])
    if len(problems) >= MAX_PROBLEMS:
        raise HTTPException(status.HTTP_409_CONFLICT, "There are too many problems in this list.")
    problem = {**body.model_dump(exclude={"make_task"}), "id": _next_id("PB", problems), "at": datetime.now(timezone.utc), "by": _person(acc), "fix_task": "", "solved": "", "solved_at": None, "solved_by": ""}
    out = await _save(acc, intake_id, doc, problems=[*problems, problem])
    if not body.make_task:
        return out
    try:
        fix = await add_fix(acc, intake_id, problem["id"], f"Fix: {body.title}", body.detail or body.title, [], f"Problem {problem['id']} reported by {body.person}")
        if not fix:
            return out  # no build board: the problem itself is saved
        doc = await _load(acc, intake_id)
        return await _save(acc, intake_id, doc, problems=_replace(doc["problems"], {**_find(doc, "problems", problem["id"], "problem"), "fix_task": fix}))
    except HTTPException:
        logger.warning("gact.value.fix_not_made: intake=%s problem=%s", intake_id, problem["id"])
        return await _out(acc, intake_id)


class SolveIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    how: str = Field(min_length=1, max_length=1000)


@router.post("/{intake_id}/problems/{problem_id}/solve", response_model=ValueOut, summary="Say how a problem was solved")
async def solve(intake_id: str, problem_id: str, body: SolveIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    problem = _find(doc, "problems", problem_id, "problem")
    if problem["solved"]:
        raise HTTPException(status.HTTP_409_CONFLICT, "This problem is already solved.")
    return await _save(acc, intake_id, doc, problems=_replace(doc["problems"], {**problem, "solved": body.how, "solved_at": datetime.now(timezone.utc), "solved_by": _person(acc)}))


# ---------- Review ----------
class DecisionIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    decision: Literal["continue", "scale", "fix", "retire"]
    reason: str = Field(min_length=1, max_length=2000)


@router.post("/{intake_id}/decision", response_model=ValueOut, summary="The CEO's review")
async def decide(intake_id: str, body: DecisionIn, acc: dict = Depends(access)):
    if acc.get("role") != "CEO":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the CEO decides whether the product goes on.")
    out = await _out(acc, intake_id)
    if not out.online_since:
        raise HTTPException(status.HTTP_409_CONFLICT, "The product has not been online yet, so there is nothing to review.")
    doc = await _load(acc, intake_id)
    entry = {**body.model_dump(), "by": _person(acc), "by_id": acc.get("actor_id", acc["_id"]), "at": datetime.now(timezone.utc), "reached": out.reached, "goals": len(out.goals)}
    logger.info("gact.value.decided: intake=%s decision=%s actor=%s", intake_id, body.decision, entry["by_id"])
    return await _save(acc, intake_id, doc, decisions=[*(doc or {}).get("decisions", []), entry])
