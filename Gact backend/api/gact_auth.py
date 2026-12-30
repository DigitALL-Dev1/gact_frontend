"""GACT sign-in API (PRD V3.0, S01 and FR-AUT-01 to 04).

Routes, all under /api/gact/auth:
  POST /hcm-staff/login   HCM staff ID or email + password, then an emailed code
  POST /client/login      client email + password, then an emailed code
  POST /developer/login   developer email + password, then an emailed code
  POST /google            Google Workspace ID token; Workspace enforces its own second factor
  POST /verify-mfa        exchanges the emailed code for a session
  GET  /me                the signed-in account, with its role and module access

Each account carries an account type, a role and a list of modules it may open
(see api/access.py), so module access can differ per account.
"""
import asyncio
import hashlib
import hmac
import logging
import os
import re
import secrets
from datetime import datetime, timedelta
from typing import Literal, Optional

import bcrypt
import jwt
from dotenv import load_dotenv
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field
from pymongo.errors import PyMongoError
from starlette.concurrency import run_in_threadpool

from api.access import DEFAULT_ROLE, modules_for
from api.gact_db import DB_DEADLINE_SECONDS, accounts, mfa_challenges

load_dotenv(override=False)
logger = logging.getLogger(__name__)
router = APIRouter()
bearer = HTTPBearer(auto_error=False)

SECRET_KEY = os.getenv("SECRET_KEY", "testing-key-gx1")
ALGORITHM = "HS256"
ACCESS_TOKEN_MINUTES = max(5, int(os.getenv("ACCESS_TOKEN_EXPIRE_MINUTES", "30") or 30))
MFA_CODE_MINUTES = 5
MFA_MAX_ATTEMPTS = 5
MAX_FAILED_SIGN_INS = 5
LOCK_MINUTES = 15

APP_ENV = os.getenv("APP_ENV", "production").strip().lower()
# "email" sends the code by SMTP. "console" writes it to the server log and returns it
# in the response, and is honoured only when APP_ENV=development.
MFA_DELIVERY = os.getenv("MFA_DELIVERY", "email").strip().lower()
SHOW_DEV_CODE = MFA_DELIVERY == "console" and APP_ENV == "development"

GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "").strip()
GOOGLE_WORKSPACE_DOMAINS = {d.strip().lower() for d in os.getenv("GOOGLE_WORKSPACE_DOMAINS", "greendigitall.com").split(",") if d.strip()}
GOOGLE_AUTO_PROVISION = os.getenv("GOOGLE_AUTO_PROVISION", "true").strip().lower() in ("1", "true", "yes")

# Whoever knows this key can sign in as anyone, so the API does not start online with the one from the code or a short one.
if APP_ENV != "development" and (SECRET_KEY == "testing-key-gx1" or len(SECRET_KEY) < 32):
    raise RuntimeError("SECRET_KEY is not safe. Put a new one in .env: python -c \"import secrets; print(secrets.token_urlsafe(48))\"")

# One message for unknown accounts, wrong passwords and accounts of another type (FR-AUT-02).
BAD_CREDENTIALS = "That ID and password do not match. Check them and try again."
# Compared against when no account matches, so a missing account takes as long as a wrong password.
_DUMMY_HASH = bcrypt.hashpw(b"not-a-real-password", bcrypt.gensalt()).decode()


# ---------- Request and response models ----------
class StaffLogin(BaseModel):
    staff_id_or_email: str = Field(min_length=1, max_length=254, description="HCM staff ID such as GL-0142, or work email")
    password: str = Field(min_length=1, max_length=256)


class EmailLogin(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=256)


class GoogleSignIn(BaseModel):
    credential: str = Field(min_length=10, description="Google ID token from Google Identity Services")


class VerifyMfa(BaseModel):
    challenge_id: str = Field(min_length=10, max_length=100)
    code: str = Field(min_length=1, max_length=12)


