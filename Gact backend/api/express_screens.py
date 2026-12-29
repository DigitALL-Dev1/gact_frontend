"""Express (short track) screens API: screens planned from the saved BRD, then drawn by Claude as a stream.

Routes, all under /api/gact/screens and all for the signed-in account only:
  POST /{intake_id}/plan                  1. Claude reads the saved BRD, works out the screens it needs and stores them
  POST /{intake_id}/generate              2. Claude draws the screens; sent as server-sent events while it writes
  GET  /{intake_id}                       the stored screen set (404 when nothing is planned yet)
  PUT  /{intake_id}/list                  save the reviewed list: rename, add, remove, reorder
  POST /{intake_id}/items/{id}/change     Claude proposes a change to one screen; nothing is stored
  PUT  /{intake_id}/items/{id}            store a new revision of one screen (an accepted change or a restore)
  POST /{intake_id}/approve               the CEO approves the set

Every phone screen also gets a desktop version, unless a person turns it off in the list. It is stored as its own screen
(version_of names the phone screen), follows the phone screen's plan, and is drawn from the phone drawing so both match.

A screen is a list of building blocks (Element below) that the frontend draws in the GREEN style.
Configure with ANTHROPIC_API_KEY, and optionally ANTHROPIC_SCREEN_MODEL (default: the BRD writer's model).
"""
import asyncio
import hashlib
import json
import logging
import os
import re
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Annotated, Any, AsyncIterator, Literal, Optional, Union

import anthropic
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, model_validator

from api import claude_client
from api.gact_db import db
from api.gact_intake import MODULE, _db, _get_owned, project_access

logger = logging.getLogger(__name__)
router = APIRouter()
access = project_access(MODULE)

WHO = "The screen designer"
MAX_SCREENS = 24
DRAW_EFFORT = "medium"
MAX_BRD_CHARS = 200_000
MAX_REVISIONS = 30
# Screens drawn at the same time. The first one goes alone until it answers, so the others reuse its cached BRD.
PARALLEL = 3
KEEP_ALIVE_SECONDS = 15

# One screen set per account and intake.
screen_sets = db["screen_sets"]
brds = db["brds"]


def _model() -> str:
    return os.getenv("ANTHROPIC_SCREEN_MODEL") or claude_client.default_model()


# ---------- Building blocks ----------
Tone = Literal["neutral", "info", "success", "warning", "danger"]
Short = Annotated[str, Field(max_length=300)]


class _Block(BaseModel):
    model_config = ConfigDict(extra="ignore")


class HeaderEl(_Block):
    """The screen title at the top. Exactly one, first. back is true on screens reached from another screen."""
    t: Literal["header"]
    title: Short
    subtitle: Short
    back: bool


class SearchEl(_Block):
    """A search bar."""
    t: Literal["search"]
    placeholder: Short


class FiltersEl(_Block):
    """A row of filter chips; the first one is the selected one."""
    t: Literal["filters"]
    items: list[Short]


class Figure(_Block):
    label: Short
    value: Short


class StatsEl(_Block):
    """Two to four key figures."""
    t: Literal["stats"]
    items: list[Figure]


class ListRow(_Block):
    title: Short
    detail: Short
    status: Short
    tone: Tone


class ListEl(_Block):
    """A tappable list of records. status is a short badge, or empty."""
    t: Literal["list"]
    title: Short
    rows: list[ListRow]


class TableEl(_Block):
    """A data table, for web screens."""
    t: Literal["table"]
    title: Short
    columns: list[Short]
    rows: list[list[Short]]

    @model_validator(mode="after")
    def _even_rows(self) -> "TableEl":
        n = len(self.columns)
        self.rows = [(r + [""] * n)[:n] for r in self.rows]
        return self


class FormField(_Block):
    label: Short
    type: Literal["text", "password", "number", "date", "time", "select", "textarea", "checkbox"]
    value: Short
    required: bool


class FormEl(_Block):
    """Input fields. value is an example already typed in, or empty."""
    t: Literal["form"]
    title: Short
    fields: list[FormField]


class DetailEl(_Block):
    """Read-only facts about one record."""
    t: Literal["detail"]
    title: Short
    rows: list[Figure]


class StepsEl(_Block):
    """Progress through a process; current is the number of the step in hand, from 1."""
    t: Literal["steps"]
    items: list[Short]
    current: int


class MapEl(_Block):
    """A map with pins."""
    t: Literal["map"]
    title: Short
    pins: int


class ChartPoint(_Block):
    label: Short
    value: float


class ChartEl(_Block):
    """A small chart of 3 to 8 points."""
    t: Literal["chart"]
    title: Short
    kind: Literal["bar", "line"]
    points: list[ChartPoint]


class PhotoEl(_Block):
    """Photo or file attachments; count is how many are already added."""
    t: Literal["photo"]
    label: Short
    count: int


class VoiceEl(_Block):
    """Voice entry; sample is an example of what was said."""
    t: Literal["voice"]
    label: Short
    sample: Short


class BannerEl(_Block):
    """A notice to the person."""
    t: Literal["banner"]
    text: Short
    tone: Tone


