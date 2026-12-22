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
import os
import re
from datetime import datetime, timezone
from typing import Any, Literal, Optional

import anthropic
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, model_validator

from api.gact_auth import require_module
from api.gact_intake import MODULE, _get_owned
from api.gact_db import db
from api.gact_intake import _db

logger = logging.getLogger(__name__)
router = APIRouter()

DEFAULT_MODEL = "claude-opus-5-5"
MODEL_EFFORT = "medium"
MODEL_TIMEOUT_SECONDS = 300
# If Claude declines a request, the API re-runs it on a fallback model it picks by refusal category.
FALLBACK_BETA = "server-side-fallback-2026-07-01"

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
                                "kind": {"type": "string", "enum": ["paragraph", "bullets", "subheading", "table"]},
                                "text": {"type": "string"},
                                "items": _STRINGS,
                                "caption": {"type": "string"},
                                "columns": _STRINGS,
                                "rows": {"type": "array", "items": _STRINGS},
                            },
                            "required": ["kind", "text", "items", "caption", "columns", "rows"],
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

_client: Optional[anthropic.AsyncAnthropic] = None

access = require_module(MODULE)

# One saved BRD per account and intake.
brds = db["brds"]
BRD_HTML_MAX = 200_000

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


class BrdBlock(BaseModel):
    """One piece of a BRD section, in reading order. Fields a kind does not use are empty."""
    kind: Literal["paragraph", "bullets", "subheading", "table"]
    text: str = Field(default="", max_length=4000)
    items: list[str] = Field(default_factory=list, max_length=40)
    caption: str = Field(default="", max_length=200)
    columns: list[str] = Field(default_factory=list, max_length=8)
    rows: list[list[str]] = Field(default_factory=list, max_length=80)

    @model_validator(mode="after")
    def _even_rows(self) -> "BrdBlock":
        # Every row gets exactly one cell per column, so the table always renders whole.
        if self.kind == "table" and self.columns:
            n = len(self.columns)
            self.rows = [(r + [""] * n)[:n] for r in self.rows if any(c.strip() for c in r)]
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
    return os.getenv("ANTHROPIC_MODEL") or DEFAULT_MODEL


def _get_client() -> anthropic.AsyncAnthropic:
    global _client
    if _client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "The BRD writer is not configured. Ask your administrator to set ANTHROPIC_API_KEY.")
        # The SDK retries rate limits, overloads and server errors itself (max_retries).
        _client = anthropic.AsyncAnthropic(timeout=MODEL_TIMEOUT_SECONDS, max_retries=2)
    return _client


def _model_error(exc: anthropic.APIError) -> HTTPException:
    """A message the person can act on, without exposing provider details."""
    if isinstance(exc, anthropic.APIConnectionError):  # also covers timeouts
        message = "The BRD writer could not be reached. Please try again."
    elif isinstance(exc, anthropic.PaymentRequiredError):
        message = "The AI account has no credits left. Ask your administrator to add credits, then try again."
    elif isinstance(exc, anthropic.AuthenticationError):
        message = "The AI key is not valid. Ask your administrator to check ANTHROPIC_API_KEY."
    elif isinstance(exc, anthropic.PermissionDeniedError):
        message = "The AI key is not allowed to use this model. Ask your administrator to check ANTHROPIC_API_KEY."
    elif isinstance(exc, anthropic.NotFoundError):
        message = "The AI model is not available. Ask your administrator to check ANTHROPIC_MODEL."
    elif isinstance(exc, anthropic.RateLimitError):
        message = "The AI is busy right now. Wait a minute and try again."
    elif isinstance(exc, anthropic.OverloadedError):
        message = "The AI service is overloaded right now. Please try again in a few minutes."
    elif isinstance(exc, anthropic.InternalServerError):
        message = "The AI service is having problems. Please try again in a few minutes."
    else:
        message = "The BRD writer returned an error. Please try again."
    status_code = getattr(exc, "status_code", None)
    logger.error("gact.brd.model_error: %s status=%s type=%s request_id=%s", type(exc).__name__, status_code,
                 getattr(exc, "type", None), getattr(exc, "request_id", None))
    return HTTPException(status.HTTP_502_BAD_GATEWAY, message)


async def _ask_model(system: str, user_text: str, schema: dict, max_tokens: int = 16000) -> str:
    """Asks Claude for a JSON answer in the BRD shape and returns its text."""
    client = _get_client()
    try:
        # Streamed so long answers do not hit HTTP timeouts; the SDK builds the whole message.
        async with client.beta.messages.stream(
            model=_model(),
            max_tokens=max_tokens,
            system=system,
            messages=[{"role": "user", "content": user_text}],
            output_config={"effort": MODEL_EFFORT, "format": {"type": "json_schema", "schema": schema}},
            betas=[FALLBACK_BETA],
            fallbacks="default",
        ) as stream:
            message = await stream.get_final_message()
    except anthropic.APIError as exc:
        raise _model_error(exc) from exc

    if message.stop_reason == "refusal":
        category = getattr(getattr(message, "stop_details", None), "category", None)
        logger.warning("gact.brd.model_refused: category=%s", category)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The BRD writer declined this request. Check the intake text and try again.")
    if message.stop_reason == "max_tokens":
        logger.error("gact.brd.model_truncated: max_tokens=%s", max_tokens)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The BRD was too long to finish in one go. Try fewer or shorter sections.")
    text = "".join(block.text for block in message.content if block.type == "text")
    if not text.strip():
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The BRD writer returned an empty answer. Please try again.")
    return text


def _parse_outline(text: str, model: type[BaseModel] = BrdOutline) -> Any:
    """Read the JSON object from the model's answer, allowing code fences around it."""
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.DOTALL)
    candidate = fenced.group(1) if fenced else text[text.find("{"): text.rfind("}") + 1]
    try:
        return model.model_validate(json.loads(candidate))
    except (ValueError, json.JSONDecodeError) as exc:
        logger.error("gact.brd.outline_unparsable")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The BRD writer's answer could not be read. Please try again.") from exc


OUTLINE_SYSTEM = (
    "You are a business analyst at GREEN Digital writing a Business Requirements Document (BRD) outline "
    "for the GACT short track. Use only the intake facts given. Do not invent figures, names or dates. "
    'Reply with only a JSON object: {"title": string, "sections": [{"heading": string, "content": string}]}. '
    "Use 6 to 10 sections, such as Problem statement, Business objectives, Named users, Scope, "
    "Assumptions, Risks, Success measures. Each content is one short paragraph."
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
    "who owns it, and that it is a draft for review and approval."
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