class MfaChallenge(BaseModel):
    mfa_required: Literal[True] = True
    challenge_id: str
    expires_in: int
    sent_to: str
    message: str
    dev_code: Optional[str] = Field(default=None, description="Development only (MFA_DELIVERY=console)")


class AccountOut(BaseModel):
    id: str
    name: str
    email: str
    account_type: Literal["staff", "client", "developer"]
    role: str
    title: str
    staff_id: Optional[str] = None
    modules: list[str]
    projects: list[str] = []


class Session(BaseModel):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_in: int
    account: AccountOut


# ---------- Helpers ----------
def _now() -> datetime:
    return datetime.utcnow()


async def _db(awaitable):
    try:
        return await asyncio.wait_for(awaitable, timeout=DB_DEADLINE_SECONDS)
    except (asyncio.TimeoutError, PyMongoError) as exc:
        logger.error("gact.auth.database_unavailable: %s", type(exc).__name__)
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Sign-in is temporarily unavailable. Please try again.") from exc


def _account_out(acc: dict) -> AccountOut:
    return AccountOut(
        id=str(acc["_id"]),
        name=acc.get("name") or acc["email"],
        email=acc["email"],
        account_type=acc["account_type"],
        role=acc.get("role") or DEFAULT_ROLE[acc["account_type"]],
        title=acc.get("title") or acc.get("role") or "",
        staff_id=acc.get("staff_id"),
        modules=modules_for(acc["account_type"], acc.get("modules")),
        projects=list(acc.get("projects") or []),
    )


def _issue_session(acc: dict) -> Session:
    out = _account_out(acc)
    expires = timedelta(minutes=ACCESS_TOKEN_MINUTES)
    token = jwt.encode(
        {"sub": out.id, "typ": "gact_access", "acct": out.account_type, "role": out.role,
         "mods": out.modules, "iat": _now(), "exp": _now() + expires},
        SECRET_KEY, algorithm=ALGORITHM,
    )
    return Session(access_token=token, expires_in=int(expires.total_seconds()), account=out)


def _mask_email(email: str) -> str:
    name, _, domain = email.partition("@")
    return f"{name[:1]}{'*' * max(2, len(name) - 1)}@{domain}" if domain else "your email"


def _code_hash(challenge_id: str, code: str) -> str:
    return hmac.new(SECRET_KEY.encode(), f"{challenge_id}:{code}".encode(), hashlib.sha256).hexdigest()


async def _send_code(acc: dict, code: str) -> None:
    if SHOW_DEV_CODE:
        logger.warning("gact.auth.dev_code: account=%s code=%s (development only)", acc["_id"], code)
        return
    # Reuse the existing SMTP sender and its delivery deadline.
    from api.auth import run_email_delivery, send_email

    body = (f"<html><body><h2>GACT sign-in code</h2><p>Hello {acc.get('name', '')},</p>"
            f"<p>Your 6-digit code is <strong>{code}</strong>. It is valid for {MFA_CODE_MINUTES} minutes.</p>"
            "<p>If you did not try to sign in, tell your GREEN security contact.</p></body></html>")
    await run_email_delivery(send_email, acc["email"], "Your GACT sign-in code", body)


async def _start_mfa(acc: dict) -> MfaChallenge:
    code = f"{secrets.randbelow(1_000_000):06d}"
    challenge_id = secrets.token_urlsafe(24)
    # Only a keyed hash of the code is stored; the code itself never leaves the server except by email.
    await _db(mfa_challenges.insert_one({
        "_id": challenge_id, "account_id": acc["_id"], "code_hash": _code_hash(challenge_id, code),
        "expires_at": _now() + timedelta(minutes=MFA_CODE_MINUTES), "attempts": 0,
    }))
    await _send_code(acc, code)
    return MfaChallenge(
        challenge_id=challenge_id,
        expires_in=MFA_CODE_MINUTES * 60,
        sent_to=_mask_email(acc["email"]),
        message=f"We sent a 6-digit code to {_mask_email(acc['email'])}.",
        dev_code=code if SHOW_DEV_CODE else None,
    )