class TextEl(_Block):
    """A short paragraph of plain text."""
    t: Literal["text"]
    text: Annotated[str, Field(max_length=1000)]


class Action(_Block):
    label: Short
    style: Literal["primary", "secondary", "danger"]


class ActionsEl(_Block):
    """Buttons. At most one is primary."""
    t: Literal["actions"]
    items: list[Action]


ELEMENT_TYPES = (HeaderEl, SearchEl, FiltersEl, StatsEl, ListEl, TableEl, FormEl, DetailEl, StepsEl, MapEl, ChartEl, PhotoEl, VoiceEl, BannerEl, TextEl, ActionsEl)
Element = Annotated[Union[ELEMENT_TYPES], Field(discriminator="t")]
_element = TypeAdapter(Element)


def _obj(props: dict[str, Any]) -> dict[str, Any]:
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def _enum(*values: str) -> dict[str, Any]:
    return {"type": "string", "enum": list(values)}


_STRING, _NUMBER, _FLAG = {"type": "string"}, {"type": "number"}, {"type": "boolean"}
_TONE = _enum("neutral", "info", "success", "warning", "danger")
# Claude answers in one block shape with optional fields, which _typed() turns into the typed blocks above.
# (One schema for each of the 16 types is more than structured outputs can compile.)
# Every item field is required on purpose: with optional ones Claude sometimes adds a stray field and ends the screen early.
_ITEM = _obj({
    "label": _STRING, "value": _STRING, "status": _STRING, "tone": _TONE,
    "input": _enum("text", "password", "number", "date", "time", "select", "textarea", "checkbox"), "required": _FLAG,
    "style": _enum("primary", "secondary", "danger"),
})
_BLOCK = {"type": "object", "required": ["t"], "additionalProperties": False, "properties": {
    "t": _enum(*(m.model_fields["t"].annotation.__args__[0] for m in ELEMENT_TYPES)),
    "title": _STRING, "text": _STRING, "tone": _TONE, "back": _FLAG, "number": _NUMBER, "chart": _enum("bar", "line"),
    "items": {"type": "array", "items": _ITEM},
    "columns": {"type": "array", "items": _STRING},
    "rows": {"type": "array", "items": {"type": "array", "items": _STRING}},
}}
_ELEMENTS = {"type": "array", "items": _BLOCK}


def _amount(value: str) -> float:
    m = re.search(r"-?\d+(?:\.\d+)?", value.replace(",", ""))
    return float(m.group()) if m else 0.0


def _typed(b: dict[str, Any]) -> dict[str, Any]:
    """One block as Claude writes it, as the typed block the app stores and draws."""
    t, title, text = b.get("t"), b.get("title", ""), b.get("text", "")
    items, number = b.get("items", []), int(b.get("number", 0))
    labels = [i["label"] for i in items]
    pairs = [{"label": i["label"], "value": i.get("value", "")} for i in items]
    fields: dict[str, Any] = {
        "header": lambda: {"title": title, "subtitle": text, "back": b.get("back", False)},
        "search": lambda: {"placeholder": text or title},
        "filters": lambda: {"items": labels},
        "stats": lambda: {"items": pairs},
        "list": lambda: {"title": title, "rows": [{"title": i["label"], "detail": i.get("value", ""), "status": i.get("status", ""), "tone": i.get("tone", "neutral")} for i in items]},
        "table": lambda: {"title": title, "columns": b.get("columns", []), "rows": b.get("rows", [])},
        "form": lambda: {"title": title, "fields": [{"label": i["label"], "type": i.get("input", "text"), "value": i.get("value", ""), "required": i.get("required", False)} for i in items]},
        "detail": lambda: {"title": title, "rows": pairs},
        "steps": lambda: {"items": labels, "current": max(1, min(number, len(labels)))},
        "map": lambda: {"title": title, "pins": max(0, min(number, 12))},
        "chart": lambda: {"title": title, "kind": b.get("chart", "bar"), "points": [{"label": i["label"], "value": _amount(i.get("value", ""))} for i in items]},
        "photo": lambda: {"label": title or text, "count": max(0, min(number, 12))},
        "voice": lambda: {"label": title, "sample": text},
        "banner": lambda: {"text": text or title, "tone": b.get("tone", "info")},
        "text": lambda: {"text": text or title},
        "actions": lambda: {"items": [{"label": i["label"], "style": i.get("style", "secondary")} for i in items]},
    }.get(t, dict)()
    return {"t": t, **fields}


