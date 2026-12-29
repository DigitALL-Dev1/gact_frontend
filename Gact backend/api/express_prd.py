"""Express (short track) PRD API: a Product Requirements Document written from the saved BRD and its screens.

Routes, all under /api/gact/prd and all for the signed-in account only:
  POST /{intake_id}/outline    Claude drafts the PRD outline from the saved BRD and the screens
  POST /{intake_id}/document   Claude writes the PRD from the reviewed outline, sent as server-sent events while it writes
  GET  /{intake_id}            the saved PRD (404 when none is saved yet)
  PUT  /{intake_id}            save the PRD from the editor

Claude writes the text and the requirements. The parts that must be exact are made here from the stored data: a figure for
every screen, the screen inventory, unique requirement ids and the traceability table.
"""
import hashlib
import json
import logging
import re
from datetime import datetime, timezone
from typing import Annotated, Any, AsyncIterator, Literal, Optional, Union

import anthropic
import jiter
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, model_validator

from api import claude_client, sse
from api.express_brd import OUTLINE_JSON_SCHEMA, BrdOutline, BrdSection, OutlineOut, _parse_outline
from api.express_screens import _bases, _load_brd, _load_set, _obj, _requirement_ids, _set_id, _utc, _wire
from api.gact_db import db
from api.gact_intake import MODULE, _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access(MODULE)

WHO = "The PRD writer"
# Room for one figure per screen, kept in the HTML as images.
PRD_HTML_MAX = 6_000_000

# One saved PRD per account and intake.
prds = db["prds"]


# ---------- The document ----------
class ParagraphBlock(BaseModel):
    kind: Literal["paragraph"] = "paragraph"
    text: str = Field(min_length=1, max_length=4000)


class BulletsBlock(BaseModel):
    kind: Literal["bullets"] = "bullets"
    items: list[str] = Field(min_length=1, max_length=40)


class SubheadingBlock(BaseModel):
    kind: Literal["subheading"] = "subheading"
    text: str = Field(min_length=1, max_length=200)


class TableBlock(BaseModel):
    kind: Literal["table"] = "table"
    caption: str = Field(max_length=200)
    columns: list[str] = Field(min_length=1, max_length=8)
    rows: list[list[str]] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def _even_rows(self) -> "TableBlock":
        n = len(self.columns)
        self.rows = [(r + [""] * n)[:n] for r in self.rows]
        return self


class ScreenBlock(BaseModel):
    """A figure of one screen. figure is the id of the drawing to show: the desktop version when there is one."""
    kind: Literal["screen"] = "screen"
    id: str
    caption: str = Field(max_length=400)
    text: str = Field(default="", max_length=2000)
    figure: str = ""
    code: str = ""
    name: str = ""
    refs: list[str] = Field(default_factory=list)


class RequirementBlock(BaseModel):
    kind: Literal["requirement"] = "requirement"
    id: str = Field(max_length=40)
    priority: Literal["M", "S", "C"]
    sources: list[str]
    text: str = Field(min_length=1, max_length=2000)
    acceptance: str = Field(max_length=2000)
    screens: list[str]


Block = Annotated[Union[ParagraphBlock, BulletsBlock, SubheadingBlock, TableBlock, ScreenBlock, RequirementBlock], Field(discriminator="kind")]
_block = TypeAdapter(Block)


class PrdSection(BaseModel):
    heading: str
    blocks: list[Block]


class PrdDocument(BaseModel):
    title: str
    summary: str
    sections: list[PrdSection]


_TEXT, _TEXTS = {"type": "string"}, {"type": "array", "items": {"type": "string"}}


def _kind(name: str, **fields: Any) -> dict[str, Any]:
    return _obj({"kind": {"type": "string", "enum": [name]}, **fields})


