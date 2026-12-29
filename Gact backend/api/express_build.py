"""Express (short track) build board API: the approved tasks, who does them, how far they are, and what they cost.

Routes, all under /api/gact/build. People open their own projects; the CEO opens all of them.
  GET    /{intake_id}                       the board (404 when nothing is planned yet); `open` tells whether there is a Go
  POST   /{intake_id}/sync                  put the approved tasks on the board, or update it after a new Go
  PATCH  /{intake_id}/tasks/{id}            say who does a task
  POST   /{intake_id}/tasks/{id}/move       move a task to its next step, or send it back
  POST   /{intake_id}/tasks/{id}/stuck      mark a task as stuck with the reason, or clear it
  POST   /{intake_id}/tasks/{id}/work       record hours and other costs
  DELETE /{intake_id}/tasks/{id}/work/{w}   remove a wrong entry

Rules kept here, not only on the page: nothing moves without the CEO's Go, a task needs a person before it starts, whoever
built a task cannot approve it, and no new task starts once the spending cap is reached. Costs can always be recorded.
"""
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AfterValidator, BaseModel, ConfigDict, Field

from api.express_plan import _is_go_decision, _latest, plans
from api.express_screens import _set_id, _utc
from api.gact_db import accounts, db
from api.gact_intake import _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access("Build")

# One board per account and intake.
builds = db["builds"]
MAX_HISTORY = 200
MAX_WORK = 500

Step = Literal["todo", "building", "testing", "checking", "done"]
STEP_NAME = {"todo": "To do", "building": "Building", "testing": "Testing", "checking": "Checking", "done": "Done"}
# Where a task can go next. Going back needs a reason.
NEXT: dict[str, tuple[str, ...]] = {
    "todo": ("building",), "building": ("testing", "todo"), "testing": ("checking", "building"),
    "checking": ("done", "building"), "done": ("building",),
}
FORWARD = {("todo", "building"), ("building", "testing"), ("testing", "checking"), ("checking", "done")}

When = Annotated[datetime, AfterValidator(_utc)]
Name = Annotated[str, Field(max_length=80)]


# ---------- Shapes ----------
class Work(BaseModel):
    id: str
    person: str
    hours: float
    # The hourly rate of the approved plan when this was recorded.
    rate: float
    other: float
    note: str
    at: When
    by: str


class Event(BaseModel):
    at: When
    by: str
    text: str


class BoardTask(BaseModel):
    id: str
    title: str
    detail: str
    area: str
    priority: Literal["M", "S", "C"]
    requirements: list[str]
    waits_for: list[str]
    # What the approved plan expects: hours before AI help, and this task's share of the cost baseline.
    planned_hours: float
    planned_cost: float
    step: Step
    person: str
    checker: str
    stuck: str
    # Work was done on it, but a newer plan no longer has it.
    dropped: bool
    # The failed test (TC..) or reported problem (PB..) this task repairs, or the email (EM-..) that asked for it.
    fix_for: str = ""
    work: list[Work]
    history: list[Event]
    hours: float = 0
    cost: float = 0


class Totals(BaseModel):
    tasks: int
    done: int
    stuck: int
    # Share of the planned work that is done, 0 to 1.
    progress: float
    hours: float
    spent: float
    baseline: float
    cap: float
    # What is spent, plus what the plan expects for everything not done yet.
    expected: float
    # Working days since the Go, and the days the plan allows.
    day: int
    days: float


class Gate(BaseModel):
    decision: Literal["Go", "No-go", "Pivot"]
    by: str
    at: When
    option: str
    reason: str


class BoardOut(BaseModel):
    intake_id: str
    product: str
    open: bool
    gate: Optional[Gate]
    # The board is empty, or a newer Go changed the plan: call sync.
    needs_sync: bool
    has_board: bool
    rate: float
    tasks: list[BoardTask]
    totals: Optional[Totals]
    people: list[str]


# ---------- Calculating ----------
def _cost(w: dict) -> float:
    return w["hours"] * w["rate"] + w["other"]


