"""Express (short track) release API: the last checks, the CEO's approval, and the history of versions.

Routes, all under /api/gact/release. People open their own projects; the CEO opens all of them.
  GET  /{intake_id}          the checks as they are now, the version being prepared and the earlier versions
  PUT  /{intake_id}/draft    save the version number, what is new and how to go back
  POST /{intake_id}/notes    Claude drafts what is new; nothing is stored
  POST /{intake_id}/request  send the version to the CEO, when every required check is green
  DELETE /{intake_id}/request  take it back before the CEO answers
  POST /{intake_id}/approve  the CEO approves, when every required check is green
  POST /{intake_id}/refuse   the CEO asks for changes, with the reason
  POST /{intake_id}/reopen   change an approved version again; it then needs a new approval
  POST /{intake_id}/live     a person put the approved version online
  POST /{intake_id}/back     a person took the live version back, with the reason

The checks are read from the plan, the build board and the test centre each time, and nobody can tick them by hand. They must
still be green when the version goes live. A version whose text changes while it waits is no longer the one that was sent, so
it has to be sent again. The CEO's list of what is waiting is in approvals.py. Putting software online is done by people; this only records it.
"""
import logging
import secrets
from datetime import datetime, timezone
from typing import Annotated, Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, ValidationError

from api import claude_client
from api.express_build import _totals, builds
from api.express_plan import _inputs, _is_go_decision, _latest, documents_prompt, plans
from api.express_screens import _obj, _set_id, _utc
from api.express_tests import _out as _test_out
from api.express_tests import test_lists
from api.gact_db import db
from api.gact_intake import _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access("Verify and test")

WHO = "The release writer"
MAX_RELEASES = 200

# One document per account and intake, with every version of the product.
releases = db["releases"]

When = Annotated[datetime, AfterValidator(_utc)]
Status = Literal["draft", "approved", "live", "replaced", "taken_back"]


# ---------- Shapes ----------
class Check(BaseModel):
    id: str
    name: str
    ok: bool
    # Must: the CEO cannot approve while it is not ok.
    must: bool
    detail: str
    # The page where it can be solved.
    path: str


class Approval(BaseModel):
    by: str
    at: When
    checks: list[Check]
    # Who asked for it, when the version was sent for approval.
    sent_by: str = ""


class Request(BaseModel):
    by: str
    at: When
    note: str


class Refused(BaseModel):
    by: str
    at: When
    reason: str


class Online(BaseModel):
    person: str
    url: str
    at: When
    by: str


class Back(BaseModel):
    person: str
    reason: str
    at: When
    by: str


class Release(BaseModel):
    version: str
    status: Status
    notes: str
    rollback: str
    # Waiting for the CEO's answer.
    request: Optional[Request] = None
    # The CEO's last request for changes.
    refused: Optional[Refused] = None
    approval: Optional[Approval] = None
    online: Optional[Online] = None
    back: Optional[Back] = None


class ReleaseOut(BaseModel):
    intake_id: str
    product: str
    checks: list[Check]
    can_approve: bool
    # The version being prepared or waiting to go online.
    current: Optional[Release]
    next_version: str
    # Changes with every save, so an answer is never about something else than the page showed.
    revision: str
    # Every version that was online, newest first.
    history: list[Release]


# ---------- Reading ----------
def _number(version: str) -> tuple[int, ...]:
    parts = tuple(int(p) for p in version.split("."))
    return parts + (0,) * (3 - len(parts))


def _next_version(done: list[dict]) -> str:
    if not done:
        return "1.0"
    major, minor, _ = max(_number(r["version"]) for r in done)
    return f"{major}.{minor + 1}"


def _split(doc: Optional[dict]) -> tuple[Optional[dict], list[dict]]:
    """The version in preparation, and the ones that were online."""
    every = (doc or {}).get("releases", [])
    return next((r for r in every if r["status"] in ("draft", "approved")), None), [r for r in every if r["status"] not in ("draft", "approved")]