DOCUMENT_JSON_SCHEMA = _obj({
    "title": _TEXT,
    "summary": _TEXT,
    "sections": {"type": "array", "items": _obj({
        "heading": _TEXT,
        "blocks": {"type": "array", "items": {"anyOf": [
            _kind("paragraph", text=_TEXT),
            _kind("bullets", items=_TEXTS),
            _kind("subheading", text=_TEXT),
            _kind("table", caption=_TEXT, columns=_TEXTS, rows={"type": "array", "items": _TEXTS}),
            _kind("screen", id=_TEXT, caption=_TEXT, text=_TEXT),
            _kind("requirement", id=_TEXT, priority={"type": "string", "enum": ["M", "S", "C"]}, sources=_TEXTS, text=_TEXT, acceptance=_TEXT, screens=_TEXTS),
        ]}},
    })},
})


# ---------- Sections every PRD has ----------
# In document order: heading, how to recognise it, and what it covers.
CORE_SECTIONS = (
    ("Screen inventory", r"inventory|list of screens|screen list", "Every screen, what it is for, the BRD requirements it serves and its devices."),
    ("Screen designs", r"screen designs?\b", "A figure of every screen with what it does and the rules behind it."),
    ("Functional requirements", r"(?<!non-)(?<!non )(?<!non)functional requirement", "Numbered requirements by area, each with a priority, its BRD source and a Given, when, then acceptance condition."),
    ("Acceptance and traceability", r"traceab|acceptance", "What must be true for the product to be accepted, and the trace from BRD requirement to functional requirement and screen."),
)
INVENTORY, DESIGNS, FUNCTIONAL, TRACE = range(4)


def _is(section: int, heading: str) -> bool:
    return bool(re.search(CORE_SECTIONS[section][1], heading, re.I))


def _with_core_sections(outline: BrdOutline) -> BrdOutline:
    """Adds any of the sections above that the reviewed outline is missing, in their usual place."""
    sections = list(outline.sections)
    after = min(1, len(sections))
    for i, (heading, _, content) in enumerate(CORE_SECTIONS):
        at = next((n for n, s in enumerate(sections) if _is(i, s.heading)), None)
        if at is None:
            if i == TRACE:
                after = next((n for n, s in enumerate(sections) if re.search(r"open (item|question|point)", s.heading, re.I)), len(sections))
            sections.insert(after, BrdSection(heading=heading, content=content))
            at = after
        after = at + 1
    # Built without checks: a full outline plus these may pass the outline's own limit.
    return BrdOutline.model_construct(title=outline.title, sections=sections)


# ---------- Reading the inputs ----------
def _figures(screens: list[dict]) -> dict[str, dict]:
    """For each planned screen, the drawing the PRD shows: the desktop one, or the phone one when that is all there is."""
    desktop = {s["version_of"]: s for s in screens if s.get("version_of") and s["elements"]}
    out = {s["id"]: desktop.get(s["id"], s) for s in _bases(screens)}
    return {k: v for k, v in out.items() if v["elements"]}


async def _inputs(acc: dict, intake_id: str) -> tuple[str, dict]:
    """The BRD text and the screen set, or an error that says what to do first."""
    text = await _load_brd(acc, intake_id)
    try:
        doc = await _load_set(acc, intake_id)
    except HTTPException as exc:
        if exc.status_code != status.HTTP_404_NOT_FOUND:
            raise
        doc = None
    if not doc or not _figures(doc["screens"]):
        raise HTTPException(status.HTTP_409_CONFLICT, "Generate the screens first. The PRD is written from the BRD and its screens.")
    return text, doc


def _basis(text: str, doc: dict) -> str:
    """A fingerprint of what the PRD was written from, to tell when it is out of date."""
    parts = [text, *(f"{s['id']}|{s['name']}|{s['revision']}|{len(s['elements'])}" for s in doc["screens"])]
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def _screens_view(doc: dict, with_blocks: bool) -> str:
    figures = _figures(doc["screens"])
    versions = {s["version_of"] for s in doc["screens"] if s.get("version_of")}
    parent = {s["id"]: s["version_of"] for s in doc["screens"] if s.get("version_of")}
    out = []
    for s in _bases(doc["screens"]):
        item = {k: s[k] for k in ("id", "code", "name", "purpose", "used_by", "actions", "data", "requirements")}
        item["links"] = [parent.get(l, l) for l in s["links"]]
        item["devices"] = _devices(s, versions)
        if with_blocks and s["id"] in figures:
            item["drawn"] = [_wire(e) for e in figures[s["id"]]["elements"]]
        out.append(item)
    return json.dumps(out, ensure_ascii=False)