def _working_days(start: datetime, end: datetime) -> int:
    """Working days begun since `start`, counting the first; weekends do not count."""
    first, last = _utc(start).date(), _utc(end).date()
    return sum((first + timedelta(days=i)).weekday() < 5 for i in range((last - first).days + 1))


def _totals(board: dict) -> Totals:
    live = [t for t in board["tasks"] if not t["dropped"]]
    spent_on = {t["id"]: sum(_cost(w) for w in t["work"]) for t in board["tasks"]}
    spent = sum(spent_on.values())
    planned = sum(t["planned_hours"] for t in live)
    left = sum(max(t["planned_cost"] - spent_on[t["id"]], 0) for t in live if t["step"] != "done")
    return Totals(
        tasks=len(live), done=sum(t["step"] == "done" for t in live), stuck=sum(bool(t["stuck"]) for t in live),
        progress=sum(t["planned_hours"] for t in live if t["step"] == "done") / planned if planned else 0,
        hours=sum(w["hours"] for t in board["tasks"] for w in t["work"]), spent=spent, baseline=board["baseline"], cap=board["cap"],
        expected=spent + left, day=_working_days(board["go_at"], datetime.now(timezone.utc)), days=board["days"])


def _from_plan(plan: dict, go: dict, old: Optional[dict]) -> dict[str, Any]:
    """The board for an approved plan, keeping people, steps and costs of tasks that are still in it."""
    scope = go["params"]["scope"]
    approved = [t for t in plan["tasks"] if t["priority"] == "M" or (scope > 0 and t["priority"] == "S") or scope > 1]
    total = sum(t["likely"] for t in approved) or 1
    key = lambda title: " ".join(title.lower().split())  # noqa: E731
    before: dict[str, list[dict]] = {}
    fixes = [t for t in (old or {}).get("tasks", []) if t.get("fix_for")]
    for t in (old or {}).get("tasks", []):
        if t.get("fix_for"):
            continue  # these come from failed tests, not from the plan, so they stay as they are
        before.setdefault(key(t["title"]), []).append(t)
    used = {t["id"] for t in (old or {}).get("tasks", [])}
    ids: dict[str, str] = {}
    pairs = []
    for t in approved:
        same = before.get(key(t["title"])) or []
        prev = same.pop(0) if same else None
        if prev:
            ids[t["id"]] = prev["id"]
        else:
            tid, n = t["id"], len(approved)
            while tid in used:
                n += 1
                tid = f"T{n:02d}"
            used.add(tid)
            ids[t["id"]] = tid
        pairs.append((t, prev))
    tasks = [{
        "step": "todo", "person": "", "checker": "", "stuck": "", "work": [], "history": [], **(prev or {}),
        "id": ids[t["id"]], "title": t["title"], "detail": t["detail"], "area": t["area"], "priority": t["priority"], "requirements": t["requirements"],
        "waits_for": [ids[d] for d in t["depends_on"] if d in ids], "planned_hours": t["likely"], "planned_cost": go["baseline"] * t["likely"] / total, "dropped": False,
    } for t, prev in pairs]
    left = [t for same in before.values() for t in same]
    tasks += [{**t, "dropped": True, "waits_for": []} for t in left if t["work"] or t["step"] != "todo"]
    return {"tasks": tasks + fixes, "go_at": go["at"], "baseline": go["baseline"], "cap": go["cap"], "days": go["days"], "rate": go["params"]["hourlyRate"], "product": plan["product"]}


# ---------- Reading ----------
async def _load(acc: dict, intake_id: str) -> tuple[dict, Optional[dict], Optional[dict]]:
    """The plan, its latest decision and the board."""
    await _get_owned(acc, intake_id)
    key = _set_id(acc, intake_id)
    plan = await _db(plans.find_one({"_id": key}))
    if not plan:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nothing is planned for this project yet.")
    return plan, _latest(plan), await _db(builds.find_one({"_id": key}))


def _changed(decision: Optional[dict], board: Optional[dict]) -> bool:
    return _is_go_decision(decision) and (not board or _utc(board["go_at"]) != _utc(decision["at"]))


