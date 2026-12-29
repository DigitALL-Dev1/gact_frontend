"""Storage for GACT accounts.

GACT accounts live in their own MongoDB database, GACT (collections `accounts` and
`mfa_challenges`), separate from the GINFINIA `users` collection that `api/auth.py` uses.

Set GACT_MONGODB_URL=mongomock:// to run against an in-memory database during
development and tests; nothing is written to a real server in that mode.
"""
import asyncio
import logging
import os
from datetime import datetime, timedelta

import bcrypt
from dotenv import load_dotenv
from pymongo.errors import PyMongoError

load_dotenv(override=False)
logger = logging.getLogger(__name__)

# GACT can point at its own server; by default it shares MONGODB_URL.
MONGODB_URL = os.getenv("GACT_MONGODB_URL") or os.getenv("MONGODB_URL", "mongodb://localhost:27017")
GACT_DATABASE_NAME = os.getenv("GACT_DATABASE_NAME", "GACT")
IN_MEMORY = MONGODB_URL.startswith("mongomock://")
# How long one request may wait for the database. A silent connection is given up after 10 seconds (socketTimeoutMS), and
# a new one can take 12 seconds on a slow network: both fit in this time, so the driver's own retry can still succeed.
DB_DEADLINE_SECONDS = 25
READY_CONNECTIONS = 5
PING_SECONDS = 20

if IN_MEMORY:
    from mongomock_motor import AsyncMongoMockClient

    _client = AsyncMongoMockClient()
else:
    from motor.motor_asyncio import AsyncIOMotorClient

    # Atlas can take more than 5 seconds to answer the first time from slower networks. connectTimeoutMS
    # is also the limit for the mongodb+srv DNS lookup at startup, so allow 20 seconds for slow DNS.
    # minPoolSize keeps connections open and ready, so a page that asks for several things does not wait for new ones.
    _client = AsyncIOMotorClient(MONGODB_URL, serverSelectionTimeoutMS=20000, connectTimeoutMS=20000, socketTimeoutMS=10000, minPoolSize=READY_CONNECTIONS)

db = _client[GACT_DATABASE_NAME]
accounts = db["accounts"]
mfa_challenges = db["mfa_challenges"]
# Intake records (S05), one document per problem, owned by the account that created it.
intakes = db["intakes"]


async def keep_ready() -> None:
    """Runs next to the API: uses the open connections every few seconds. Routers silently drop connections that nobody
    uses, and a request that gets such a one waits until it times out. A dead one is found here and replaced."""
    while not IN_MEMORY:
        await asyncio.sleep(PING_SECONDS)
        results = await asyncio.gather(*(_client.admin.command("ping") for _ in range(READY_CONNECTIONS)), return_exceptions=True)
        failed = [type(r).__name__ for r in results if isinstance(r, PyMongoError)]
        if failed:
            logger.warning("gact.db.ping_failed: %d of %d, %s", len(failed), READY_CONNECTIONS, failed[0])


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


def _flag(name: str, default: bool) -> bool:
    return os.getenv(name, str(default)).strip().lower() in ("1", "true", "yes")


# Demo accounts for development only. All use reserved test domains (.test), so no
# email can reach a real person. The shared demo password is read from the
# environment so it is never hard-coded in a deployed build.
def demo_accounts(password: str) -> list[dict]:
    now = datetime.utcnow()
    base = {"password_hash": hash_password(password), "is_active": True, "failed_attempts": 0,
            "locked_until": None, "created_at": now, "auth_providers": ["password"]}
    return [
        {**base, "_id": "acc-bg", "account_type": "staff", "staff_id": "GL-0001", "name": "Bernard George",
         "email": "bernard.george@greendigitall.test", "role": "CEO", "title": "CEO, approver"},
        {**base, "_id": "acc-jj", "account_type": "staff", "staff_id": "GL-0007", "name": "Janet James",
         "email": "janet.james@greendigitall.test", "role": "Key holder", "title": "Technical reviewer"},
        {**base, "_id": "acc-zi", "account_type": "staff", "staff_id": "GL-0142", "name": "Zain Israr",
         "email": "zain.israr@greendigitall.test", "role": "Builder", "title": "Front end owner"},
        {**base, "_id": "acc-nm", "account_type": "client", "name": "NMCA viewer",
         "email": "viewer@nmca.test", "role": "Client viewer", "title": "Client, read only",
         "projects": ["nmca-eeis"], "invite_expires_at": now + timedelta(days=30)},
        {**base, "_id": "acc-ex", "account_type": "developer", "name": "XASSIO developer",
         "email": "dev@xassio.test", "role": "External developer", "title": "Contract",
         "projects": ["gact-2"], "invite_expires_at": now + timedelta(days=30)},
        # An invitation that has run out, to exercise the refusal path.
        {**base, "_id": "acc-old", "account_type": "developer", "name": "Former contractor",
         "email": "old@contractor.test", "role": "External developer", "title": "Contract",
         "projects": [], "invite_expires_at": now - timedelta(days=1)},
    ]


async def init_gact_db() -> None:
    """Create indexes and, when asked to, seed demo accounts into an empty collection."""
    await accounts.create_index("email", unique=True)
    await accounts.create_index("staff_id", unique=True, sparse=True)
    # Codes are deleted by MongoDB shortly after they expire.
    await mfa_challenges.create_index("expires_at", expireAfterSeconds=0)
    # Each account lists its own intakes per module, newest first.
    await intakes.create_index([("account_id", 1), ("module", 1), ("updated_at", -1)])

    seed = _flag("GACT_SEED_DEMO", default=IN_MEMORY)
    if not seed:
        return
    password = os.getenv("GACT_DEMO_PASSWORD")
    if not password:
        logger.warning("gact.seed.skipped: set GACT_DEMO_PASSWORD to seed demo accounts")
        return
    if await accounts.count_documents({}) == 0:
        await accounts.insert_many(demo_accounts(password))
        logger.info("gact.seed.done: demo accounts created")
