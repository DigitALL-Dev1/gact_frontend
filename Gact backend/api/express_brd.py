"""Express (short track) BRD API: intake data, BRD outline and BRD document, written by Claude (Anthropic).

Routes, all under /api/gact/brd and all for the signed-in account only:
  GET  /{intake_id}           the BRD saved for this intake (404 when none is saved yet)
  PUT  /{intake_id}           save the BRD from the editor
  GET  /{intake_id}/data      the intake data for this account's user id and intake id
  POST /{intake_id}/outline   the AI drafts a BRD outline from that data
  POST /{intake_id}/document  the AI writes the full BRD from the outline the person approved

Configure with ANTHROPIC_API_KEY (required) and ANTHROPIC_MODEL (optional, default claude-opus-5-5).
"""
import json
import logging
import re
from datetime import datetime, timezone
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, model_validator

from api import claude_client
from api.gact_intake import MODULE, _get_owned, project_access
from api.gact_db import db
from api.gact_intake import _db

logger = logging.getLogger(__name__)
router = APIRouter()

WHO = "The BRD writer"
MODEL_EFFORT = "medium"

# The JSON shapes Claude must answer in (structured outputs); the Pydantic models still check the limits.
OUTLINE_JSON_SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "sections": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"heading": {"type": "string"}, "content": {"type": "string"}},
                "required": ["heading", "content"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["title", "sections"],
    "additionalProperties": False,
}

