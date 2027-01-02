"""GCOM Ping API (S50): quick chat between two people in GACT.

Routes, all under /api/gact/ping, for accounts with the GCOM module. Only the two people in a chat can read it; the CEO has no
way into someone else's.
  GET  /chats               your chats, the newest first, each with its last message and unread count
  GET  /unread              the unread count, for the menu
  GET  /with/{person}       the newest messages with one person; ?before= gives the ones before that message
  POST /with/{person}       send a message
  POST /with/{person}/read  what came in up to one message is read now

A message is stored once in ping_messages. ping_chats has one entry per two people, with their last message.
"""
import asyncio
import logging
from collections import Counter
from datetime import datetime, timezone
from typing import Annotated, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from pymongo.errors import DuplicateKeyError, PyMongoError

from api.express_screens import _utc
from api.gact_auth import require_module
from api.gact_db import DB_DEADLINE_SECONDS, accounts, db
from api.gcom_mail import Key, _contacts

logger = logging.getLogger(__name__)
router = APIRouter()
access = require_module("GCOM")

PAGE = 50
MAX_CHATS = 500
MAX_TEXT = 4000

messages = db["ping_messages"]
chats = db["ping_chats"]

When = Annotated[datetime, AfterValidator(_utc)]


async def _db(awaitable):
    try:
        return await asyncio.wait_for(awaitable, timeout=DB_DEADLINE_SECONDS)
    except DuplicateKeyError:
        raise  # it is there already; the caller decides what that means
    except (asyncio.TimeoutError, PyMongoError) as exc:
        logger.error("gcom.ping.database_unavailable: %s", type(exc).__name__)
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Ping is temporarily unavailable. Please try again.") from exc


async def init_ping() -> None:
    await messages.create_index([("chat", 1), ("at", -1)])
    await messages.create_index([("to", 1), ("read_at", 1)])
    await chats.create_index([("members", 1), ("last.at", -1)])


# ---------- Shapes ----------
class Friend(BaseModel):
    id: str
    name: str
    title: str = ""
    # False when this person can no longer use Ping; the old messages stay.
    active: bool = True


class PingOut(BaseModel):
    id: str
    text: str
    at: When
    mine: bool
    read: bool


class ChatRow(BaseModel):
    person: Friend
    text: str
    at: When
    mine: bool
    unread: int


class ChatList(BaseModel):
    items: list[ChatRow]
    unread: int


class ChatOut(BaseModel):
    person: Friend
    # The oldest first.
    messages: list[PingOut]
    has_more: bool


class Unread(BaseModel):
    unread: int


class PingIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Made by the page, so that sending the same message twice stores it once.
    key: Key
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_TEXT)]


class ReadIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    seen: str = Field(min_length=1, max_length=200)


# ---------- Helpers ----------
def _chat_id(a: str, b: str) -> str:
    return "|".join(sorted((a, b)))


def _friend(aid: str, acc: Optional[dict], active: bool) -> Friend:
    return Friend(id=aid, name=(acc or {}).get("name") or "Former user", title=(acc or {}).get("title") or (acc or {}).get("role") or "", active=active)


async def _open(acc: dict, person: str) -> tuple[str, Friend]:
    """The chat with this person. Someone who left is only found when there are old messages."""
    chat = _chat_id(acc["_id"], person)
    if person != acc["_id"]:
        found = next((a for a in await _contacts() if a["_id"] == person), None)
        if found:
            return chat, _friend(person, found, True)
        if await _db(chats.find_one({"_id": chat}, {"_id": 1})):
            return chat, _friend(person, await _db(accounts.find_one({"_id": person}, {"name": 1, "title": 1, "role": 1})), False)
    raise HTTPException(status.HTTP_404_NOT_FOUND, "This person is not in Ping.")


def _out(acc: dict, m: dict) -> PingOut:
    return PingOut(id=m["_id"], text=m["text"], at=m["at"], mine=m["from"] == acc["_id"], read=bool(m["read_at"]))