async def _checks(acc: dict, intake_id: str, current: Optional[dict], done: list[dict]) -> tuple[list[Check], str]:
    """The checks as they are at this moment, and the product's name."""
    key = _set_id(acc, intake_id)
    plan = await _db(plans.find_one({"_id": key}))
    board = await _db(builds.find_one({"_id": key}))
    listed = await _db(test_lists.find_one({"_id": key}))
    out: list[Check] = []

    def add(cid: str, name: str, ok: bool, detail: str, path: str, must: bool = True) -> None:
        out.append(Check(id=cid, name=name, ok=ok, must=must, detail=detail, path=path))

    go = _latest(plan)
    add("go", "The CEO gave a Go on the plan", _is_go_decision(go),
        f"{go['by']} gave a Go on {go['option']}." if _is_go_decision(go) else f"The CEO recorded {go['decision']}." if go else "The CEO has not decided yet.", "/invest")

    # Fix tasks belong to the tests: the test centre decides whether a failure stops the release.
    planned = [t for t in (board or {}).get("tasks", []) if not t["dropped"] and not t.get("fix_for")]
    open_tasks = [t for t in planned if t["step"] != "done"]
    names = ", ".join(t["title"] for t in open_tasks[:3]) + (f" and {len(open_tasks) - 3} more" if len(open_tasks) > 3 else "")
    add("tasks", "All tasks are built and checked", bool(planned) and not open_tasks,
        "There is no build board yet." if not planned else f"{len(planned) - len(open_tasks)} of {len(planned)} tasks are done." + (f" Open: {names}." if open_tasks else ""), "/build")

    tests = await _test_out(acc, listed) if listed else None
    if tests:
        must = [t for t in tests.tests if t.priority == "M"]
        passed = sum(t.state == "pass" for t in must)
        detail = f"{passed} of {len(must)} tests that must pass have passed."
        if tests.ready and passed < len(must):
            detail += f" {tests.waiver.by} accepted the open ones: {tests.waiver.reason}"
        add("tests", "All tests that must pass have passed", tests.ready, detail, "/test")
        add("current-tests", "The tests match the latest documents", not tests.outdated,
            "The BRD or PRD changed after the tests were written. Write the checklist again." if tests.outdated else "The tests were written from the documents as they are now.", "/test")
    else:
        add("tests", "All tests that must pass have passed", False, "There is no test checklist yet.", "/test")

    add("notes", "What is new is written", bool(current and current["notes"]), "Users can read what changed." if current and current["notes"] else "Write it below, or let the AI draft it.", "")
    add("rollback", "The way back is written", bool(current and current["rollback"]),
        "People know what to do if something breaks." if current and current["rollback"] else "Write below how to return to the old version.", "")

    if board:
        t = _totals(board)
        add("money", "The spending is within the limit", t.spent <= t.cap, f"USD {t.spent:,.0f} spent of USD {t.cap:,.0f}.", "/build", must=False)
    last = max((r["online"]["at"] for r in done if r.get("online")), default=None)
    if tests and last:
        old = sum(1 for t in tests.tests if t.state == "pass" and t.runs[-1].at < _utc(last))
        add("fresh", "The tests were done again for this version", not old,
            f"{old} tests were last done before the previous version went online." if old else "Every result is newer than the previous version.", "/test", must=False)
    product = (plan or board or listed or {}).get("product") or "Your product"
    return out, product


async def _load(acc: dict, intake_id: str) -> Optional[dict]:
    await _get_owned(acc, intake_id)
    return await _db(releases.find_one({"_id": _set_id(acc, intake_id)}))


async def _out(acc: dict, intake_id: str) -> ReleaseOut:
    doc = await _load(acc, intake_id)
    current, done = _split(doc)
    checks, product = await _checks(acc, intake_id, current, done)
    return ReleaseOut(
        intake_id=intake_id, product=product, checks=checks, can_approve=bool(current) and current["status"] == "draft" and all(c.ok for c in checks if c.must),
        current=current, next_version=_next_version(done), revision=(doc or {}).get("version", ""), history=sorted(done, key=lambda r: _utc(r["online"]["at"]), reverse=True))


