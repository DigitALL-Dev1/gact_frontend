"""Approvals: what people sent to the CEO, and the answers, in one list.

Routes, under /api/gact/approvals:
  GET /       plans and releases that wait for the CEO, and the answered ones: everyone's for the CEO, otherwise your own
  GET /count  how many are waiting

Sending and answering happen in the plan and release APIs (express_plan.py, express_release.py), which hold the rules. An
account sees only the kinds whose module it may open.
"""
from datetime import datetime
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import AfterValidator, BaseModel

from api.access import modules_for
from api.express_plan import _latest, plans
from api.express_release import _split, releases
from api.express_screens import _utc
from api.gact_auth import current_account
from api.gact_db import accounts, intakes
from api.gact_intake import _db

router = APIRouter()
MAX_LISTED = 200
MODULE = {"plan": "Design and invest", "release": "Verify and test"}
WAITING = {"plan": {"request": {"$ne": None}}, "release": {"releases": {"$elemMatch": {"status": "draft", "request": {"$ne": None}}}}}
PLAN_ANSWER = {"Go": "approved", "Pivot": "changes", "No-go": "rejected"}

When = Annotated[datetime, AfterValidator(_utc)]


class Approval(BaseModel):
    kind: Literal["plan", "release"]
    intake_id: str
    product: str
    # Whose project it is.
    owner: str
    # "Normal plan" or "Version 1.0".
    what: str
    cap: Optional[float] = None
    # Who sent it and when, or who answered it and when.
    by: str
    at: When
    # Empty while it waits.
    answer: Optional[Literal["approved", "changes", "rejected"]] = None


class Approvals(BaseModel):
    waiting: list[Approval]
    answered: list[Approval]


class Waiting(BaseModel):
    waiting: int


async def access(acc: dict = Depends(current_account)) -> dict:
    """The kinds this account may see."""
    allowed = modules_for(acc["account_type"], acc.get("modules"))
    kinds = [k for k, module in MODULE.items() if module in allowed]
    if not kinds:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Your account does not have access to approvals.")
    return {**acc, "kinds": kinds}


def _mine(acc: dict) -> dict:
    return {} if acc.get("role") == "CEO" else {"account_id": acc["_id"]}


async def _still_there(docs: list[dict]) -> list[dict]:
    """Without the projects that were deleted."""
    ids = list({d["intake_id"] for d in docs})
    found = {i["_id"] for i in await _db(intakes.find({"_id": {"$in": ids}}, {"_id": 1}).to_list(length=None))} if ids else set()
    return [d for d in docs if d["intake_id"] in found]


def _plan_row(doc: dict) -> Optional[dict]:
    sent, last = doc.get("request"), _latest(doc)
    if sent:
        return {"what": f"{sent['option']} plan", "cap": sent["cap"], "by": sent["by"], "at": sent["at"]}
    if last:
        return {"what": f"{last['option']} plan", "cap": last.get("cap"), "by": last["by"], "at": last["at"], "answer": PLAN_ANSWER[last["decision"]]}
    return None


def _release_row(doc: dict) -> Optional[dict]:
    """The version that waits, otherwise the latest answer about any version."""
    current, done = _split(doc)
    if current and current.get("request"):
        return {"what": f"Version {current['version']}", "by": current["request"]["by"], "at": current["request"]["at"]}
    answers = []
    for r in [*done, *([current] if current else [])]:
        if r.get("approval"):
            answers.append({"what": f"Version {r['version']}", "by": r["approval"]["by"], "at": r["approval"]["at"], "answer": "approved"})
        elif r.get("refused"):
            answers.append({"what": f"Version {r['version']}", "by": r["refused"]["by"], "at": r["refused"]["at"], "answer": "changes"})
    return max(answers, key=lambda a: _utc(a["at"]), default=None)


async def _rows(kind: str, collection, query: dict, view: dict, row) -> list[dict]:
    # The waiting ones are asked for on their own, so that a long history can never hide one.
    found = {d["_id"]: d for q in (WAITING[kind], {}) for d in
             await _db(collection.find({**query, **q}, {k: 1 for k in view}).sort("updated_at", -1).to_list(length=MAX_LISTED))}
    return [{**r, "kind": kind, "_id": d["_id"], "account_id": d["account_id"], "intake_id": d["intake_id"], "product": d.get("product", "")}
            for d in found.values() if (r := row(d))]


@router.get("", response_model=Approvals, summary="Plans and releases sent to the CEO, and the answers")
async def list_approvals(acc: dict = Depends(access)):
    base = ("account_id", "intake_id", "product", "updated_at")
    rows: list[dict] = []
    if "plan" in acc["kinds"]:
        rows += await _rows("plan", plans, _mine(acc), (*base, "request", "decisions"), _plan_row)
    if "release" in acc["kinds"]:
        parts = ("version", "status", "request", "refused", "approval.by", "approval.at")
        rows += await _rows("release", releases, _mine(acc), (*base, *(f"releases.{p}" for p in parts)), _release_row)
    rows = await _still_there(rows)
    names = {a["_id"]: a["name"] for a in await _db(accounts.find({"_id": {"$in": list({r["account_id"] for r in rows})}}, {"name": 1}).to_list(length=None))}
    # A release has no product name of its own: it is the plan's.
    unnamed = [r["_id"] for r in rows if not r["product"]]
    products = {p["_id"]: p["product"] for p in await _db(plans.find({"_id": {"$in": unnamed}}, {"product": 1}).to_list(length=None))} if unnamed else {}
    out = [Approval(**{**r, "owner": names.get(r["account_id"], ""), "product": r["product"] or products.get(r["_id"], "") or "A project"}) for r in rows]
    return Approvals(waiting=sorted((a for a in out if not a.answer), key=lambda a: a.at),
                     answered=sorted((a for a in out if a.answer), key=lambda a: a.at, reverse=True)[:MAX_LISTED])


@router.get("/count", response_model=Waiting, summary="How many wait for the CEO")
async def count_approvals(acc: dict = Depends(access)):
    docs = [d for kind in acc["kinds"] for d in
            await _db({"plan": plans, "release": releases}[kind].find({**_mine(acc), **WAITING[kind]}, {"intake_id": 1}).to_list(length=MAX_LISTED))]
    return Waiting(waiting=len(await _still_there(docs)))