def _devices(screen: dict, versions: set[str]) -> str:
    return "Desktop" if screen["device"] == "web" else "Phone and desktop" if screen["id"] in versions else "Phone"


# ---------- Prompts ----------
OUTLINE_SYSTEM = (
    "You are a product manager at GREEN DigitALL. From an approved Business Requirements Document (BRD) and the screens designed from it, "
    "you write the outline of the Product Requirements Document (PRD), for the GACT short track.\n\n"
    "Use 8 to 12 sections in this order:\n"
    "- Product overview: the product, its users, and roles and permissions.\n"
    "- Design system: how the screens look and behave.\n"
    "- Screen inventory, Screen designs, Functional requirements and Non-functional requirements, with exactly these headings.\n"
    "- Then only the ones the BRD gives a reason for: Data requirements, AI functions and evaluation, GIS requirements, Notifications, Integrations.\n"
    "- Acceptance and traceability, then Open items, with exactly these headings.\n\n"
    "content is one short paragraph saying what the section will cover for this product, naming its real areas, roles and screens. "
    "For Functional requirements, name the areas the requirements are grouped by. "
    "Use only what the BRD and the screens say; do not invent features, figures, names or dates. Do not number headings. "
    "title is the product's name followed by 'Product Requirements Document'."
)

DOCUMENT_SYSTEM = (
    "You are a product manager at GREEN DigitALL writing a full Product Requirements Document (PRD) for the GACT Express (short) track, in the "
    "GREEN house style (GTD). You turn each BRD requirement into functional requirements with acceptance conditions, and explain the screens that "
    "deliver them. The BRD, the screens and the reviewed outline are given.\n\n"
    "Content rules:\n"
    "- Keep every section heading of the outline, in the same order. Do not number headings, tables or figures; numbering is added for you.\n"
    "- Use only the BRD and the screens. Never invent figures, dates, systems or people; write 'To be confirmed' instead. "
    "Names and figures drawn on the screens are placeholders: never quote them as facts.\n"
    "- Plain British English: short, direct sentences, active voice, no marketing words, no markdown. Write 'per cent', not '%'. Spell out who does what.\n\n"
    "Each section is a list of blocks in reading order:\n"
    "- paragraph, bullets, subheading (a sub-section title).\n"
    "- table: caption (a short title without the word 'Table'), columns (2 to 6) and rows, with cells under 30 words. No serial-number column; one is added.\n"
    "- screen: a figure of one screen. id is the screen's id; caption says in one line what the screen shows, without repeating its name; text is one or two sentences on the rules "
    "behind it: what is checked, blocked or recorded, who may do it and what happens next. Only in Screen designs.\n"
    "- requirement: one functional requirement. Only in Functional requirements.\n\n"
    "What each section holds:\n"
    "- Product overview: two or three paragraphs, then a table 'Roles and permissions' with the columns Role, Can, Cannot.\n"
    "- Design system: short paragraphs on what the screens have in common: mobile first with a bottom menu on phones and a side menu on desktops, GREEN "
    "green for the one primary action on a screen, red only for actions that reject or remove, status badges by colour, labels above fields, and the "
    "GREEN DigitALL logo. Then a table of supported devices: Device, Layout, Navigation.\n"
    "- Screen inventory: one short paragraph only. The table is added for you.\n"
    "- Screen designs: one short paragraph, then for each group of related screens a subheading and its screen blocks. Every screen that has a drawing "
    "appears exactly once.\n"
    "- Functional requirements: a subheading for each area, then its requirement blocks. Cover every BRD requirement, splitting one that holds several "
    "behaviours, and cover the actions, checks and rules on the screens. id is FR-<the three-letter area of the BRD requirement>-<two digits>, unique "
    "in the document. priority is M, S or C, not higher than its source. sources are the BR ids it comes from. text starts with a verb and says what "
    "the product does. acceptance is one testable sentence: 'given ..., when ..., then ...'. screens are the ids of the screens where it can be seen, "
    "or empty for work behind the scenes.\n"
    "- Non-functional requirements: a table 'Targets' with the columns Area, Target, How it is measured, covering speed, availability, security, "
    "accessibility, audit, and offline use if the BRD needs it. Start a target the BRD does not give with 'Proposed:'.\n"
    "- Acceptance and traceability: the acceptance conditions for the whole product, as bullets. The traceability table is added for you.\n"
    "- Open items: a bullet for each decision or fact still needed, naming who can answer it when the BRD says so.\n\n"
    "summary is one paragraph for the top of the document: what the PRD is, the product and problem it covers, what it is based on, and that it is a "
    "draft for review and approval."
)


