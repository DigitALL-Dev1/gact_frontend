"""Runs before any test file is imported: tests use an in-memory database and never a real one.

The app picks its database when it is first imported, and .env points at the real server, so this must be set here
and not only in the test files. The tests delete everything in their collections.
"""
import os

os.environ.update({
    "GACT_MONGODB_URL": "mongomock://",
    # api/auth.py makes its own client when it is imported; this address needs no internet and nothing is sent to it.
    "MONGODB_URL": "mongodb://127.0.0.1:1",
    "APP_ENV": "development",
    "MFA_DELIVERY": "console",
    "GACT_SEED_DEMO": "true",
    "GACT_DEMO_PASSWORD": "Demo-pass-2026",
})
os.environ.setdefault("ANTHROPIC_API_KEY", "test-key-not-real")

from api import gact_db  # noqa: E402

if not gact_db.IN_MEMORY:
    raise RuntimeError("Refusing to run: the tests would delete data in a real database.")