async def _save(acc: dict, intake_id: str, doc: Optional[dict], items: list[dict]) -> None:
    now, key = datetime.now(timezone.utc), _set_id(acc, intake_id)
    fields = {"releases": items[-MAX_RELEASES:], "version": secrets.token_hex(6), "updated_at": now}
    if doc:
        res = await _db(releases.update_one({"_id": key, "version": doc["version"]}, {"$set": fields}))
        if res.matched_count != 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "Someone changed the release at the same moment. Please try again.")
    else:
        await _db(releases.insert_one({"_id": key, "account_id": acc["_id"], "intake_id": intake_id, "created_at": now, **fields}))


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


def _name(acc: dict) -> str:
    return acc.get("name") or acc["_id"]


@router.get("/{intake_id}", response_model=ReleaseOut, summary="The checks, the version in preparation and the history")
async def get_release(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, intake_id)


# ---------- Preparing ----------
class DraftIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    version: str = Field(pattern=r"^\d{1,3}(\.\d{1,3}){1,2}$", description="For example 1.0 or 1.2.1")
    notes: str = Field(default="", max_length=8000)
    rollback: str = Field(default="", max_length=4000)


@router.put("/{intake_id}/draft", response_model=ReleaseOut, summary="Save the version in preparation")
async def save_draft(intake_id: str, body: DraftIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    current, done = _split(doc)
    if current and current["status"] == "approved":
        raise _conflict("This version is approved. Open it again to change it.")
    if done and _number(body.version) <= max(_number(r["version"]) for r in done):
        raise _conflict(f"Use a higher number than {max((r['version'] for r in done), key=_number)}, the last version.")
    await _save(acc, intake_id, doc, [*done, {"status": "draft", "approval": None, "online": None, "back": None,
                                                 "refused": (current or {}).get("refused"), **body.model_dump()}])
    return await _out(acc, intake_id)


class NotesOut(BaseModel):
    notes: str


class _Written(BaseModel):
    summary: str
    new: list[str]
    good_to_know: list[str]


NOTES_JSON_SCHEMA = _obj({"summary": {"type": "string"}, "new": {"type": "array", "items": {"type": "string"}}, "good_to_know": {"type": "array", "items": {"type": "string"}}})
NOTES_SYSTEM = (
    "You write the 'What is new' note that GREEN DigitALL sends to the people who will use a product, when a version goes online. They are ordinary "
    "staff, not programmers.\n\n"
    "- summary: 1 or 2 sentences: what the product or this version is for and who it helps.\n"
    "- new: 3 to 8 things people can do now, each one short sentence that starts with 'You can'. Only things built by the finished tasks. For a first "
    "version, describe the product; for a later one, only what the earlier notes do not mention.\n"
    "- good_to_know: 0 to 4 things people should know, such as a limit or something that is not included yet, when the documents or tests show it.\n"
    "Leave out technical work such as servers, databases and tests. Never say that something was tested, checked or approved: you cannot know that. Never promise dates or name people. Write plain British English in short sentences, "
    "with no markdown and no requirement ids."
)


@router.post("/{intake_id}/notes", response_model=NotesOut, summary="Claude drafts what is new; nothing is stored")
async def draft_notes(intake_id: str, acc: dict = Depends(access)):
    inputs = await _inputs(acc, intake_id)
    key = _set_id(acc, intake_id)
    board = await _db(builds.find_one({"_id": key}))
    _, done = _split(await _load(acc, intake_id))
    built = [f"- {t['title']}: {t['detail']}" for t in (board or {}).get("tasks", []) if t["step"] == "done" and not t.get("fix_for")]
    if not built:
        raise _conflict("Nothing is marked as done on the Build monitor yet, so there is nothing new to describe.")
    prompt = documents_prompt(inputs) + "\n\n<finished_tasks>\n" + "\n".join(built) + "\n</finished_tasks>"
    earlier = [f"Version {r['version']}:\n{r['notes']}" for r in done if r["status"] != "taken_back"][-5:]
    if earlier:
        prompt += "\n\n<earlier_notes>\n" + "\n\n".join(earlier) + "\n</earlier_notes>"
    answer = await claude_client.ask_json(NOTES_SYSTEM, prompt + "\n\nWrite the note for this version.", NOTES_JSON_SCHEMA, who=WHO, model=claude_client.default_model(), effort="low", max_tokens=8000)
    try:
        w = _Written.model_validate_json(answer)
    except ValidationError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO}'s answer could not be read. Please try again.") from exc
    clean = lambda items: "\n".join("- " + i.strip().lstrip("-•* ") for i in items if i.strip())  # noqa: E731
    parts = [w.summary.strip(), clean(w.new)] + ([f"Good to know:\n{clean(w.good_to_know)}"] if clean(w.good_to_know) else [])
    return NotesOut(notes="\n\n".join(p for p in parts if p)[:8000])