def _prompt(text: str, doc: dict, with_blocks: bool) -> str:
    return f"<product>{doc['product']}</product>\n\n<brd>\n{text}\n</brd>\n\n<screens>\n{_screens_view(doc, with_blocks)}\n</screens>"


# ---------- Finishing the document ----------
def _read_blocks(raw: Any) -> list[Any]:
    out = []
    for b in raw if isinstance(raw, list) else []:
        try:
            out.append(_block.validate_python(b))
        except ValidationError:
            logger.warning("gact.prd.block_skipped: kind=%s", b.get("kind") if isinstance(b, dict) else None)
    return out


def _finish(data: dict, doc: dict, known: list[str]) -> PrdDocument:
    """The document with exact references: figures, inventory, requirement ids and traceability come from the stored screens."""
    sections = [PrdSection(heading=str(s.get("heading") or "Section"), blocks=_read_blocks(s.get("blocks"))) for s in data.get("sections", []) if isinstance(s, dict)]
    if not any(s.blocks for s in sections):
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO} returned an empty document. Please try again.")
    bases = _bases(doc["screens"])
    by_id = {s["id"]: s for s in bases}
    base_of = {s["id"]: s.get("version_of") or s["id"] for s in doc["screens"]}
    figures = _figures(doc["screens"])

    # Requirements: unique ids, and references only to things that exist.
    used: set[str] = set()
    requirements: list[RequirementBlock] = []
    for s in sections:
        for b in s.blocks:
            if isinstance(b, RequirementBlock):
                m = re.fullmatch(r"FR-([A-Z]{2,5})-(\d{1,3})", b.id.strip().upper())
                area, n = (m.group(1), int(m.group(2))) if m else ("GEN", 1)
                while f"FR-{area}-{n:02d}" in used:
                    n += 1
                b.id = f"FR-{area}-{n:02d}"
                used.add(b.id)
                b.sources = [x for x in dict.fromkeys(b.sources) if not known or x in known]
                b.screens = [x for x in dict.fromkeys(base_of.get(x, x) for x in b.screens) if x in by_id]
                b.acceptance = b.acceptance.strip() or "To be confirmed"
                requirements.append(b)

    # Figures: every drawn screen once, with the BRD and PRD requirements it serves.
    shown: set[str] = set()

    def figure(b: ScreenBlock) -> ScreenBlock:
        s = by_id[b.id]
        b.figure, b.code, b.name = figures[b.id]["id"], s["code"], s["name"]
        b.refs = [*s["requirements"], *(r.id for r in requirements if b.id in r.screens)]
        shown.add(b.id)
        return b

    for s in sections:
        kept: list[Any] = []
        for b in s.blocks:
            if isinstance(b, ScreenBlock):
                b.id = base_of.get(b.id, b.id)
                if b.id not in figures or b.id in shown:
                    continue
                figure(b)
            kept.append(b)
        s.blocks = kept
    missing = [ScreenBlock(id=i, caption=by_id[i]["purpose"] or by_id[i]["name"]) for i in figures if i not in shown]
    designs = next((s for s in sections if _is(DESIGNS, s.heading)), sections[-1])
    designs.blocks += [figure(b) for b in missing]

    versions = {s["version_of"] for s in doc["screens"] if s.get("version_of")}
    inventory = next((s for s in sections if _is(INVENTORY, s.heading)), None)
    if inventory:
        inventory.blocks = [b for b in inventory.blocks if not isinstance(b, TableBlock)] + [TableBlock(
            caption="Screens and the requirements they serve", columns=["Screen", "Purpose", "Serves", "Devices"],
            rows=[[f"{s['code']} {s['name']}", s["purpose"], ", ".join(s["requirements"]) or "Every product", _devices(s, versions)] for s in bases])]

    trace = next((s for s in sections if _is(TRACE, s.heading)), None)
    if trace and known:
        rows = []
        for br in known:
            frs = [r for r in requirements if br in r.sources]
            on = {i for r in frs for i in r.screens} | {s["id"] for s in bases if br in s["requirements"]}
            rows.append([br, ", ".join(r.id for r in frs) or "None yet", ", ".join(f"{s['code']} {s['name']}" for s in bases if s["id"] in on) or "None"])
        trace.blocks.append(TableBlock(caption="Traceability from the BRD", columns=["BRD requirement", "Functional requirements", "Screens"], rows=rows))
    return PrdDocument(title=str(data.get("title") or "Product Requirements Document")[:200], summary=str(data.get("summary") or "")[:2000], sections=sections)