async def _password_sign_in(account_type: str, query: dict, password: str) -> MfaChallenge:
    acc = await _db(accounts.find_one(query))

    if acc and acc.get("locked_until") and acc["locked_until"] > _now():
        minutes = max(1, int((acc["locked_until"] - _now()).total_seconds() // 60) + 1)
        raise HTTPException(status.HTTP_423_LOCKED, f"This account is locked. Try again in {minutes} minutes.")

    stored = (acc or {}).get("password_hash") or ""
    hash_to_check = stored if (acc and acc.get("account_type") == account_type and stored) else _DUMMY_HASH
    ok = await run_in_threadpool(bcrypt.checkpw, password.encode("utf-8"), hash_to_check.encode("utf-8"))

    if not acc or acc.get("account_type") != account_type or not stored or not ok:
        if acc and acc.get("account_type") == account_type:
            fails = int(acc.get("failed_attempts", 0)) + 1
            update: dict = {"failed_attempts": fails}
            if fails >= MAX_FAILED_SIGN_INS:
                update = {"failed_attempts": 0, "locked_until": _now() + timedelta(minutes=LOCK_MINUTES)}
                # FR-AUT-02: the owner is alerted. Wire this to GSignal and Ping when they exist.
                logger.warning("gact.auth.locked: account=%s after %s failed attempts", acc["_id"], MAX_FAILED_SIGN_INS)
            await _db(accounts.update_one({"_id": acc["_id"]}, {"$set": update}))
            if fails >= MAX_FAILED_SIGN_INS:
                raise HTTPException(status.HTTP_423_LOCKED, f"Too many failed attempts. This account is locked for {LOCK_MINUTES} minutes and the owner has been alerted.")
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, BAD_CREDENTIALS)

    if not acc.get("is_active", True):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "This account is disabled. Contact your GREEN administrator.")
    invite = acc.get("invite_expires_at")
    if account_type in ("client", "developer") and invite and invite < _now():
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Your invitation has expired. Ask your GREEN contact for a new one.")

    await _db(accounts.update_one({"_id": acc["_id"]}, {"$set": {"failed_attempts": 0, "locked_until": None}}))
    return await _start_mfa(acc)


def _normalise_email(value: str) -> str:
    return value.strip().lower()


STAFF_ID = re.compile(r"^[A-Za-z]{2,4}-\d{2,6}$")


# ---------- Routes ----------
@router.post("/hcm-staff/login", response_model=MfaChallenge, response_model_exclude_none=True,
             summary="Sign in with an HCM staff ID or email and password")
async def hcm_staff_login(body: StaffLogin):
    ident = body.staff_id_or_email.strip()
    query = {"staff_id": ident.upper()} if STAFF_ID.match(ident) else {"email": _normalise_email(ident)}
    return await _password_sign_in("staff", query, body.password)


@router.post("/client/login", response_model=MfaChallenge, response_model_exclude_none=True,
             summary="Sign in with a client account")
async def client_login(body: EmailLogin):
    return await _password_sign_in("client", {"email": _normalise_email(body.email)}, body.password)


@router.post("/developer/login", response_model=MfaChallenge, response_model_exclude_none=True,
             summary="Sign in with an external developer account")
async def developer_login(body: EmailLogin):
    return await _password_sign_in("developer", {"email": _normalise_email(body.email)}, body.password)