async def _out(acc: dict, intake_id: str) -> BoardOut:
    plan, decision, board = await _load(acc, intake_id)
    people = []
    if acc["account_type"] == "staff":
        staff = await _db(accounts.find({"account_type": "staff", "is_active": True}, {"name": 1}).to_list(length=200))
        people = [a["name"] for a in staff]
    tasks = (board or {}).get("tasks", [])
    people += [n for t in tasks for n in (t["person"], t["checker"], *(w["person"] for w in t["work"])) if n]
    return BoardOut(
        intake_id=intake_id, product=plan["product"], open=_is_go_decision(decision), gate=decision, needs_sync=_changed(decision, board), has_board=bool(board),
        rate=(board or {}).get("rate", 0),
        tasks=[{**t, "hours": sum(w["hours"] for w in t["work"]), "cost": sum(_cost(w) for w in t["work"])} for t in tasks],
        totals=_totals(board) if board else None, people=sorted(dict.fromkeys(people), key=str.lower))


@router.get("/{intake_id}", response_model=BoardOut, summary="The build board")
async def get_board(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, intake_id)


@router.post("/{intake_id}/sync", response_model=BoardOut, summary="Put the approved tasks on the board")
async def sync(intake_id: str, acc: dict = Depends(access)):
    plan, decision, board = await _load(acc, intake_id)
    _need_go(decision)
    if _changed(decision, board):
        now = datetime.now(timezone.utc)
        fields = {**_from_plan(plan, decision, board), "account_id": acc["_id"], "intake_id": intake_id, "updated_at": now}
        # Only if nobody changed the board since it was read, so no recorded work can be lost.
        stamp = {"_id": _set_id(acc, intake_id), **({"version": board["version"]} if board else {"version": {"$exists": False}})}
        try:
            res = await _db(builds.update_one(stamp, {"$set": {**fields, "version": secrets.token_hex(6)}, "$setOnInsert": {"created_at": now}}, upsert=not board))
        except HTTPException:
            if not board and await _db(builds.find_one({"_id": stamp["_id"]})):
                return await _out(acc, intake_id)  # opened at the same moment in another window
            raise
        if board and res.matched_count != 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "The board changed at the same moment. Please try again.")
        logger.info("gact.build.synced: intake=%s account=%s tasks=%s", intake_id, acc.get("actor_id", acc["_id"]), len(fields["tasks"]))
    return await _out(acc, intake_id)


# ---------- Changing one task ----------
def _need_go(decision: Optional[dict]) -> None:
    if not _is_go_decision(decision):
        raise HTTPException(status.HTTP_409_CONFLICT, "Building is locked: the CEO has not given a Go on this plan.")


async def _task(acc: dict, intake_id: str, task_id: str, need_go: bool = True) -> tuple[dict, dict]:
    _, decision, board = await _load(acc, intake_id)
    if need_go:
        _need_go(decision)
    if not board:
        raise HTTPException(status.HTTP_409_CONFLICT, "The board has no tasks yet. Reload the page.")
    if need_go and _changed(decision, board):
        raise HTTPException(status.HTTP_409_CONFLICT, "The CEO approved a newer plan. Update the board first.")
    task = next((t for t in board["tasks"] if t["id"] == task_id), None)
    if not task:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That task is not on the board.")
    return board, task