def _wire(e: dict[str, Any]) -> dict[str, Any]:
    """The reverse of _typed(): a stored block in the shape Claude reads and writes."""
    t = e["t"]
    names = {"search": {"placeholder": "text"}, "header": {"subtitle": "text"}, "steps": {"current": "number"}, "map": {"pins": "number"},
             "chart": {"kind": "chart"}, "photo": {"label": "title", "count": "number"}, "voice": {"label": "title", "sample": "text"}}.get(t, {})
    out = {names.get(k, k): v for k, v in e.items() if k not in ("items", "fields", "points", "rows")}
    if t == "table":
        out["rows"] = e["rows"]
        return out
    inner = {"title": "label", "detail": "value"} if t == "list" else {"type": "input"} if t == "form" else {}
    items = e.get("items") or e.get("fields") or e.get("points") or e.get("rows")
    if items:
        blank = {"label": "", "value": "", "status": "", "tone": "neutral", "input": "text", "required": False, "style": "secondary"}
        out["items"] = [{**blank, **({"label": i} if isinstance(i, str) else {inner.get(k, k): f"{v:g}" if t == "chart" and k == "value" else v for k, v in i.items()})} for i in items]
    return out


_TEXTS = {"type": "array", "items": {"type": "string"}}
SCREEN_JSON_SCHEMA = _obj({"elements": _ELEMENTS})
CHANGE_JSON_SCHEMA = _obj({"elements": _ELEMENTS, "changes": _TEXTS, "not_done": {"type": "string"}})
PLAN_JSON_SCHEMA = _obj({
    "product": {"type": "string"},
    "screens": {"type": "array", "items": _obj({
        "id": {"type": "string"},
        "name": {"type": "string"},
        "purpose": {"type": "string"},
        "device": {"type": "string", "enum": ["phone", "web"]},
        "used_by": _TEXTS,
        "actions": _TEXTS,
        "data": _TEXTS,
        "requirements": _TEXTS,
        "links": _TEXTS,
        "nav_label": {"type": "string"},
        "show_nav": {"type": "boolean"},
    })},
})


# ---------- Stored shapes ----------
class ScreenInfo(BaseModel):
    """What a screen is for, as planned from the BRD and reviewed by a person."""
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)
    id: str = Field(default="", max_length=60)
    name: str = Field(min_length=1, max_length=100)
    purpose: str = Field(default="", max_length=600)
    device: Literal["phone", "web"] = "phone"
    used_by: list[Short] = Field(default_factory=list, max_length=20)
    actions: list[Short] = Field(default_factory=list, max_length=30)
    data: list[Short] = Field(default_factory=list, max_length=40)
    requirements: list[Short] = Field(default_factory=list, max_length=60)
    links: list[Short] = Field(default_factory=list, max_length=MAX_SCREENS)
    nav_label: str = Field(default="", max_length=30)
    show_nav: bool = True
    # For a phone screen: also make a desktop version of it.
    desktop: bool = True


class PlanAnswer(BaseModel):
    product: str = Field(min_length=1, max_length=200)
    screens: list[ScreenInfo] = Field(min_length=1)


class Revision(BaseModel):
    r: int
    note: str
    at: datetime
    elements: list[Element]


class ScreenOut(ScreenInfo):
    code: str
    # The phone screen this is the desktop version of, or empty.
    version_of: str = ""
    status: Literal["planned", "generated", "changed", "approved"]
    # True when the plan for this screen changed after it was drawn.
    outdated: bool = False
    revision: int = 0
    elements: list[Element] = []
    history: list[Revision] = []


class SetOut(BaseModel):
    intake_id: str
    product: str
    status: Literal["draft", "approved"]
    # True when the saved BRD is no longer the one the screens were planned from.
    brd_changed: bool
    # Requirement ids found in the BRD, and those no screen covers.
    requirements: list[str]
    uncovered: list[str]
    screens: list[ScreenOut]
    model: str
    updated_at: datetime


class ListIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    screens: list[ScreenInfo] = Field(min_length=1, max_length=MAX_SCREENS)


class GenerateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    screen_ids: Optional[list[str]] = Field(default=None, max_length=2 * MAX_SCREENS, description="Screens to draw; leave out for every screen not drawn yet or outdated")


class ChangeIn(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    instruction: str = Field(min_length=1, max_length=2000)


class ChangeOut(BaseModel):
    elements: list[Element]
    changes: list[str]
    not_done: str
    # The revision the change was made to; send it back when accepting.
    revision: int


class RevisionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    elements: list[Element] = Field(min_length=1, max_length=40)
    note: str = Field(min_length=1, max_length=1000)
    revision: int = Field(description="The revision this replaces, so two people cannot overwrite each other")


# ---------- Reading the BRD ----------
class _BrdText(HTMLParser):
    """The BRD as plain text: headings marked, table rows on one line, diagrams as their description."""
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.cell = False

    def handle_starttag(self, tag, attrs):
        if tag in ("h1", "h2", "h3"):
            self.out.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag == "tr":
            self.out.append("\n")
        elif tag in ("td", "th"):
            self.cell = True
            self.out.append("| ")
        elif tag == "li":
            self.out.append("\n- ")
        elif tag == "p" and not self.cell:
            self.out.append("\n")
        elif tag == "br":
            self.out.append(" ")
        elif tag == "img":
            self.out.append("\n" + (dict(attrs).get("alt") or ""))

    def handle_endtag(self, tag):
        if tag in ("td", "th"):
            self.cell = False
            self.out.append(" ")

    def handle_data(self, data):
        self.out.append(data)


def brd_text(html: str) -> str:
    p = _BrdText()
    p.feed(html)
    p.close()
    # The BRD page writes ids with non-breaking hyphens so they do not wrap; use plain ones here.
    text = "".join(p.out).replace("\u2011", "-").replace("\u00a0", " ")
    text = re.sub(r"- \n", "- ", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _requirement_ids(text: str) -> list[str]:
    return list(dict.fromkeys(re.findall(r"\bBR-[A-Z]{2,5}-\d{2,4}\b", text)))


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:50] or "screen"


# ---------- Storage ----------
def _set_id(acc: dict, intake_id: str) -> str:
    return f"{acc['_id']}:{intake_id}"


def _utc(value: datetime) -> datetime:
    # MongoDB returns times without a zone; they are UTC.
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


async def _load_brd(acc: dict, intake_id: str) -> str:
    """The saved BRD as text, or an error that says what to do."""
    await _get_owned(acc, intake_id)
    doc = await _db(brds.find_one({"_id": _set_id(acc, intake_id)}))
    text = brd_text(doc["html"]) if doc else ""
    if not text:
        raise HTTPException(status.HTTP_409_CONFLICT, "Write and save the BRD first. The screens are made from it.")
    if len(text) > MAX_BRD_CHARS:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "This BRD is too long to plan screens from. Shorten it and save it again.")
    return text


