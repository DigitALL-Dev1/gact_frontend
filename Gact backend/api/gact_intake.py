"""GACT intake API (S05 "New problem, G0", FR-PRV-01, FR-GCM-01).

Every intake is stored with the id of the account that wrote it and the module it
belongs to ("Prove and define"), so each person sees and changes only their own.
Only accounts with the "Prove and define" module can use these routes.

Routes, all under /api/gact/intakes:
  POST   /              save a new intake, as a draft or submitted straight away
  GET    /              your intakes in this module, newest first (?status=draft|submitted)
  GET    /{id}          one of your intakes
  PATCH  /{id}          change a draft; send only the fields that change
  POST   /{id}/submit   submit a draft for the G0 decision once its required fields are set
  DELETE /{id}          delete a draft

Field names match the frontend form like this: problem -> problem, user -> named_user,
owner -> business_owner, objective -> gcom_objective, tier -> tier, cap -> research_cap_usd.
"""
import asyncio
import logging
import secrets
from datetime import datetime
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from pymongo.errors import PyMongoError

from api.gact_auth import require_module
from api.gact_db import DB_DEADLINE_SECONDS, accounts, intakes

logger = logging.getLogger(__name__)
router = APIRouter()

MODULE = "Prove and define"
PROBLEM_MAX = 280

Tier = Literal["T1", "T2", "T3"]
VoiceField = Literal["problem", "named_user", "business_owner"]

# Fields that must be set before an intake can be submitted, with the names people see.
REQUIRED = {
    "problem": "Problem",
    "named_user": "Named user",
    "business_owner": "Business owner",
    "gcom_objective": "GCOM trace",
    "research_cap_usd": "Research cap",
}


# ---------- Request and response models ----------
class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class IntakeFields(_Strict):
    problem: Optional[str] = Field(default=None, max_length=PROBLEM_MAX, description="Who loses what, and how much")
    named_user: Optional[str] = Field(default=None, max_length=200, description="The people who feel the problem")
    business_owner: Optional[str] = Field(default=None, max_length=200, description="Accountable for the value")
    gcom_objective: Optional[str] = Field(default=None, max_length=300, description="GCOM objective, for example 'G1.2 Grow digital revenue'")
    tier: Optional[Tier] = Field(default=None, description="Optional; the CEO confirms the tier at G0")
    research_cap_usd: Optional[float] = Field(default=None, gt=0, le=100_000, description="Most AI research may spend, in USD")
    voice_fields: Optional[list[VoiceField]] = Field(default=None, description="Fields filled from a confirmed voice transcript")


class IntakeCreate(IntakeFields):
    submit: bool = Field(default=False, description="True submits for the G0 decision now; false saves a draft")


class IntakeOut(BaseModel):
    id: str
    account_id: str
    module: str
    status: Literal["draft", "submitted"]
    problem: str = ""
    named_user: str = ""
    business_owner: str = ""
    gcom_objective: str = ""
    tier: Optional[Tier] = None
    research_cap_usd: Optional[float] = None
    voice_fields: list[str] = []
    created_at: datetime
    updated_at: datetime
    submitted_at: Optional[datetime] = None
    # In a list: whose project this is, when it is not your own.
    owner: str = ""


class IntakeList(BaseModel):
    items: list[IntakeOut]
    total: int


# ---------- Helpers ----------
def _now() -> datetime:
    return datetime.utcnow()


async def _db(awaitable):
    try:
        return await asyncio.wait_for(awaitable, timeout=DB_DEADLINE_SECONDS)
    except (asyncio.TimeoutError, PyMongoError) as exc:
        logger.error("gact.intake.database_unavailable: %s", type(exc).__name__)
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Intake is temporarily unavailable. Please try again.") from exc


def _out(doc: dict) -> IntakeOut:
    return IntakeOut(id=doc["_id"], **{k: v for k, v in doc.items() if k != "_id" and k in IntakeOut.model_fields})


def _missing(doc: dict) -> list[str]:
    return [label for field, label in REQUIRED.items() if not doc.get(field)]


def _refuse_incomplete(doc: dict) -> None:
    missing = _missing(doc)
    if missing:
        raise HTTPException(
            422,
            {"message": f"Refused: {', '.join(missing)} missing.", "missing": missing},
        )


def _owned(acc: dict, intake_id: str) -> dict:
    """The query that finds an intake only if it belongs to this account and module."""
    return {"_id": intake_id, "account_id": acc["_id"], "module": MODULE}


async def _get_owned(acc: dict, intake_id: str) -> dict:
    doc = await _db(intakes.find_one(_owned(acc, intake_id)))
    if not doc:
        # The same answer for someone else's intake as for one that does not exist.
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Intake not found.")
    return doc


def _require_draft(doc: dict) -> None:
    if doc["status"] != "draft":
        raise HTTPException(status.HTTP_409_CONFLICT, "This intake was already submitted for G0 and can no longer change.")


access = require_module(MODULE)


