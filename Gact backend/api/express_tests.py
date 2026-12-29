"""Express (short track) test centre API: a checklist written by Claude from the project's documents and done by people.

Routes, all under /api/gact/tests. People open their own projects; the CEO opens all of them.
  POST   /{intake_id}/write              Claude writes the checklist, sent as server-sent events, then stored
  GET    /{intake_id}                    the checklist and whether the product is ready (404 when nothing is written yet)
  POST   /{intake_id}/items              add a test by hand
  PATCH  /{intake_id}/items/{id}         change a test
  DELETE /{intake_id}/items/{id}         remove a test
  POST   /{intake_id}/items/{id}/result  a person records Pass or Fail
  POST   /{intake_id}/items/{id}/fix     put the fix task of a failed test on the build board
  POST   /{intake_id}/waiver             the CEO accepts the open tests and lets the release go on

Claude only writes the tests. A result always comes from a person, with their name and the time.
"""
import logging
import secrets
from datetime import datetime, timezone
from typing import Annotated, Any, AsyncIterator, Literal, Optional

import anthropic
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, ValidationError

from api import claude_client, sse
from api.express_architecture import _product
from api.express_build import add_fix, fix_steps
from api.express_plan import _inputs, _Progress, documents_prompt
from api.express_screens import _obj, _set_id, _utc
from api.gact_db import db
from api.gact_intake import _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access("Verify and test")

WHO = "The test writer"
MAX_TESTS = 120
MAX_RUNS = 50

# One checklist per account and intake.
test_lists = db["test_lists"]

When = Annotated[datetime, AfterValidator(_utc)]
Line = Annotated[str, Field(min_length=1, max_length=500)]


# ---------- Shapes ----------
class TestFields(BaseModel):
    """What a person reads to do the test."""
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=160)
    area: str = Field(default="", max_length=80)
    priority: Literal["M", "S", "C"] = "M"
    as_role: str = Field(default="", max_length=80)
    device: Literal["any", "phone", "desktop"] = "any"
    before: str = Field(default="", max_length=500)
    steps: list[Line] = Field(min_length=1, max_length=15)
    expected: str = Field(min_length=1, max_length=1000)
    requirements: list[Annotated[str, Field(max_length=40)]] = Field(default_factory=list, max_length=30)


class WrittenTest(TestFields):
    id: str = Field(default="", max_length=20)


class Written(BaseModel):
    tests: list[WrittenTest] = Field(min_length=1)
    before_you_start: list[Annotated[str, Field(max_length=500)]]


class Run(BaseModel):
    result: Literal["pass", "fail"]
    tester: str
    note: str
    at: When
    by: str


class TestOut(TestFields):
    id: str
    by_hand: bool
    runs: list[Run]
    fix_task: str
    # todo: not tested as it is written now. retest: it failed and the fix is done.
    state: Literal["todo", "pass", "fail", "retest"]


class Waiver(BaseModel):
    by: str
    at: When
    reason: str
    # The accepted tests, with how many results each had: a later failure is not covered.
    covers: dict[str, int]


class ListOut(BaseModel):
    intake_id: str
    product: str
    tests: list[TestOut]
    before_you_start: list[str]
    requirements: list[str]
    uncovered: list[str]
    # "Must" tests that have not passed and are not accepted by the CEO.
    blocking: list[str]
    ready: bool
    waiver: Optional[Waiver]
    has_board: bool
    sources: list[str]
    outdated: bool
    model: str
    updated_at: When


_T, _TEXTS = {"type": "string"}, {"type": "array", "items": {"type": "string"}}
TESTS_JSON_SCHEMA = _obj({
    "tests": {"type": "array", "items": _obj({
        "id": _T, "title": _T, "area": _T, "priority": {"type": "string", "enum": ["M", "S", "C"]}, "as_role": _T,
        "device": {"type": "string", "enum": ["any", "phone", "desktop"]}, "before": _T, "steps": _TEXTS, "expected": _T, "requirements": _TEXTS})},
    "before_you_start": _TEXTS,
})