async def _load_set(acc: dict, intake_id: str) -> dict:
    await _get_owned(acc, intake_id)
    doc = await _db(screen_sets.find_one({"_id": _set_id(acc, intake_id)}))
    if not doc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No screens planned for this intake yet.")
    return doc


def _find(doc: dict, screen_id: str) -> dict:
    screen = next((s for s in doc["screens"] if s["id"] == screen_id), None)
    if not screen:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That screen is not in the set.")
    return screen


async def _out(acc: dict, doc: dict) -> SetOut:
    brd = await _db(brds.find_one({"_id": doc["_id"]}))
    covered = {r for s in doc["screens"] for r in s["requirements"]}
    screens = [{**s, "history": [{**h, "at": _utc(h["at"])} for h in s["history"]]} for s in doc["screens"]]
    return SetOut(
        intake_id=doc["intake_id"], product=doc["product"], status=doc["status"], model=doc["model"],
        brd_changed=not brd or _hash(brd_text(brd["html"])) != doc["brd_hash"],
        requirements=doc["requirements"], uncovered=[r for r in doc["requirements"] if r not in covered],
        screens=screens, updated_at=_utc(doc["updated_at"]),
    )


# The planned facts that change what is drawn; a screen drawn before one of these changed is outdated.
DRAWN_FROM = ("name", "purpose", "device", "used_by", "actions", "data")


def _bases(screens: list[dict]) -> list[dict]:
    """The planned screens, without the desktop versions made from them."""
    return [s for s in screens if not s.get("version_of")]


def _merge(infos: list[ScreenInfo], old: list[dict]) -> list[dict]:
    """The new list with its desktop versions, keeping what is already drawn for screens that stay, with unique ids and working links."""
    before = {s["id"]: s for s in _bases(old)}
    versions = {s["version_of"]: s for s in old if s.get("version_of")}
    parent = {s["id"]: s["version_of"] for s in versions.values()}
    used: set[str] = set()
    renamed: dict[str, str] = {}

    def unique(base: str) -> str:
        sid, n = base, 2
        while sid in used:
            sid, n = f"{base}-{n}", n + 1
        used.add(sid)
        return sid

    def entry(plan: dict, prev: Optional[dict], code: str, version_of: str) -> dict:
        drawn = bool(prev and prev["elements"])
        changed = drawn and any(plan[k] != prev[k] for k in DRAWN_FROM)
        status_now = prev["status"] if drawn else "planned"
        if status_now == "approved":  # changing the list reopens an approved set
            status_now = "changed" if prev["revision"] > 1 else "generated"
        return {
            **plan, "code": code, "version_of": version_of, "status": status_now,
            "outdated": bool(drawn and (changed or prev.get("outdated"))),
            "revision": prev["revision"] if drawn else 0,
            "elements": prev["elements"] if drawn else [],
            "history": prev["history"] if drawn else [],
        }

    out: list[dict] = []
    for i, info in enumerate(infos[:MAX_SCREENS]):
        sid = unique(info.id if info.id in before else _slug(info.id or info.name))
        if info.id:
            renamed.setdefault(info.id, sid)
        out.append(entry({**info.model_dump(), "id": sid}, before.get(sid), f"P{i + 1:02d}", ""))

    desktop: dict[str, str] = {}
    for s in list(out):
        if s["device"] == "phone" and s["desktop"]:
            prev = versions.get(s["id"])
            desktop[s["id"]] = did = unique(prev["id"] if prev else f"{s['id']}-web")
            plan = {k: s[k] for k in ScreenInfo.model_fields} | {"id": did, "device": "web", "links": list(s["links"])}
            out.append(entry(plan, prev, f"{s['code']}D", s["id"]))

    for s in out:
        links = [renamed.get(l, l) for l in (parent.get(l, l) for l in s["links"])]
        if s["device"] == "web":  # desktop screens lead to desktop screens
            links = [desktop.get(l, l) for l in links]
        s["links"] = [l for l in dict.fromkeys(links) if l in used and l != s["id"]]
    return out