_STRINGS = {"type": "array", "items": {"type": "string"}}
DOCUMENT_JSON_SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "summary": {"type": "string"},
        "sections": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "heading": {"type": "string"},
                    "blocks": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "kind": {"type": "string", "enum": ["paragraph", "bullets", "subheading", "table", "flow"]},
                                "text": {"type": "string"},
                                "items": _STRINGS,
                                "caption": {"type": "string"},
                                "columns": _STRINGS,
                                "rows": {"type": "array", "items": _STRINGS},
                                "nodes": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "id": {"type": "string"},
                                            "label": {"type": "string"},
                                            "type": {"type": "string", "enum": ["start", "step", "decision", "end"]},
                                            "actor": {"type": "string"},
                                        },
                                        "required": ["id", "label", "type", "actor"],
                                        "additionalProperties": False,
                                    },
                                },
                                "edges": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {"from": {"type": "string"}, "to": {"type": "string"}, "label": {"type": "string"}},
                                        "required": ["from", "to", "label"],
                                        "additionalProperties": False,
                                    },
                                },
                            },
                            "required": ["kind", "text", "items", "caption", "columns", "rows", "nodes", "edges"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["heading", "blocks"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["title", "summary", "sections"],
    "additionalProperties": False,
}

access = project_access(MODULE)

# One saved BRD per account and intake.
brds = db["brds"]
# Room for flow diagrams, which are kept in the HTML as SVG images.
BRD_HTML_MAX = 1_500_000

INTAKE_FIELDS = (
    "problem", "named_user", "business_owner", "gcom_objective",
    "tier", "research_cap_usd", "voice_fields", "status", "created_at", "updated_at", "submitted_at",
)


# ---------- Models ----------
class BrdSection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    heading: str = Field(min_length=1, max_length=200)
    content: str = Field(default="", max_length=8000)


class BrdOutline(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=200)
    sections: list[BrdSection] = Field(min_length=1, max_length=20)


class FlowNode(BaseModel):
    id: str = Field(min_length=1, max_length=40)
    label: str = Field(min_length=1, max_length=120)
    type: Literal["start", "step", "decision", "end"] = "step"
    actor: str = Field(default="", max_length=80)


class FlowEdge(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    source: str = Field(alias="from", max_length=40)
    to: str = Field(max_length=40)
    label: str = Field(default="", max_length=60)


class BrdBlock(BaseModel):
    """One piece of a BRD section, in reading order. Fields a kind does not use are empty."""
    kind: Literal["paragraph", "bullets", "subheading", "table", "flow"]
    text: str = Field(default="", max_length=4000)
    items: list[str] = Field(default_factory=list, max_length=40)
    caption: str = Field(default="", max_length=200)
    columns: list[str] = Field(default_factory=list, max_length=8)
    rows: list[list[str]] = Field(default_factory=list, max_length=80)
    nodes: list[FlowNode] = Field(default_factory=list, max_length=30)
    edges: list[FlowEdge] = Field(default_factory=list, max_length=60)

    @model_validator(mode="after")
    def _tidy(self) -> "BrdBlock":
        # Every row gets exactly one cell per column, so the table always renders whole.
        if self.kind == "table" and self.columns:
            n = len(self.columns)
            self.rows = [(r + [""] * n)[:n] for r in self.rows if any(c.strip() for c in r)]
        # A flow keeps only links between steps it has, so the diagram always draws.
        if self.kind == "flow":
            ids = {n.id for n in self.nodes}
            self.edges = [e for e in self.edges if e.source in ids and e.to in ids]
        return self


class BrdDocSection(BaseModel):
    heading: str = Field(min_length=1, max_length=200)
    blocks: list[BrdBlock] = Field(default_factory=list, max_length=40)


class BrdDocument(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    summary: str = Field(default="", max_length=2000)
    sections: list[BrdDocSection] = Field(min_length=1, max_length=20)


class BrdData(BaseModel):
    user_id: str
    intake_id: str
    intake: dict[str, Any]


class OutlineOut(BaseModel):
    intake_id: str
    outline: BrdOutline
    model: str
    generated_at: datetime


class DocumentOut(BaseModel):
    intake_id: str
    document: BrdDocument
    model: str
    generated_at: datetime


# ---------- Helpers ----------
def _intake_data(doc: dict) -> dict[str, Any]:
    data = {k: doc.get(k) for k in INTAKE_FIELDS}
    for key in ("created_at", "updated_at", "submitted_at"):
        if isinstance(data.get(key), datetime):
            data[key] = data[key].isoformat()
    return data


def _model() -> str:
    return claude_client.default_model()


async def _ask_model(system: str, user_text: str, schema: dict, max_tokens: int = 16000) -> str:
    """Asks Claude for a JSON answer in the BRD shape and returns its text."""
    return await claude_client.ask_json(system, user_text, schema, who=WHO, model=_model(), effort=MODEL_EFFORT, max_tokens=max_tokens)


def _parse_outline(text: str, model: type[BaseModel] = BrdOutline) -> Any:
    """Read the JSON object from the model's answer, allowing code fences around it."""
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.DOTALL)
    candidate = fenced.group(1) if fenced else text[text.find("{"): text.rfind("}") + 1]
    try:
        return model.model_validate(json.loads(candidate))
    except (ValueError, json.JSONDecodeError) as exc:
        logger.error("gact.brd.outline_unparsable")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The BRD writer's answer could not be read. Please try again.") from exc


FLOW_SECTION = "User flow and system design"


def _with_flow_section(outline: BrdOutline) -> BrdOutline:
    """Screens are designed from the flow and system design section, so every BRD has one."""
    if any(re.search(r"flow|system design", s.heading, re.I) for s in outline.sections):
        return outline
    sections = list(outline.sections)
    section = BrdSection(heading=FLOW_SECTION, content="Main user flow diagram, flow steps, screens needed, roles, data and system components.")
    # After the business requirements when there are some, otherwise before the last section.
    idx = next((i + 1 for i, s in enumerate(sections) if re.search(r"requirement", s.heading, re.I)), max(len(sections) - 1, 1))
    sections.insert(idx, section)
    return BrdOutline(title=outline.title, sections=sections[:20])


OUTLINE_SYSTEM = (
    "You are a business analyst at GREEN DigitALL writing a Business Requirements Document (BRD) outline "
    "for the GACT short track. Use only the intake facts given. Do not invent figures, names or dates. "
    'Reply with only a JSON object: {"title": string, "sections": [{"heading": string, "content": string}]}. '
    "Use 7 to 11 sections, such as Problem statement, Business objectives, Stakeholders and named users, Scope, "
    "Business requirements, User flow and system design, Assumptions and constraints, Risks, Success measures, Open items. "
    f"Always include a section headed exactly '{FLOW_SECTION}', placed after the business requirements: it covers the main "
    "user flow, the screens needed, roles, data and system components, and the screens are designed from it. "
    "Each content is one short paragraph."
)

DOCUMENT_SYSTEM = (
    "You are a business analyst at GREEN DigitALL writing a full Business Requirements Document (BRD) for the GACT "
    "Express (short) track, in the GREEN house style (GTD). Write it from the approved outline and the intake facts.\n\n"
    "Content rules:\n"
    "- Keep every approved section heading, in the same order. Do not number headings; numbering is added for you.\n"
    "- Use only the intake facts and the outline. Never invent figures, names, dates or systems; write 'To be confirmed' instead.\n"
    "- Plain British English: short, direct sentences, active voice, no marketing words, no markdown or emoji. "
    "Write 'per cent', not '%'. Spell out who does what.\n\n"
    "Shape: the document is a list of sections, each a list of blocks in reading order. Block kinds:\n"
    "- paragraph: one paragraph in text.\n"
    "- bullets: a short list in items (use for assumptions, constraints, dependencies and open items).\n"
    "- subheading: a sub-section title in text, without a number.\n"
    "- table: caption (a short title without the word 'Table' or a number), columns (2 to 6 headers) and rows. "
    "Do not add a serial-number column; one is added for you. Keep each cell under 30 words.\n"
    "Leave the fields a block does not use empty.\n\n"
    "Open each section with one or two short paragraphs, then use tables wherever several items share the same fields, "
    "as GREEN documents do. Use these tables where the section fits them:\n"
    "- Stakeholders and named users: Role, Who, Responsibility.\n"
    "- Scope: Area, In scope, Out of scope.\n"
    "- Business requirements: ID, Requirement, Priority, Acceptance. IDs are BR-<three-letter area>-001 and up; "
    "Priority is M, S or C (must, should, could); Acceptance is one Given, when, then sentence a tester can check.\n"
    "- Risks: Risk, Likelihood, Impact, Mitigation, Owner.\n"
    "- Success measures: Measure, Baseline, Target, By when.\n"
    "- Costs or caps, if the intake gives them: Item, Amount, Basis.\n\n"
    "summary is one paragraph for the top of the document: what the BRD is, the problem and product it covers, "
    "who owns it, and that it is a draft for review and approval.\n\n"
    f"The section '{FLOW_SECTION}' is required; screens are generated from it, so make it complete and consistent:\n"
    "1. subheading 'Main user flow', a short paragraph, then a flow block: caption (for example 'Main user flow'), "
    "nodes and edges. 6 to 16 nodes: exactly one start and at least one end; steps are short verb phrases "
    "('Record inspection', 'Submit report'); decisions are questions ('Report complete?') with edges labelled Yes and No; "
    "every node has its actor (the role doing it, or 'System'); node ids are short (n1, n2...); every node is reachable. "
    "Add a second flow only if the intake clearly has a separate review, approval or back-office journey.\n"
    "2. A table 'Flow steps': Step, Actor, What happens, Screen. One row per step or decision, in flow order; "
    "Screen names the screen where it happens, or 'None (system)'.\n"
    "3. subheading 'Screens', then a table 'Screens needed': Screen, Purpose, Used by, Main actions, Data shown. "
    "Every screen named in Flow steps appears here with the same name; include sign in and a home screen.\n"
    "4. subheading 'Roles and permissions', then a table: Role, Can, Cannot.\n"
    "5. subheading 'Data', then a table 'Data entities': Entity, Key fields, Created by, Kept for.\n"
    "6. subheading 'System components and integrations', then a table: Component, Responsibility, Interfaces. "
    "Write 'To be confirmed' where the intake does not say.\n"
    "For blocks that are not flows, leave nodes and edges empty; for flows, leave columns and rows empty."
)


def _intake_brief(data: dict[str, Any]) -> str:
    return json.dumps({k: data.get(k) for k in ("problem", "named_user", "business_owner", "gcom_objective", "tier", "research_cap_usd")}, ensure_ascii=False, indent=2)


# ---------- Routes ----------
@router.get("/{intake_id}/data", response_model=BrdData, summary="Intake data for this user id and intake id")
async def get_brd_data(intake_id: str, acc: dict = Depends(access)):
    doc = await _get_owned(acc, intake_id)
    return BrdData(user_id=acc["_id"], intake_id=intake_id, intake=_intake_data(doc))


@router.post("/{intake_id}/outline", response_model=OutlineOut, summary="The AI drafts the BRD outline from the intake")
async def generate_outline(intake_id: str, acc: dict = Depends(access)):
    doc = await _get_owned(acc, intake_id)
    text = await _ask_model(OUTLINE_SYSTEM, f"Intake facts:\n{_intake_brief(_intake_data(doc))}", OUTLINE_JSON_SCHEMA)
    outline = _parse_outline(text)
    logger.info("gact.brd.outline: intake=%s account=%s", intake_id, acc["_id"])
    return OutlineOut(intake_id=intake_id, outline=outline, model=_model(), generated_at=datetime.now(timezone.utc))


@router.post("/{intake_id}/document", response_model=DocumentOut, summary="The AI writes the full BRD from the approved outline")
async def generate_document(intake_id: str, outline: BrdOutline, acc: dict = Depends(access)):
    doc = await _get_owned(acc, intake_id)
    outline = _with_flow_section(outline)
    prompt = (
        f"Intake facts:\n{_intake_brief(_intake_data(doc))}\n\n"
        f"Approved outline:\n{outline.model_dump_json(indent=2)}"
    )
    text = await _ask_model(DOCUMENT_SYSTEM, prompt, DOCUMENT_JSON_SCHEMA, max_tokens=32000)
    document = _parse_outline(text, BrdDocument)
    logger.info("gact.brd.document: intake=%s account=%s", intake_id, acc["_id"])
    return DocumentOut(intake_id=intake_id, document=document, model=_model(), generated_at=datetime.now(timezone.utc))


class SavedBrdIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    html: str = Field(min_length=1, max_length=BRD_HTML_MAX, description="The BRD as editor HTML")
    source: Optional[str] = Field(default=None, pattern="^(ai|manual)$", description="ai when written from the outline, manual when typed")


class SavedBrdOut(BaseModel):
    intake_id: str
    html: str
    source: Optional[str] = None
    updated_at: datetime


def _brd_id(acc: dict, intake_id: str) -> str:
    return f"{acc['_id']}:{intake_id}"


@router.get("/{intake_id}", response_model=SavedBrdOut, summary="The BRD saved for this intake")
async def get_saved_brd(intake_id: str, acc: dict = Depends(access)):
    await _get_owned(acc, intake_id)
    doc = await _db(brds.find_one({"_id": _brd_id(acc, intake_id)}))
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No BRD saved for this intake yet.")
    return SavedBrdOut(intake_id=intake_id, html=doc["html"], source=doc.get("source"), updated_at=doc["updated_at"])


@router.put("/{intake_id}", response_model=SavedBrdOut, summary="Save the BRD from the editor")
async def save_brd(intake_id: str, body: SavedBrdIn, acc: dict = Depends(access)):
    await _get_owned(acc, intake_id)
    now = datetime.now(timezone.utc)
    await _db(brds.update_one(
        {"_id": _brd_id(acc, intake_id)},
        {"$set": {"account_id": acc["_id"], "intake_id": intake_id, "html": body.html, "source": body.source, "updated_at": now},
         "$setOnInsert": {"created_at": now}},
        upsert=True,
    ))
    logger.info("gact.brd.saved: intake=%s account=%s", intake_id, acc["_id"])
    return SavedBrdOut(intake_id=intake_id, html=body.html, source=body.source, updated_at=now)