async def _save(acc: dict, board: dict, task: dict, text: str, **changes: Any) -> None:
    now = datetime.now(timezone.utc)
    event = {"at": now, "by": acc.get("name") or acc["_id"], "text": text}
    new = {**task, **changes, "history": [*task["history"], event][-MAX_HISTORY:]}
    # The version makes two people changing the board at once safe: the second one is asked to try again.
    res = await _db(builds.update_one({"_id": board["_id"], "version": board["version"]}, {"$set": {
        "tasks": [new if t["id"] == task["id"] else t for t in board["tasks"]], "version": secrets.token_hex(6), "updated_at": now}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "Someone changed the board at the same moment. Please try again.")


class _In(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class PersonIn(_In):
    person: Name


@router.patch("/{intake_id}/tasks/{task_id}", response_model=BoardOut, summary="Say who does a task")
async def assign(intake_id: str, task_id: str, body: PersonIn, acc: dict = Depends(access)):
    board, task = await _task(acc, intake_id, task_id)
    if not body.person and task["step"] != "todo":
        raise HTTPException(status.HTTP_409_CONFLICT, "A started task needs a person.")
    if task["step"] == "done":
        raise HTTPException(status.HTTP_409_CONFLICT, "This task is done. Send it back first to change who does it.")
    if body.person != task["person"]:
        await _save(acc, board, task, f"Given to {body.person}" if body.person else "Nobody is doing it now", person=body.person)
    return await _out(acc, intake_id)


class MoveIn(_In):
    # The step the person saw, so a change made meanwhile is not overwritten.
    at: Step
    to: Step
    checker: Name = ""
    reason: str = Field(default="", max_length=1000)


@router.post("/{intake_id}/tasks/{task_id}/move", response_model=BoardOut, summary="Move a task to its next step, or send it back")
async def move(intake_id: str, task_id: str, body: MoveIn, acc: dict = Depends(access)):
    board, task = await _task(acc, intake_id, task_id)
    conflict = lambda message: HTTPException(status.HTTP_409_CONFLICT, message)  # noqa: E731
    if task["step"] != body.at:
        raise conflict(f"This task moved to {STEP_NAME[task['step']]} meanwhile. Reload the page.")
    if body.to not in NEXT[task["step"]]:
        raise conflict(f"A task cannot go from {STEP_NAME[task['step']]} to {STEP_NAME[body.to]}.")
    if task["stuck"]:
        raise conflict("This task is stuck. Solve that first.")
    changes: dict[str, Any] = {"step": body.to}
    text = f"{STEP_NAME[task['step']]} to {STEP_NAME[body.to]}"
    if (task["step"], body.to) in FORWARD:
        if body.to == "building":
            if not task["person"]:
                raise conflict("Say who does this task before starting it.")
            totals = _totals(board)
            if totals.spent >= totals.cap:
                raise conflict("The spending cap is reached, so no new task can start. The CEO can record a Pivot and approve a new plan.")
        if body.to == "done":
            if not body.checker:
                raise conflict("Say who checked it.")
            if body.checker.lower() == task["person"].lower():
                raise conflict(f"{task['person']} built this, so someone else must check it.")
            changes["checker"] = body.checker
            text = f"Checked and approved by {body.checker}"
    else:
        if not body.reason:
            raise conflict("Give a reason for sending it back.")
        changes["checker"] = ""
        text = f"Sent back to {STEP_NAME[body.to]}: {body.reason}"
    await _save(acc, board, task, text, **changes)
    return await _out(acc, intake_id)


class StuckIn(_In):
    reason: str = Field(max_length=1000, description="Why it is stuck; empty when it is solved")


@router.post("/{intake_id}/tasks/{task_id}/stuck", response_model=BoardOut, summary="Mark a task as stuck, or clear it")
async def set_stuck(intake_id: str, task_id: str, body: StuckIn, acc: dict = Depends(access)):
    board, task = await _task(acc, intake_id, task_id)
    if task["step"] == "done":
        raise HTTPException(status.HTTP_409_CONFLICT, "This task is done.")
    if body.reason != task["stuck"]:
        await _save(acc, board, task, f"Stuck: {body.reason}" if body.reason else "No longer stuck", stuck=body.reason)
    return await _out(acc, intake_id)


class WorkIn(_In):
    person: Annotated[str, Field(min_length=1, max_length=80)]
    hours: float = Field(default=0, ge=0, le=1000)
    other: float = Field(default=0, ge=0, le=1_000_000, description="Other costs in USD, such as AI usage")
    note: str = Field(default="", max_length=500)


@router.post("/{intake_id}/tasks/{task_id}/work", response_model=BoardOut, summary="Record hours and other costs")
async def add_work(intake_id: str, task_id: str, body: WorkIn, acc: dict = Depends(access)):
    if not body.hours and not body.other:
        raise HTTPException(422, "Enter hours or a cost.")
    # Money that was spent is recorded even while building is locked.
    board, task = await _task(acc, intake_id, task_id, need_go=False)
    if len(task["work"]) >= MAX_WORK:
        raise HTTPException(status.HTTP_409_CONFLICT, "This task has too many entries.")
    entry = {"id": secrets.token_hex(5), **body.model_dump(), "rate": board["rate"], "at": datetime.now(timezone.utc), "by": acc.get("name") or acc["_id"]}
    text = f"{body.person}: {' and '.join(x for x in (f'{body.hours:g} hours' if body.hours else '', f'USD {body.other:g}' if body.other else '') if x)} recorded"
    await _save(acc, board, task, text, work=[*task["work"], entry])
    return await _out(acc, intake_id)


@router.delete("/{intake_id}/tasks/{task_id}/work/{work_id}", response_model=BoardOut, summary="Remove a wrong entry")
async def remove_work(intake_id: str, task_id: str, work_id: str, acc: dict = Depends(access)):
    board, task = await _task(acc, intake_id, task_id, need_go=False)
    entry = next((w for w in task["work"] if w["id"] == work_id), None)
    if not entry:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That entry is already removed.")
    await _save(acc, board, task, f"Entry of {entry['person']} removed: {entry['hours']:g} hours, USD {entry['other']:g}", work=[w for w in task["work"] if w["id"] != work_id])
    return await _out(acc, intake_id)


# ---------- Fix tasks from the test centre and from live use ----------
async def add_fix(acc: dict, intake_id: str, source_id: str, title: str, detail: str, requirements: list[str], note: str, area: str = "Fix") -> str:
    """Puts a task on the board for a failed test, a reported problem or a job from an email and returns its id, or "" when the project has no board yet.

    Each source has one fix task: when a test fails again, that task goes back to To do. This works while building is locked too,
    because it only records what must be repaired; the task cannot start without a Go.
    """
    key = _set_id(acc, intake_id)
    for _ in range(4):
        board = await _db(builds.find_one({"_id": key}))
        if not board:
            return ""
        now = datetime.now(timezone.utc)
        old = next((t for t in board["tasks"] if t.get("fix_for") == source_id), None)
        event = {"at": now, "by": acc.get("name") or acc["_id"], "text": f"{note} (again)" if old else note}
        if old:
            fix = {**old, "detail": detail, "checker": "", "step": "todo" if old["step"] == "done" else old["step"], "history": [*old["history"], event][-MAX_HISTORY:]}
            tasks = [fix if t["id"] == old["id"] else t for t in board["tasks"]]
        else:
            used = {t["id"] for t in board["tasks"]}
            n = 1
            while f"F{n:02d}" in used:
                n += 1
            fix = {"id": f"F{n:02d}", "title": title[:160], "detail": detail, "area": area, "priority": "M", "requirements": requirements, "waits_for": [], "planned_hours": 0,
                   "planned_cost": 0, "step": "todo", "person": "", "checker": "", "stuck": "", "dropped": False, "fix_for": source_id, "work": [], "history": [event]}
            tasks = [*board["tasks"], fix]
        res = await _db(builds.update_one({"_id": key, "version": board["version"]}, {"$set": {"tasks": tasks, "version": secrets.token_hex(6), "updated_at": now}}))
        if res.matched_count == 1:
            return fix["id"]
    raise HTTPException(status.HTTP_409_CONFLICT, "The build board is changing right now. Please try again.")


async def fix_steps(acc: dict, intake_id: str) -> tuple[bool, dict[str, str]]:
    """Whether there is a board, and the step of each task on it."""
    board = await _db(builds.find_one({"_id": _set_id(acc, intake_id)}, {"tasks.id": 1, "tasks.step": 1}))
    return bool(board), {t["id"]: t["step"] for t in (board or {}).get("tasks", [])}