class _Progress:
    """The headings and blocks finished so far in a document whose JSON is still arriving."""
    def __init__(self) -> None:
        self.buf, self.read_to = "", 0
        self.titled = False
        self.sent: list[int] = []  # blocks already sent, for each section

    def feed(self, piece: str) -> list[tuple[str, dict]]:
        self.buf += piece
        if "}" not in piece and "[" not in piece and len(self.buf) - self.read_to < 200:
            return []  # nothing can have finished yet
        self.read_to = len(self.buf)
        try:
            data = jiter.from_json(self.buf.encode("utf-8"), partial_mode=True)
        except ValueError:
            return []
        out: list[tuple[str, dict]] = []
        sections = data.get("sections") or []
        if sections and not self.titled:
            self.titled = True
            out.append(("title", {"title": data.get("title", ""), "summary": data.get("summary", "")}))
        for i, s in enumerate(sections):
            if "blocks" not in s:
                continue  # the heading may still be growing
            if i == len(self.sent):
                self.sent.append(0)
                out.append(("section", {"index": i, "heading": s["heading"]}))
            ready = len(s["blocks"]) - (1 if i == len(sections) - 1 else 0)  # the last block is still being written
            if ready > self.sent[i]:
                out += [("block", {"section": i, "block": b.model_dump()}) for b in _read_blocks(s["blocks"][self.sent[i]:ready])]
                self.sent[i] = ready
        return out


# ---------- Routes ----------
@router.post("/{intake_id}/outline", response_model=OutlineOut, summary="Claude drafts the PRD outline from the BRD and screens")
async def generate_outline(intake_id: str, acc: dict = Depends(access)):
    text, doc = await _inputs(acc, intake_id)
    model = claude_client.default_model()
    answer = await claude_client.ask_json(OUTLINE_SYSTEM, _prompt(text, doc, with_blocks=False), OUTLINE_JSON_SCHEMA, who=WHO, model=model)
    outline = _with_core_sections(_parse_outline(answer))
    logger.info("gact.prd.outline: intake=%s account=%s sections=%s", intake_id, acc["_id"], len(outline.sections))
    return OutlineOut.model_construct(intake_id=intake_id, outline=outline, model=model, generated_at=datetime.now(timezone.utc))