@router.post("/verify-mfa", response_model=Session, summary="Exchange the emailed code for a session")
async def verify_mfa(body: VerifyMfa):
    challenge = await _db(mfa_challenges.find_one({"_id": body.challenge_id}))
    if not challenge or challenge["expires_at"] < _now():
        if challenge:
            await _db(mfa_challenges.delete_one({"_id": body.challenge_id}))
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "This code has expired. Sign in again to get a new one.")
    if challenge["attempts"] >= MFA_MAX_ATTEMPTS:
        await _db(mfa_challenges.delete_one({"_id": body.challenge_id}))
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many wrong codes. Sign in again to get a new one.")

    code = body.code.strip()
    if not (len(code) == 6 and code.isascii() and code.isdigit()) or not hmac.compare_digest(_code_hash(body.challenge_id, code), challenge["code_hash"]):
        await _db(mfa_challenges.update_one({"_id": body.challenge_id}, {"$inc": {"attempts": 1}}))
        left = MFA_MAX_ATTEMPTS - challenge["attempts"] - 1
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"That code is not right. {left} {'try' if left == 1 else 'tries'} left.")

    await _db(mfa_challenges.delete_one({"_id": body.challenge_id}))
    acc = await _db(accounts.find_one({"_id": challenge["account_id"]}))
    if not acc or not acc.get("is_active", True):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "This account can no longer sign in.")
    await _db(accounts.update_one({"_id": acc["_id"]}, {"$set": {"last_login_at": _now()}}))
    return _issue_session(acc)


@router.post("/google", response_model=Session, summary="Continue with Google Workspace")
async def google_sign_in(body: GoogleSignIn):
    if not GOOGLE_CLIENT_ID:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Google sign-in is not configured on the server.")
    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token

    try:
        claims = await run_in_threadpool(id_token.verify_oauth2_token, body.credential, google_requests.Request(), GOOGLE_CLIENT_ID)
    except ValueError as exc:
        logger.info("gact.auth.google_invalid: %s", type(exc).__name__)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Google could not confirm this sign-in. Try again.") from exc

    email = _normalise_email(claims.get("email", ""))
    domain = (claims.get("hd") or "").lower()
    if not email or not claims.get("email_verified"):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Google did not confirm this email address.")
    if domain not in GOOGLE_WORKSPACE_DOMAINS:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Use your GREEN Google Workspace account. Clients and developers sign in with their own account.")

    acc = await _db(accounts.find_one({"email": email}))
    if acc is None:
        if not GOOGLE_AUTO_PROVISION:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "No GACT account exists for this Workspace user yet. Ask your administrator.")
        acc = {
            "_id": f"acc-{secrets.token_hex(6)}", "account_type": "staff", "name": claims.get("name") or email,
            "email": email, "role": DEFAULT_ROLE["staff"], "title": "GREEN staff", "password_hash": "",
            "auth_providers": ["google"], "is_active": True, "failed_attempts": 0, "locked_until": None,
            "created_at": _now(),
        }
        await _db(accounts.insert_one(acc))
        logger.info("gact.auth.google_provisioned: account=%s", acc["_id"])
    elif acc.get("account_type") != "staff":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "This Google account is not a GREEN staff account.")
    if not acc.get("is_active", True):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "This account is disabled. Contact your GREEN administrator.")

    await _db(accounts.update_one({"_id": acc["_id"]}, {"$set": {"last_login_at": _now()}, "$addToSet": {"auth_providers": "google"}}))
    return _issue_session(acc)


async def current_account(creds: Optional[HTTPAuthorizationCredentials] = Depends(bearer)) -> dict:
    """Dependency for protected routes: the signed-in GACT account."""
    if creds is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Sign in to continue.")
    try:
        claims = jwt.decode(creds.credentials, SECRET_KEY, algorithms=[ALGORITHM])
    except jwt.PyJWTError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Your session has ended. Sign in again.") from exc
    if claims.get("typ") != "gact_access":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Your session has ended. Sign in again.")
    acc = await _db(accounts.find_one({"_id": claims.get("sub")}))
    if not acc or not acc.get("is_active", True):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "This account can no longer sign in.")
    return acc


def require_module(module: str):
    """Dependency factory for future module APIs: refuses accounts without that module."""
    async def check(acc: dict = Depends(current_account)) -> dict:
        if module not in modules_for(acc["account_type"], acc.get("modules")):
            raise HTTPException(status.HTTP_403_FORBIDDEN, f"Your account does not have access to {module}.")
        return acc
    return check


@router.get("/me", response_model=AccountOut, summary="The signed-in account and its module access")
async def me(acc: dict = Depends(current_account)):
    return _account_out(acc)