SYSTEM = (
    "You are the test lead at GREEN DigitALL. From a product's documents you write the checklist people follow to find out whether the finished "
    "product works. The testers are ordinary staff, not programmers: they use the product in a browser or on a phone and compare what they see.\n\n"
    "Which tests:\n"
    "- 15 to 50 tests that together check every requirement. Use the acceptance conditions in the PRD when there is one.\n"
    "- For each important action, one test of normal use, and a test of what goes wrong: missing or wrong input, no permission, no connection when the "
    "documents mention offline use, leaving halfway.\n"
    "- One test checks one thing. Do not repeat a check that another test already makes.\n"
    "- Only what a person can see or do in the product. Leave out server settings, backups, speed under load and code; automatic tests cover those.\n"
    "- Order them as a tester would do them: sign in first, then the main flow, then the rest.\n\n"
    "Each test:\n"
    "- id: when an earlier checklist is given, the id of the same test there; otherwise TC01, TC02 and so on.\n"
    "- title: what is checked, at most 10 words. area: the screen or part of the product.\n"
    "- priority: M when people could not use the product safely if it failed, S for important but not blocking, C for small things.\n"
    "- as_role: the role to sign in as. device: phone or desktop only when the test needs it, otherwise any.\n"
    "- before: what must be ready first, such as a saved record; empty when nothing is needed.\n"
    "- steps: 1 to 8 short instructions, each one action. Name buttons and fields as the documents do. Give the exact example values to type.\n"
    "- expected: what the tester must see when it works, precise enough to say yes or no. Never 'it works correctly'.\n"
    "- requirements: the FR ids from the PRD it checks, or the BR ids when there is no PRD.\n\n"
    "before_you_start: 2 to 6 things to arrange before testing, such as test accounts for each role and sample data. No real passwords or personal data.\n"
    "Write plain British English in short sentences, with no markdown. Use only what the documents say; do not invent features."
)


# ---------- Calculating ----------
def _covered_by(waiver: Optional[dict], test: dict) -> bool:
    return bool(waiver) and waiver["covers"].get(test["id"]) == len(test["runs"])


async def _load(acc: dict, intake_id: str) -> dict:
    await _get_owned(acc, intake_id)
    doc = await _db(test_lists.find_one({"_id": _set_id(acc, intake_id)}))
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No tests are written for this project yet.")
    return doc


async def _out(acc: dict, doc: dict) -> ListOut:
    try:
        outdated = (await _inputs(acc, doc["intake_id"]))["basis"] != doc["basis"]
    except HTTPException as exc:
        if exc.status_code != status.HTTP_409_CONFLICT:
            raise
        outdated = True  # the BRD is gone
    has_board, steps = await fix_steps(acc, doc["intake_id"])

    def state(t: dict) -> str:
        if t["result"] == "fail" and steps.get(t["fix_task"]) == "done":
            return "retest"
        return t["result"] or "todo"

    tests = [{**t, "state": state(t)} for t in doc["tests"]]
    covered = {r for t in tests for r in t["requirements"]}
    blocking = [t["id"] for t in tests if t["priority"] == "M" and t["state"] != "pass" and not _covered_by(doc.get("waiver"), t)]
    return ListOut(
        **{k: doc[k] for k in ("intake_id", "product", "before_you_start", "requirements", "sources", "model", "updated_at")},
        tests=tests, uncovered=[r for r in doc["requirements"] if r not in covered], blocking=blocking,
        ready=not blocking and any(t["priority"] == "M" for t in tests), waiver=doc.get("waiver"), has_board=has_board, outdated=outdated)