# ---------- Prompts ----------
PLAN_SYSTEM = (
    "You are a product designer at GREEN DigitALL. From an approved Business Requirements Document (BRD) you work out the "
    "complete set of screens the product needs, for the GACT short track.\n\n"
    "Rules:\n"
    "- When the BRD has a 'Screens needed' table, plan exactly those screens, in that order, keeping their names. Add a screen only "
    "when a flow step or a must requirement has no screen for it.\n"
    "- When the BRD has no such table, work the screens out from its user flow, roles, scope and requirements. Start with sign in and a home screen.\n"
    "- Use only what the BRD says. Do not invent features, roles, figures or systems.\n"
    f"- At most {MAX_SCREENS} screens.\n\n"
    "For each screen:\n"
    "- id: short lower-case words joined by hyphens, unique (for example 'inspection-form').\n"
    "- purpose: one sentence.\n"
    "- device: 'phone' for people working in the field or on the move, 'web' for people working at a desk (review, approval, management, "
    "administration, reports). A screen both use, such as sign in, takes the device of the main named user.\n"
    "- used_by: the roles that use it. actions: what they can do on it, as short verb phrases. data: the fields and information it shows or captures.\n"
    "- requirements: the BR ids from the BRD it helps to meet. Every requirement a person can see or act on belongs to at least one screen.\n"
    "- links: the ids of the screens a person can go to from here. Every screen except the first is reachable.\n"
    "- show_nav: false for sign in and for full-screen steps such as a confirmation; true otherwise.\n"
    "- nav_label: a one or two word menu label for the main screens, at most five for each device; empty for the others.\n\n"
    "product is the product's short name, 1 to 4 words, without 'BRD', 'Business Requirements Document' or a track or tier."
)

DRAW_RULES = (
    "You are a product designer at GREEN DigitALL. You design one screen at a time for a product, as an ordered list of building blocks "
    "that the app draws in the GREEN house style. The product's screen plan and its Business Requirements Document (BRD) follow.\n\n"
    "Design rules:\n"
    "- Start with one header, order the rest by what the person needs first, and always end with an actions block.\n"
    "- Go through the screen's planned actions and data one by one: each action has a button, field, filter, search or attachment block that "
    "does it, and each piece of data is shown or captured. Add nothing the BRD does not support.\n"
    "- Group long forms into two or three form blocks with titles.\n"
    "- Phone screens: 4 to 7 blocks, one column, short labels, no tables; lists have 3 to 5 rows. Web screens: 5 to 9 blocks; use tables of 5 to 7 rows and up to 6 columns.\n"
    "- One primary action for each screen. Use danger only for actions that reject or remove something.\n"
    "- Fill the screen with realistic sample content that fits the BRD, and keep it consistent with the other screens. GREEN works in Papua New "
    "Guinea: unless the BRD names another place, use Papua New Guinean places and people's names, and dates in the last two weeks. "
    "Sample names and figures are placeholders, so never present them as facts from the BRD.\n"
    "- Labels are plain British English in sentence case: buttons are verb phrases ('Submit report'), badges are one or two words.\n"
    "- Do not add a menu, tab bar or logo; the app adds those.\n"
    "- Leave out block fields that a block does not need. Items always have every field: leave the text empty, tone neutral, input text, "
    "required false and style secondary where they do not apply.\n\n"
    "Building blocks, and the fields each one uses:\n"
    "- header: title, text (optional subtitle), back (true on screens reached from another screen). Exactly one, first.\n"
    "- search: text (the placeholder).\n"
    "- filters: items (label); the first one is the selected one.\n"
    "- stats: 2 to 4 key figures; items (label, value).\n"
    "- list: a tappable list of records; title, items (label, value for the second line, status for a short badge, tone of the badge).\n"
    "- table: a data table, web only; title, columns, rows.\n"
    "- form: input fields; title, items (label, input for the field type, value for an example already filled in, required).\n"
    "- detail: read-only facts about one record; title, items (label, value).\n"
    "- steps: progress through a process; items (label), number (the step in hand, from 1).\n"
    "- map: title, number (how many pins).\n"
    "- chart: title, chart (bar or line), 3 to 8 items (label, value as a plain number).\n"
    "- photo: photo or file attachments; title, number (how many are already added).\n"
    "- voice: voice entry; title, text (an example of what was said).\n"
    "- banner: a notice; text, tone.\n"
    "- text: a short paragraph; text.\n"
    "- actions: buttons; items (label, style). At most one is primary."
)


def _plan_view(screens: list[dict]) -> str:
    """The planned screens for Claude. Desktop versions are left out: they follow their phone screen."""
    parent = {s["id"]: s["version_of"] for s in screens if s.get("version_of")}
    keys = [k for k in ScreenInfo.model_fields if k not in ("links", "desktop")]
    return json.dumps([{**{k: s[k] for k in keys}, "links": [parent.get(l, l) for l in s["links"]]} for s in _bases(screens)], ensure_ascii=False, indent=1)