def project_access(module: str):
    """Access to one project, for routes with an intake_id. People open their own projects; the CEO opens and edits all of them.

    For someone else's project the CEO gets the owner's id as "_id", because everything in a project is stored under its
    owner. The CEO's own id is then in "actor_id", and the name and role stay the CEO's.
    """
    async def check(intake_id: str, acc: dict = Depends(require_module(module))) -> dict:
        if acc.get("role") != "CEO":
            return acc
        doc = await _db(intakes.find_one({"_id": intake_id, "module": MODULE}, {"account_id": 1}))
        if not doc or doc["account_id"] == acc["_id"]:
            return acc
        logger.info("gact.project.opened_by_ceo: project=%s owner=%s actor=%s", intake_id, doc["account_id"], acc["_id"])
        return {**acc, "_id": doc["account_id"], "actor_id": acc["_id"]}
    return check


project = project_access(MODULE)


# ---------- Routes ----------
@router.post("", response_model=IntakeOut, status_code=status.HTTP_201_CREATED, summary="Save a new intake as a draft, or submit it")
async def create_intake(body: IntakeCreate, acc: dict = Depends(access)):
    now = _now()
    fields = body.model_dump(exclude={"submit"}, exclude_none=True)
    doc = {
        "_id": f"int-{secrets.token_hex(8)}",
        "account_id": acc["_id"],
        "module": MODULE,
        "status": "draft",
        "problem": "", "named_user": "", "business_owner": "", "gcom_objective": "",
        "tier": None, "research_cap_usd": None, "voice_fields": [],
        **fields,
        "created_at": now,
        "updated_at": now,
        "submitted_at": None,
    }
    if body.submit:
        _refuse_incomplete(doc)
        doc.update(status="submitted", submitted_at=now)
    await _db(intakes.insert_one(doc))
    logger.info("gact.intake.created: id=%s account=%s status=%s", doc["_id"], acc["_id"], doc["status"])
    return _out(doc)


@router.get("", response_model=IntakeList, summary="Your intakes in Prove and define, newest first; every project for the CEO")
async def list_intakes(
    acc: dict = Depends(access),
    status_filter: Optional[Literal["draft", "submitted"]] = Query(default=None, alias="status"),
    limit: int = Query(default=50, ge=1, le=200),
    skip: int = Query(default=0, ge=0),
):
    query: dict = {"module": MODULE}
    if acc.get("role") != "CEO":
        query["account_id"] = acc["_id"]
    if status_filter:
        query["status"] = status_filter
    total = await _db(intakes.count_documents(query))
    docs = await _db(intakes.find(query).sort("updated_at", -1).skip(skip).limit(limit).to_list(length=limit))
    others = {d["account_id"] for d in docs} - {acc["_id"]}
    names = {a["_id"]: a["name"] for a in await _db(accounts.find({"_id": {"$in": list(others)}}, {"name": 1}).to_list(length=None))} if others else {}
    return IntakeList(items=[_out(d).model_copy(update={"owner": names.get(d["account_id"], "")}) for d in docs], total=total)


@router.get("/{intake_id}", response_model=IntakeOut, summary="One of your intakes")
async def get_intake(intake_id: str, acc: dict = Depends(project)):
    return _out(await _get_owned(acc, intake_id))


@router.patch("/{intake_id}", response_model=IntakeOut, summary="Change a draft; send only the fields that change")
async def update_intake(intake_id: str, body: IntakeFields, acc: dict = Depends(project)):
    doc = await _get_owned(acc, intake_id)
    _require_draft(doc)
    changes = body.model_dump(exclude_unset=True)
    # Sending null clears a field back to empty.
    for key in ("problem", "named_user", "business_owner", "gcom_objective"):
        if key in changes and changes[key] is None:
            changes[key] = ""
    if "voice_fields" in changes and changes["voice_fields"] is None:
        changes["voice_fields"] = []
    changes["updated_at"] = _now()
    # Matching on status too means a draft submitted in another tab meanwhile is not changed.
    result = await _db(intakes.update_one({**_owned(acc, intake_id), "status": "draft"}, {"$set": changes}))
    if result.matched_count == 0:
        _require_draft({"status": "submitted"})
    return _out({**doc, **changes})


@router.post("/{intake_id}/submit", response_model=IntakeOut, summary="Submit a draft for the G0 decision")
async def submit_intake(intake_id: str, acc: dict = Depends(project)):
    doc = await _get_owned(acc, intake_id)
    _require_draft(doc)
    _refuse_incomplete(doc)
    now = _now()
    changes = {"status": "submitted", "submitted_at": now, "updated_at": now}
    result = await _db(intakes.update_one({**_owned(acc, intake_id), "status": "draft"}, {"$set": changes}))
    if result.matched_count == 0:
        _require_draft({"status": "submitted"})
    logger.info("gact.intake.submitted: id=%s account=%s", intake_id, acc["_id"])
    return _out({**doc, **changes})


@router.delete("/{intake_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Delete a draft")
async def delete_intake(intake_id: str, acc: dict = Depends(access)):
    doc = await _get_owned(acc, intake_id)
    _require_draft(doc)
    await _db(intakes.delete_one({**_owned(acc, intake_id), "status": "draft"}))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