# ---------- Approving and going online ----------
class VersionIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    version: str = Field(max_length=20, description="The version on the page, so another one is never approved by accident")


class AnswerIn(VersionIn):
    revision: Optional[str] = Field(default=None, max_length=40, description="The revision on the page; when given, it must still be the stored one")


async def _current(acc: dict, intake_id: str, version: str, state: str, otherwise: str, revision: Optional[str] = None) -> tuple[dict, dict, list[dict]]:
    doc = await _load(acc, intake_id)
    current, done = _split(doc)
    if not current or current["version"] != version or current["status"] != state or (revision is not None and doc["version"] != revision):
        raise _conflict(otherwise)
    return doc, current, done


async def _need_green(acc: dict, intake_id: str, current: dict, done: list[dict], when: str) -> list[Check]:
    checks, _ = await _checks(acc, intake_id, current, done)
    failing = [c for c in checks if c.must and not c.ok]
    if failing:
        raise _conflict(f"{when} This check is not green: {failing[0].name}. {failing[0].detail}")
    return checks


CHANGED = "This version changed since you opened it. Reload the page."


class RequestIn(AnswerIn):
    note: str = Field(default="", max_length=2000)


@router.post("/{intake_id}/request", response_model=ReleaseOut, summary="Send the version to the CEO for approval")
async def send_request(intake_id: str, body: RequestIn, acc: dict = Depends(access)):
    doc, current, done = await _current(acc, intake_id, body.version, "draft", CHANGED, body.revision)
    await _need_green(acc, intake_id, current, done, "Not ready yet.")
    request = {"by": _name(acc), "by_id": acc.get("actor_id", acc["_id"]), "at": datetime.now(timezone.utc), "note": body.note}
    await _save(acc, intake_id, doc, [*done, {**current, "request": request}])
    logger.info("gact.release.sent: intake=%s version=%s actor=%s", intake_id, body.version, request["by_id"])
    return await _out(acc, intake_id)


@router.delete("/{intake_id}/request", response_model=ReleaseOut, summary="Take the version back before the CEO answers")
async def unsend(intake_id: str, version: str, acc: dict = Depends(access)):
    doc, current, done = await _current(acc, intake_id, version, "draft", "This version is not waiting for the CEO any more. Reload the page.")
    await _save(acc, intake_id, doc, [*done, {**current, "request": None}])
    return await _out(acc, intake_id)


class RefuseIn(AnswerIn):
    reason: str = Field(min_length=1, max_length=2000)


@router.post("/{intake_id}/refuse", response_model=ReleaseOut, summary="The CEO asks for changes")
async def refuse(intake_id: str, body: RefuseIn, acc: dict = Depends(access)):
    if acc.get("role") != "CEO":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the CEO answers a release.")
    doc, current, done = await _current(acc, intake_id, body.version, "draft", CHANGED, body.revision)
    refused = {"by": _name(acc), "by_id": acc.get("actor_id", acc["_id"]), "at": datetime.now(timezone.utc), "reason": body.reason}
    await _save(acc, intake_id, doc, [*done, {**current, "request": None, "refused": refused}])
    logger.info("gact.release.refused: intake=%s version=%s actor=%s", intake_id, body.version, refused["by_id"])
    return await _out(acc, intake_id)