def _draw_system(doc: dict, text: str) -> list[dict[str, Any]]:
    """The same for every screen in the set, so it is cached after the first one."""
    today = datetime.now(timezone.utc).strftime("%d %B %Y").lstrip("0")
    body = f"{DRAW_RULES}\n\nToday is {today}.\n\n<product>{doc['product']}</product>\n\n<screen_plan>\n{_plan_view(doc['screens'])}\n</screen_plan>\n\n<brd>\n{text}\n</brd>"
    return [{"type": "text", "text": body, "cache_control": {"type": "ephemeral"}}]


def _read_elements(raw: list[Any]) -> list[dict]:
    """The blocks the app can draw; a block that does not fit its shape is left out."""
    out = []
    for item in raw:
        try:
            out.append(_element.validate_python(_typed(item)).model_dump())
        except (ValidationError, KeyError, TypeError, AttributeError, ValueError):
            logger.warning("gact.screens.block_skipped: t=%s", item.get("t") if isinstance(item, dict) else None)
    return out


def _parse(text: str) -> dict:
    try:
        data = json.loads(text)
    except ValueError as exc:
        logger.error("gact.screens.unparsable")
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO}'s answer could not be read. Please try again.") from exc
    if "elements" in data:
        data["elements"] = _read_elements(data["elements"])
        if not data["elements"]:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO} returned an empty screen. Please try again.")
    return data


class ElementScanner:
    """Finds each finished block in {"elements": [ ... ]} while the JSON is still arriving."""
    def __init__(self) -> None:
        self.buf = ""
        self.pos = 0
        self.started = False
        self.depth = 0
        self.start = 0
        self.in_string = False
        self.escaped = False

    def feed(self, piece: str) -> list[dict]:
        self.buf += piece
        done: list[dict] = []
        while self.pos < len(self.buf):
            c = self.buf[self.pos]
            self.pos += 1
            if not self.started:
                self.started = c == "["
            elif self.in_string:
                if self.escaped:
                    self.escaped = False
                elif c == "\\":
                    self.escaped = True
                elif c == '"':
                    self.in_string = False
            elif c == '"':
                self.in_string = True
            elif c == "{":
                if self.depth == 0:
                    self.start = self.pos - 1
                self.depth += 1
            elif c == "}":
                self.depth -= 1
                if self.depth == 0:
                    try:
                        done.append(json.loads(self.buf[self.start: self.pos]))
                    except ValueError:
                        pass  # the finished screen is read again as a whole
        return done


# ---------- 1. Plan ----------
@router.post("/{intake_id}/plan", response_model=SetOut, summary="1. Claude plans the screens from the saved BRD and stores them")
async def plan_screens(intake_id: str, acc: dict = Depends(access)):
    text = await _load_brd(acc, intake_id)
    old = await _db(screen_sets.find_one({"_id": _set_id(acc, intake_id)}))
    prompt = f"<brd>\n{text}\n</brd>"
    if old:
        prompt += (
            f"\n\nThese screens were planned from an earlier version of the BRD:\n<earlier_plan>\n{_plan_view(old['screens'])}\n</earlier_plan>\n"
            "Return the full set the BRD needs now. Copy a screen unchanged, with the same id, when the BRD still needs it as it is; "
            "keep the id and update the rest when only its details changed; leave out screens the BRD no longer needs."
        )
    answer = await claude_client.ask_json(PLAN_SYSTEM, prompt, PLAN_JSON_SCHEMA, who=WHO, model=_model(), effort="medium", max_tokens=24000)
    try:
        plan = PlanAnswer.model_validate_json(answer)
    except ValidationError as exc:
        logger.error("gact.screens.plan_unreadable: %s", exc.error_count())
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{WHO}'s plan could not be read. Please try again.") from exc

    known = _requirement_ids(text)
    desktop_before = {s["id"]: s.get("desktop", True) for s in old["screens"]} if old else {}
    for s in plan.screens:
        s.requirements = [r for r in dict.fromkeys(s.requirements) if r in known]
        # Keep a person's choice not to have a desktop version.
        s.desktop = desktop_before.get(s.id, True)
    now = datetime.now(timezone.utc)
    fields = {
        "account_id": acc["_id"], "intake_id": intake_id, "product": plan.product, "status": "draft", "model": _model(),
        "brd_hash": _hash(text), "requirements": known, "screens": _merge(plan.screens, old["screens"] if old else []), "updated_at": now,
    }
    await _db(screen_sets.update_one({"_id": _set_id(acc, intake_id)}, {"$set": fields, "$setOnInsert": {"created_at": now}}, upsert=True))
    logger.info("gact.screens.planned: intake=%s account=%s screens=%s", intake_id, acc["_id"], len(fields["screens"]))
    return await _out(acc, await _load_set(acc, intake_id))


@router.get("/{intake_id}", response_model=SetOut, summary="The stored screen set for this intake")
async def get_screens(intake_id: str, acc: dict = Depends(access)):
    return await _out(acc, await _load_set(acc, intake_id))