async def _write(text: str, doc: dict, outline: BrdOutline, model: str) -> AsyncIterator[tuple[str, dict]]:
    """Events: start, title, then section and block as they are written, then done with the finished document, or error."""
    yield "start", {"model": model, "sections": len(outline.sections)}
    prompt = _prompt(text, doc, with_blocks=True) + (
        "\n\n<outline>\n" + json.dumps({"title": outline.title, "sections": [s.model_dump() for s in outline.sections]}, ensure_ascii=False) + "\n</outline>")
    try:
        progress, final = _Progress(), ""
        async for kind, piece in claude_client.stream_json(DOCUMENT_SYSTEM, prompt, DOCUMENT_JSON_SCHEMA, who=WHO, model=model, max_tokens=64000):
            if kind == "final":
                final = piece
                continue
            for item in progress.feed(piece):
                yield item
        document = _finish(json.loads(final), doc, _requirement_ids(text))
    except anthropic.APIError as exc:
        yield "error", {"message": claude_client.model_error(exc, WHO).detail}
        return
    except HTTPException as exc:
        yield "error", {"message": exc.detail}
        return
    except Exception:
        logger.exception("gact.prd.write_failed")
        yield "error", {"message": "The PRD could not be written. Please try again."}
        return
    yield "done", {"document": document.model_dump(), "model": model, "basis": _basis(text, doc)}


@router.post("/{intake_id}/document", summary="Claude writes the PRD from the reviewed outline, streamed as server-sent events",
             responses={200: {"content": {"text/event-stream": {}}}})
async def generate_document(intake_id: str, outline: BrdOutline, acc: dict = Depends(access)):
    text, doc = await _inputs(acc, intake_id)
    claude_client.get_client(WHO)  # a missing key is an ordinary error, not a broken stream
    logger.info("gact.prd.document: intake=%s account=%s", intake_id, acc["_id"])
    return sse.stream(_write(text, doc, _with_core_sections(outline), claude_client.default_model()))


class SavedPrdIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    html: str = Field(min_length=1, max_length=PRD_HTML_MAX, description="The PRD as editor HTML")
    source: Optional[Literal["ai", "manual"]] = None
    basis: Optional[str] = Field(default=None, max_length=64, description="From the done event, when a newly written PRD is saved")


class SavedPrdOut(BaseModel):
    intake_id: str
    html: str
    source: Optional[str] = None
    # True when the BRD or a screen changed after the AI wrote this PRD.
    outdated: bool
    updated_at: datetime


async def _saved(acc: dict, intake_id: str) -> SavedPrdOut:
    doc = await _db(prds.find_one({"_id": _set_id(acc, intake_id)}))
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No PRD saved for this intake yet.")
    outdated = False
    if doc.get("basis"):
        try:
            outdated = _basis(*await _inputs(acc, intake_id)) != doc["basis"]
        except HTTPException as exc:
            if exc.status_code != status.HTTP_409_CONFLICT:
                raise
            outdated = True  # the BRD or the screens are gone
    return SavedPrdOut(intake_id=intake_id, html=doc["html"], source=doc.get("source"), outdated=outdated, updated_at=_utc(doc["updated_at"]))


@router.get("/{intake_id}", response_model=SavedPrdOut, summary="The PRD saved for this intake")
async def get_saved_prd(intake_id: str, acc: dict = Depends(access)):
    await _get_owned(acc, intake_id)
    return await _saved(acc, intake_id)


@router.put("/{intake_id}", response_model=SavedPrdOut, summary="Save the PRD from the editor")
async def save_prd(intake_id: str, body: SavedPrdIn, acc: dict = Depends(access)):
    await _get_owned(acc, intake_id)
    now = datetime.now(timezone.utc)
    fields = {"account_id": acc["_id"], "intake_id": intake_id, "html": body.html, "source": body.source, "updated_at": now}
    if body.basis or body.source == "manual":
        fields["basis"] = body.basis  # an edit to an AI-written PRD keeps the basis it was written from
    await _db(prds.update_one({"_id": _set_id(acc, intake_id)}, {"$set": fields, "$setOnInsert": {"created_at": now}}, upsert=True))
    logger.info("gact.prd.saved: intake=%s account=%s", intake_id, acc["_id"])
    return await _saved(acc, intake_id)
