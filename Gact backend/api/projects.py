"""Applications: everything a person has started in GACT, in one list, with how far each one is.

Route, under /api/gact/projects:
  GET /   your applications, the last changed first; everyone's for the CEO

An application is an intake and what was made from it. Nothing is stored here: the steps are read from their own collections.
"""
import asyncio
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import AfterValidator, BaseModel

from api.express_architecture import architectures
from api.express_brd import brds
from api.express_build import builds
from api.express_plan import _is_go_decision, _latest, plans
from api.express_prd import prds
from api.express_release import releases
from api.express_screens import _set_id, _utc, screen_sets
from api.express_tests import test_lists
from api.express_value import value_checks
from api.gact_db import accounts, intakes
from api.gact_intake import MODULE, _db, access

router = APIRouter()
MAX_LISTED = 200

State = Literal["none", "started", "done"]
When = Annotated[datetime, AfterValidator(_utc)]

# Per step: where it is stored, the fields that are read, and when it is finished.
STEPS = {
    "brd": (brds, (), lambda d: True),
    "screens": (screen_sets, ("product", "status"), lambda d: d.get("status") == "approved"),
    "prd": (prds, (), lambda d: True),
    "architecture": (architectures, ("status",), lambda d: d.get("status") == "approved"),
    "plan": (plans, ("product", "decisions"), lambda d: _is_go_decision(_latest(d))),
    "build": (builds, ("tasks.step",), lambda d: bool(d.get("tasks")) and all(t.get("step") == "done" for t in d["tasks"])),
    "tests": (test_lists, ("tests.result",), lambda d: bool(d.get("tests")) and all(t.get("result") == "pass" for t in d["tests"])),
    "release": (releases, ("releases.status",), lambda d: any(r.get("status") == "live" for r in d.get("releases", []))),
    "value": (value_checks, ("decisions",), lambda d: bool(d.get("decisions"))),
}


class ProjectOut(BaseModel):
    id: str
    # The product's name, once the screens or the plan gave it one.
    name: str
    problem: str
    status: Literal["draft", "submitted"]
    # Whose application it is, when it is not your own.
    owner: str
    started_at: When
    # The last change to any of its steps.
    changed_at: When
    steps: dict[str, State]


class ProjectList(BaseModel):
    items: list[ProjectOut]
    total: int


@router.get("", response_model=ProjectList, summary="Your applications and how far each one is; everyone's for the CEO")
async def list_projects(acc: dict = Depends(access)):
    query: dict = {"module": MODULE}
    if acc.get("role") != "CEO":
        query["account_id"] = acc["_id"]
    total, docs = await asyncio.gather(
        _db(intakes.count_documents(query)),
        _db(intakes.find(query, {"account_id": 1, "problem": 1, "status": 1, "created_at": 1, "updated_at": 1}).sort("updated_at", -1).to_list(length=MAX_LISTED)))
    keys = {d["_id"]: _set_id({"_id": d["account_id"]}, d["_id"]) for d in docs}
    others = list({d["account_id"] for d in docs} - {acc["_id"]})

    async def step(collection, fields) -> dict[str, dict]:
        view = {f: 1 for f in ("updated_at", *fields)}
        return {d["_id"]: d for d in await _db(collection.find({"_id": {"$in": list(keys.values())}}, view).to_list(length=None))}

    people, *found = await asyncio.gather(
        _db(accounts.find({"_id": {"$in": others}}, {"name": 1}).to_list(length=None)),
        *(step(collection, fields) for collection, fields, _ in STEPS.values()))
    names = {a["_id"]: a["name"] for a in people}
    made = dict(zip(STEPS, found))

    items = []
    for d in docs:
        own = {name: stored[keys[d["_id"]]] for name, stored in made.items() if keys[d["_id"]] in stored}
        items.append(ProjectOut(
            id=d["_id"], problem=d.get("problem", ""), status=d["status"], owner=names.get(d["account_id"], ""),
            name=own.get("plan", {}).get("product") or own.get("screens", {}).get("product") or "",
            started_at=d["created_at"], changed_at=max(_utc(x["updated_at"]) for x in (d, *own.values()) if x.get("updated_at")),
            steps={name: "none" if name not in own else "done" if done(own[name]) else "started" for name, (_, _, done) in STEPS.items()}))
    return ProjectList(items=sorted(items, key=lambda p: p.changed_at, reverse=True), total=total)