@router.put("/{intake_id}/list", response_model=SetOut, summary="Save the reviewed screen list")
async def save_list(intake_id: str, body: ListIn, acc: dict = Depends(access)):
    doc = await _load_set(acc, intake_id)
    await _db(screen_sets.update_one({"_id": doc["_id"]}, {"$set": {
        "screens": _merge(body.screens, doc["screens"]), "status": "draft", "updated_at": datetime.now(timezone.utc)}}))
    return await _out(acc, await _load_set(acc, intake_id))


# ---------- 2. Generate, as a stream ----------
async def _store_revision(set_id: str, screen: dict, elements: list[dict], note: str, state: str, outdated: bool) -> int:
    """Stores the revision after the one in `screen`. 0 when the screen changed or was removed meanwhile."""
    now, rev = datetime.now(timezone.utc), screen["revision"] + 1
    history = [*screen["history"], {"r": rev, "note": note, "at": now, "elements": elements}][-MAX_REVISIONS:]
    # The history belongs to the matched revision, so nobody else's revision can be lost here.
    res = await _db(screen_sets.update_one(
        {"_id": set_id, "screens": {"$elemMatch": {"id": screen["id"], "revision": rev - 1}}},
        {"$set": {"screens.$.elements": elements, "screens.$.status": state, "screens.$.revision": rev, "screens.$.history": history,
                  "screens.$.outdated": outdated, "status": "draft", "updated_at": now}},
    ))
    return rev if res.matched_count == 1 else 0


def _event(name: str, data: dict) -> str:
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _draw_request(screen: dict, phone: list[dict]) -> str:
    if not screen.get("version_of"):
        return f"Design the screen with id '{screen['id']}': {screen['name']}. Device: {screen['device']}."
    ask = (
        f"Design the desktop version of the screen with id '{screen['version_of']}': {screen['name']}. Device: web. Follow the web screen rules, "
        "and make real use of the width: show records in tables instead of lists, and put details, forms, charts and maps side by side. "
        "Do not stretch the phone layout."
    )
    if phone:
        ask += (
            "\nIts phone version has these blocks. Keep the same purpose, actions, field names and sample records, and show more of them where a "
            f"desktop user benefits:\n{json.dumps([_wire(e) for e in phone], ensure_ascii=False)}"
        )
    return ask


async def _draw_all(doc: dict, text: str, todo: list[dict]) -> AsyncIterator[str]:
    """Events: start, then for each screen: screen_start, element (one per block), screen_done or screen_error; then done or failed."""
    queue: asyncio.Queue[Optional[tuple[str, dict]]] = asyncio.Queue()
    slots = asyncio.Semaphore(PARALLEL)
    primed = asyncio.Event()  # set once the first screen answers, when the BRD is in the cache
    fatal: list[str] = []
    counts = {"done": 0, "failed": 0}
    system = _draw_system(doc, text)
    drawn = {s["id"]: s["elements"] for s in doc["screens"]}
    finished = {s["id"]: asyncio.Event() for s in todo}

    async def draw(i: int, screen: dict) -> None:
        sid, phone = screen["id"], screen.get("version_of")
        if i > 0:
            await primed.wait()
        if phone in finished:  # the desktop version is made from the phone drawing, so let that finish first
            await finished[phone].wait()
        async with slots:
            if fatal:
                finished[sid].set()
                return
            queue.put_nowait(("screen_start", {"id": sid}))
            try:
                scanner, final, index = ElementScanner(), "", 0
                async for kind, piece in claude_client.stream_json(
                    system, _draw_request(screen, drawn.get(phone) or []), SCREEN_JSON_SCHEMA,
                    who=WHO, model=_model(), effort=DRAW_EFFORT, max_tokens=16000,
                ):
                    primed.set()
                    if kind == "final":
                        final = piece
                        continue
                    for el in _read_elements(scanner.feed(piece)):
                        queue.put_nowait(("element", {"id": sid, "index": index, "element": el}))
                        index += 1
                elements = _parse(final)["elements"]
                note = "Generated from the BRD" if screen["revision"] == 0 else "Generated again from the BRD"
                rev = await _store_revision(doc["_id"], screen, elements, note, "generated", outdated=False)
                if not rev:
                    raise HTTPException(status.HTTP_409_CONFLICT, "This screen was changed or removed while it was being drawn.")
                drawn[sid] = elements
                counts["done"] += 1
                queue.put_nowait(("screen_done", {"id": sid, "revision": rev, "elements": elements}))
            except Exception as exc:  # one screen failing must not stop the others
                if isinstance(exc, anthropic.APIError):
                    detail = claude_client.model_error(exc, WHO).detail
                    if isinstance(exc, claude_client.FATAL_ERRORS):
                        fatal.append(detail)
                elif isinstance(exc, HTTPException):
                    detail = exc.detail
                else:
                    logger.exception("gact.screens.draw_failed: screen=%s", sid)
                    detail = "This screen could not be drawn. Please try again."
                counts["failed"] += 1
                queue.put_nowait(("screen_error", {"id": sid, "message": detail}))
            finally:
                primed.set()
                finished[sid].set()

    async def run() -> None:
        try:
            await asyncio.gather(*(draw(i, s) for i, s in enumerate(todo)))
        finally:
            queue.put_nowait(None)

    runner = asyncio.create_task(run())
    try:
        yield _event("start", {"ids": [s["id"] for s in todo], "model": _model()})
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), KEEP_ALIVE_SECONDS)
            except asyncio.TimeoutError:
                yield ": keep-alive\n\n"  # stops proxies closing a quiet connection
                continue
            if item is None:
                break
            yield _event(*item)
        if fatal:
            yield _event("failed", {"message": fatal[0], **counts})
        else:
            yield _event("done", counts)
    finally:
        # The person pressed Stop or left: stop paying for screens nobody is waiting for.
        runner.cancel()