# ---------- Routes ----------
@router.get("/chats", response_model=ChatList, summary="Your chats, the newest first")
async def list_chats(acc: dict = Depends(access)):
    me = acc["_id"]
    found, waiting, contacts = await asyncio.gather(
        _db(chats.find({"members": me}).sort("last.at", -1).to_list(length=MAX_CHATS)),
        _db(messages.find({"to": me, "read_at": None}, {"chat": 1}).to_list(length=10_000)),
        _contacts())
    unread = Counter(m["chat"] for m in waiting)
    active = {a["_id"]: a for a in contacts}
    partner = {c["_id"]: next(m for m in c["members"] if m != me) for c in found}
    left = [p for p in partner.values() if p not in active]
    gone = {a["_id"]: a for a in await _db(accounts.find({"_id": {"$in": left}}, {"name": 1, "title": 1, "role": 1}).to_list(length=None))} if left else {}
    items = [ChatRow(person=_friend(p := partner[c["_id"]], active.get(p) or gone.get(p), p in active), text=c["last"]["text"], at=c["last"]["at"],
                     mine=c["last"]["from"] == me, unread=unread[c["_id"]]) for c in found]
    return ChatList(items=items, unread=len(waiting))


@router.get("/unread", response_model=Unread, summary="How many messages you have not read")
async def count_unread(acc: dict = Depends(access)):
    return Unread(unread=await _db(messages.count_documents({"to": acc["_id"], "read_at": None})))


@router.get("/with/{person}", response_model=ChatOut, summary="Messages with one person")
async def read_chat(person: str, before: str = Query(default="", max_length=200), acc: dict = Depends(access)):
    chat, friend = await _open(acc, person)
    query: dict = {"chat": chat}
    if before:
        edge = await _db(messages.find_one({"_id": before, "chat": chat}, {"at": 1}))
        if not edge:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "This message is not in the chat.")
        query["$or"] = [{"at": {"$lt": edge["at"]}}, {"at": edge["at"], "_id": {"$lt": before}}]
    found = await _db(messages.find(query).sort([("at", -1), ("_id", -1)]).limit(PAGE + 1).to_list(length=PAGE + 1))
    return ChatOut(person=friend, messages=[_out(acc, m) for m in reversed(found[:PAGE])], has_more=len(found) > PAGE)


@router.post("/with/{person}", response_model=PingOut, status_code=status.HTTP_201_CREATED, summary="Send a message")
async def send(person: str, body: PingIn, acc: dict = Depends(access)):
    chat, friend = await _open(acc, person)
    if not friend.active:
        raise HTTPException(status.HTTP_409_CONFLICT, f"{friend.name} can no longer get messages.")
    msg = {"_id": f"{acc['_id']}:{body.key}", "chat": chat, "from": acc["_id"], "to": person, "text": body.text, "at": datetime.now(timezone.utc), "read_at": None}
    try:
        await _db(messages.insert_one(msg))
    except DuplicateKeyError:
        # Sent before, but the answer did not arrive: finish what may be missing and give the same answer.
        msg = await _db(messages.find_one({"_id": msg["_id"]}))
        if not msg or msg["chat"] != chat or msg["text"] != body.text:
            raise HTTPException(status.HTTP_409_CONFLICT, "This message was sent already.")
    last = {k: msg[k] for k in ("from", "at")} | {"text": " ".join(msg["text"].split())[:160]}
    try:
        await _db(chats.update_one({"_id": chat}, {"$setOnInsert": {"members": sorted((acc["_id"], person)), "last": last}}, upsert=True))
    except DuplicateKeyError:
        pass  # both wrote the first message at the same moment
    # An older message never replaces a newer one.
    await _db(chats.update_one({"_id": chat, "last.at": {"$lt": msg["at"]}}, {"$set": {"last": last}}))
    return _out(acc, msg)


@router.post("/with/{person}/read", response_model=Unread, summary="Mark what came in as read, up to one message")
async def mark_read(person: str, body: ReadIn, acc: dict = Depends(access)):
    chat = _chat_id(acc["_id"], person)
    seen = await _db(messages.find_one({"_id": body.seen, "chat": chat}, {"at": 1}))
    if not seen:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "This message is not in the chat.")
    await _db(messages.update_many({"chat": chat, "to": acc["_id"], "read_at": None, "at": {"$lte": seen["at"]}}, {"$set": {"read_at": datetime.now(timezone.utc)}}))
    return await count_unread(acc)