@router.post("/{intake_id}/approve", response_model=ReleaseOut, summary="The CEO approves the version")
async def approve(intake_id: str, body: AnswerIn, acc: dict = Depends(access)):
    if acc.get("role") != "CEO":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the CEO approves a release.")
    doc, current, done = await _current(acc, intake_id, body.version, "draft", CHANGED, body.revision)
    checks = await _need_green(acc, intake_id, current, done, "Not ready yet.")
    approval = {"by": _name(acc), "by_id": acc.get("actor_id", acc["_id"]), "at": datetime.now(timezone.utc), "checks": [c.model_dump() for c in checks],
                "sent_by": (current.get("request") or {}).get("by", "")}
    await _save(acc, intake_id, doc, [*done, {**current, "status": "approved", "approval": approval, "request": None, "refused": None}])
    logger.info("gact.release.approved: intake=%s version=%s actor=%s", intake_id, body.version, approval["by_id"])
    return await _out(acc, intake_id)


@router.post("/{intake_id}/reopen", response_model=ReleaseOut, summary="Change an approved version again")
async def reopen(intake_id: str, body: VersionIn, acc: dict = Depends(access)):
    doc, current, done = await _current(acc, intake_id, body.version, "approved", "This version is not waiting to go online any more. Reload the page.")
    await _save(acc, intake_id, doc, [*done, {**current, "status": "draft", "approval": None}])
    return await _out(acc, intake_id)


class OnlineIn(VersionIn):
    person: str = Field(min_length=1, max_length=80)
    url: str = Field(default="", max_length=300, pattern=r"^(https?://\S+)?$")


@router.post("/{intake_id}/live", response_model=ReleaseOut, summary="A person put the approved version online")
async def go_live(intake_id: str, body: OnlineIn, acc: dict = Depends(access)):
    doc, current, done = await _current(acc, intake_id, body.version, "approved", "Only a version the CEO approved can go online. Reload the page.")
    # Something may have failed after the approval.
    await _need_green(acc, intake_id, current, done, "Something changed after the approval.")
    online = {"person": body.person, "url": body.url, "at": datetime.now(timezone.utc), "by": _name(acc)}
    earlier = [{**r, "status": "replaced"} if r["status"] == "live" else r for r in done]
    await _save(acc, intake_id, doc, [*earlier, {**current, "status": "live", "online": online}])
    logger.info("gact.release.live: intake=%s version=%s actor=%s", intake_id, body.version, acc.get("actor_id", acc["_id"]))
    return await _out(acc, intake_id)


class BackIn(VersionIn):
    person: str = Field(min_length=1, max_length=80)
    reason: str = Field(min_length=1, max_length=2000)


@router.post("/{intake_id}/back", response_model=ReleaseOut, summary="A person took the live version back")
async def take_back(intake_id: str, body: BackIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    items = [dict(r) for r in (doc or {}).get("releases", [])]
    live = next((r for r in items if r["status"] == "live" and r["version"] == body.version), None)
    if not live:
        raise _conflict("This version is not online any more. Reload the page.")
    live.update(status="taken_back", back={"person": body.person, "reason": body.reason, "at": datetime.now(timezone.utc), "by": _name(acc)})
    # Going back means the version before it is in use again.
    before = [r for r in items if r["status"] == "replaced"]
    if before:
        max(before, key=lambda r: _number(r["version"]))["status"] = "live"
    await _save(acc, intake_id, doc, items)
    logger.info("gact.release.taken_back: intake=%s version=%s actor=%s", intake_id, body.version, acc.get("actor_id", acc["_id"]))
    return await _out(acc, intake_id)