@router.post("/{intake_id}/generate", summary="2. Claude draws the screens, streamed as server-sent events",
             response_class=StreamingResponse, responses={200: {"content": {"text/event-stream": {}}}})
async def generate_screens(intake_id: str, body: GenerateIn, acc: dict = Depends(access)):
    doc = await _load_set(acc, intake_id)
    text = await _load_brd(acc, intake_id)
    claude_client.get_client(WHO)  # a missing key is an ordinary error, not a broken stream
    if body.screen_ids is None:
        todo = [s for s in doc["screens"] if s["status"] == "planned" or s["outdated"]]
    else:
        todo = [_find(doc, sid) for sid in dict.fromkeys(body.screen_ids)]
    todo.sort(key=lambda s: bool(s.get("version_of")))  # phone screens first, desktop versions follow them
    if not todo:
        raise HTTPException(status.HTTP_409_CONFLICT, "Every screen is already generated.")
    logger.info("gact.screens.generate: intake=%s account=%s screens=%s", intake_id, acc["_id"], len(todo))
    return StreamingResponse(_draw_all(doc, text, todo), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------- Change, store and approve ----------
@router.post("/{intake_id}/items/{screen_id}/change", response_model=ChangeOut, summary="Claude proposes a change to one screen")
async def propose_change(intake_id: str, screen_id: str, body: ChangeIn, acc: dict = Depends(access)):
    doc = await _load_set(acc, intake_id)
    screen = _find(doc, screen_id)
    if not screen["elements"]:
        raise HTTPException(status.HTTP_409_CONFLICT, "Generate this screen before changing it.")
    text = await _load_brd(acc, intake_id)
    prompt = (
        f"Change the screen with id '{screen_id}' ({screen['name']}, {screen['device']}). It now has these blocks:\n"
        f"{json.dumps([_wire(e) for e in screen['elements']], ensure_ascii=False)}\n\n"
        f"The person asked for this change:\n<request>\n{body.instruction}\n</request>\n\n"
        "Return every block of the changed screen, copying the ones the request does not touch exactly as they are. Do what the person asked "
        "even when the plan does not mention it. changes lists what the person will see change, one short sentence each. "
        "Colours, fonts and the menu follow the GREEN style and cannot be changed: say in not_done anything you could not do and why, or leave it empty."
    )
    data = _parse(await claude_client.ask_json(_draw_system(doc, text), prompt, CHANGE_JSON_SCHEMA, who=WHO, model=_model(), effort=DRAW_EFFORT))
    return ChangeOut(**data, revision=screen["revision"])


@router.put("/{intake_id}/items/{screen_id}", response_model=SetOut, summary="Store a new revision of one screen")
async def save_revision(intake_id: str, screen_id: str, body: RevisionIn, acc: dict = Depends(access)):
    doc = await _load_set(acc, intake_id)
    screen = _find(doc, screen_id)
    elements = [e.model_dump() for e in body.elements]
    if body.revision < 1 or body.revision != screen["revision"] or not await _store_revision(
            doc["_id"], screen, elements, body.note, "changed", outdated=screen["outdated"]):
        raise HTTPException(status.HTTP_409_CONFLICT, "This screen changed since you opened it. Reload the page and try again.")
    return await _out(acc, await _load_set(acc, intake_id))


@router.post("/{intake_id}/approve", response_model=SetOut, summary="The CEO approves the screen set")
async def approve_screens(intake_id: str, acc: dict = Depends(access)):
    if acc.get("role") != "CEO":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the CEO approves the screen set.")
    doc = await _load_set(acc, intake_id)
    if any(s["status"] == "planned" or s["outdated"] for s in doc["screens"]):
        raise HTTPException(status.HTTP_409_CONFLICT, "Generate every screen before approving the set.")
    res = await _db(screen_sets.update_one({"_id": doc["_id"], "updated_at": doc["updated_at"]}, {"$set": {
        "status": "approved", "screens": [{**s, "status": "approved"} for s in doc["screens"]], "updated_at": datetime.now(timezone.utc)}}))
    if res.matched_count != 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "The screens changed while you were approving them. Check them and try again.")
    logger.info("gact.screens.approved: intake=%s account=%s", intake_id, acc["_id"])
    return await _out(acc, await _load_set(acc, intake_id))