async def _save(doc: dict, **changes: Any) -> None:
    res = await _db(test_lists.update_one({"_id": doc["_id"], "version": doc["version"]}, {"$set": {
        **changes, "version": secrets.token_hex(6), "updated_at": datetime.now(timezone.utc)}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "Someone changed the tests at the same moment. Please try again.")


def _find(doc: dict, test_id: str) -> dict:
    test = next((t for t in doc["tests"] if t["id"] == test_id), None)
    if not test:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That test is not on the list.")
    return test


async def _change(acc: dict, doc: dict, test: dict, **changes: Any) -> ListOut:
    await _save(doc, tests=[{**t, **changes} if t["id"] == test["id"] else t for t in doc["tests"]])
    return await _out(acc, await _load(acc, doc["intake_id"]))


FRESH = {"by_hand": False, "result": "", "runs": [], "fix_task": ""}


def _next_id(used: set[str]) -> str:
    n = 1
    while f"TC{n:02d}" in used:
        n += 1
    used.add(f"TC{n:02d}")
    return f"TC{n:02d}"


def _merge(written: list[WrittenTest], old: list[dict], known: list[str]) -> list[dict]:
    """The new checklist. A test that is still the same keeps its result; one that changed keeps its history but must be done again."""
    before = {t["id"]: t for t in old}
    used, taken = set(before), set()
    out = []
    for w in written[:MAX_TESTS]:
        fields = w.model_dump(exclude={"id"})
        fields["requirements"] = [r for r in dict.fromkeys(w.requirements) if not known or r in known]
        prev = before.get(w.id) if w.id not in taken else None
        if prev:
            taken.add(w.id)
            same = prev["steps"] == fields["steps"] and prev["expected"] == fields["expected"]
            out.append({**FRESH, **fields, "id": w.id, "by_hand": prev["by_hand"], "runs": prev["runs"], "fix_task": prev["fix_task"], "result": prev["result"] if same else ""})
        else:
            out.append({**FRESH, **fields, "id": _next_id(used)})
    return out + [t for t in old if t["by_hand"] and t["id"] not in taken]


# ---------- Writing ----------
@router.post("/{intake_id}/write", summary="Claude writes the checklist, streamed as server-sent events",
             responses={200: {"content": {"text/event-stream": {}}}})
async def write(intake_id: str, acc: dict = Depends(access)):
    inputs = await _inputs(acc, intake_id)
    key = _set_id(acc, intake_id)
    old = await _db(test_lists.find_one({"_id": key}))
    claude_client.get_client(WHO)  # a missing key is an ordinary error, not a broken stream
    prompt = documents_prompt(inputs)
    if old:
        keep = [{k: t[k] for k in ("id", *TestFields.model_fields)} for t in old["tests"]]
        prompt += (f"\n\n<earlier_checklist>\n{WrittenList(tests=keep).model_dump_json()}\n</earlier_checklist>\n"
                   "Return the full checklist for the documents as they are now. Copy a test that still fits exactly as it is, with the same id; change only "
                   "what the documents changed, keeping the id; add tests for what is new; leave out tests for what is gone.")
    prompt += "\n\nWrite the checklist for testing this product."

    async def run() -> AsyncIterator[tuple[str, dict]]:
        yield "start", {"sources": inputs["sources"]}
        try:
            progress, final = _Progress("tests", "before_you_start"), ""
            async for kind, piece in claude_client.stream_json(SYSTEM, prompt, TESTS_JSON_SCHEMA, who=WHO, model=claude_client.default_model(), max_tokens=48000):
                if kind == "final":
                    final = piece
                    continue
                new = progress.feed(piece)
                if new:
                    yield "tests", {"items": [{k: t.get(k) for k in ("title", "area")} for t in new]}
            written = Written.model_validate_json(final)
            for _ in range(4):  # results may be recorded while this was being written
                now, doc = datetime.now(timezone.utc), await _db(test_lists.find_one({"_id": key}))
                fields = {"account_id": acc["_id"], "intake_id": intake_id, "product": _product(inputs), "before_you_start": written.before_you_start,
                          "tests": _merge(written.tests, doc["tests"] if doc else [], inputs["to_build"]), "requirements": inputs["to_build"], "sources": inputs["sources"],
                          "basis": inputs["basis"], "model": claude_client.default_model(), "updated_at": now, "version": secrets.token_hex(6)}
                if not doc:
                    await _db(test_lists.insert_one({"_id": key, "created_at": now, "waiver": None, **fields}))
                    break
                res = await _db(test_lists.update_one({"_id": key, "version": doc["version"]}, {"$set": fields}))
                if res.matched_count == 1:
                    break
            else:
                raise HTTPException(status.HTTP_409_CONFLICT, "The tests are changing right now. Please try again.")
            logger.info("gact.tests.written: intake=%s account=%s tests=%s", intake_id, acc.get("actor_id", acc["_id"]), len(fields["tests"]))
            yield "done", (await _out(acc, await _load(acc, intake_id))).model_dump(mode="json")
        except anthropic.APIError as exc:
            yield "error", {"message": claude_client.model_error(exc, WHO).detail}
        except HTTPException as exc:
            yield "error", {"message": exc.detail}
        except ValidationError as exc:
            logger.error("gact.tests.unreadable: %s", exc.errors()[:3])
            yield "error", {"message": f"{WHO}'s answer could not be read. Please try again."}
        except Exception:
            logger.exception("gact.tests.failed")
            yield "error", {"message": "The tests could not be written. Please try again."}

    return sse.stream(run())


class WrittenList(BaseModel):
    tests: list[WrittenTest]


@router.get("/{intake_id}", response_model=ListOut, summary="The checklist and whether the product is ready")
async def get_list(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, await _load(acc, intake_id))


# ---------- Changing the list ----------
class TestIn(TestFields):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


@router.post("/{intake_id}/items", response_model=ListOut, summary="Add a test by hand")
async def add_test(intake_id: str, body: TestIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    if len(doc["tests"]) >= MAX_TESTS:
        raise HTTPException(status.HTTP_409_CONFLICT, f"The list has {MAX_TESTS} tests already.")
    test = {**FRESH, **body.model_dump(), "id": _next_id({t["id"] for t in doc["tests"]}), "by_hand": True}
    await _save(doc, tests=[*doc["tests"], test])
    return await _out(acc, await _load(acc, intake_id))


@router.patch("/{intake_id}/items/{test_id}", response_model=ListOut, summary="Change a test")
async def change_test(intake_id: str, test_id: str, body: TestIn, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    test = _find(doc, test_id)
    fields = body.model_dump()
    same = fields["steps"] == test["steps"] and fields["expected"] == test["expected"]
    return await _change(acc, doc, test, **fields, result=test["result"] if same else "")


@router.delete("/{intake_id}/items/{test_id}", response_model=ListOut, summary="Remove a test")
async def remove_test(intake_id: str, test_id: str, acc: dict = Depends(access)):
    doc = await _load(acc, intake_id)
    _find(doc, test_id)
    if len(doc["tests"]) == 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "Keep at least one test.")
    await _save(doc, tests=[t for t in doc["tests"] if t["id"] != test_id])
    return await _out(acc, await _load(acc, intake_id))


# ---------- Results ----------
class ResultIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    result: Literal["pass", "fail"]
    tester: str = Field(min_length=1, max_length=80)
    note: str = Field(default="", max_length=1000)


async def _make_fix(acc: dict, intake_id: str, test: dict, note: str) -> str:
    detail = f"Test {test['id']} failed. What happened: {note}\nSteps: {' '.join(f'{i}. {s}' for i, s in enumerate(test['steps'], 1))}\nWhat should happen: {test['expected']}"
    return await add_fix(acc, intake_id, test["id"], f"Fix: {test['title']}", detail, test["requirements"], f"Test {test['id']} failed: {note}")


@router.post("/{intake_id}/items/{test_id}/result", response_model=ListOut, summary="A person records Pass or Fail")
async def record(intake_id: str, test_id: str, body: ResultIn, acc: dict = Depends(access)):
    if body.result == "fail" and not body.note:
        raise HTTPException(422, "Write what went wrong.")
    doc = await _load(acc, intake_id)
    test = _find(doc, test_id)
    run = {**body.model_dump(), "at": datetime.now(timezone.utc), "by": acc.get("name") or acc["_id"]}
    out = await _change(acc, doc, test, result=body.result, runs=[*test["runs"], run][-MAX_RUNS:])
    logger.info("gact.tests.result: intake=%s test=%s result=%s actor=%s", intake_id, test_id, body.result, acc.get("actor_id", acc["_id"]))
    if body.result == "pass":
        return out
    try:
        return await _attach_fix(acc, intake_id, test_id, body.note)
    except HTTPException:
        # The result is what matters and it is saved; the page offers to make the fix task again.
        logger.warning("gact.tests.fix_not_made: intake=%s test=%s", intake_id, test_id)
        return await _out(acc, await _load(acc, intake_id))


async def _attach_fix(acc: dict, intake_id: str, test_id: str, note: str) -> ListOut:
    doc = await _load(acc, intake_id)
    test = _find(doc, test_id)
    fix = await _make_fix(acc, intake_id, test, note)
    if fix == test["fix_task"]:
        return await _out(acc, doc)
    return await _change(acc, doc, test, fix_task=fix)


@router.post("/{intake_id}/items/{test_id}/fix", response_model=ListOut, summary="Put the fix task of a failed test on the build board")
async def make_fix(intake_id: str, test_id: str, acc: dict = Depends(access)):
    test = _find(await _load(acc, intake_id), test_id)
    if test["result"] != "fail":
        raise HTTPException(status.HTTP_409_CONFLICT, "This test has not failed.")
    has_board, steps = await fix_steps(acc, intake_id)
    if not has_board:
        raise HTTPException(status.HTTP_409_CONFLICT, "There is no build board yet. It appears after the CEO's Go.")
    if test["fix_task"] in steps:
        raise HTTPException(status.HTTP_409_CONFLICT, "This test already has a fix task.")
    return await _attach_fix(acc, intake_id, test_id, test["runs"][-1]["note"])


class WaiverIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    reason: str = Field(min_length=1, max_length=2000)


@router.post("/{intake_id}/waiver", response_model=ListOut, summary="The CEO accepts the open tests")
async def waive(intake_id: str, body: WaiverIn, acc: dict = Depends(access)):
    if acc.get("role") != "CEO":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the CEO can release with open tests.")
    doc = await _load(acc, intake_id)
    out = await _out(acc, doc)
    if not out.blocking:
        raise HTTPException(status.HTTP_409_CONFLICT, "Nothing blocks the release, so this is not needed.")
    # Tests accepted earlier stay accepted.
    accepted = {t["id"]: len(t["runs"]) for t in doc["tests"] if t["id"] in out.blocking or (t["priority"] == "M" and _covered_by(doc.get("waiver"), t))}
    await _save(doc, waiver={"by": acc.get("name") or "CEO", "by_id": acc.get("actor_id", acc["_id"]), "at": datetime.now(timezone.utc), "reason": body.reason, "covers": accepted})
    logger.info("gact.tests.waived: intake=%s actor=%s tests=%s", intake_id, acc.get("actor_id", acc["_id"]), len(accepted))
    return await _out(acc, await _load(acc, intake_id))
