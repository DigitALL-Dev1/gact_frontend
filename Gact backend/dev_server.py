"""Run the API locally for frontend development, without touching a real database.

    python dev_server.py            in-memory database with demo accounts
    python dev_server.py --atlas    the real database and SMTP settings from .env

In-memory mode shows sign-in codes on screen instead of emailing them; --atlas emails them. Settings you
already set in the environment win over these defaults. Never use this in production.
"""
import os
import sys
from pathlib import Path

# Work from this folder wherever the script is started, so main.py and .env are found.
HERE = Path(__file__).resolve().parent
os.chdir(HERE)
sys.path.insert(0, str(HERE))

DEV_DEFAULTS = {
    "APP_ENV": "development",
    "GACT_MONGODB_URL": "mongomock://",
    "MFA_DELIVERY": "console",
    "GACT_SEED_DEMO": "true",
    # Shared password for the demo accounts listed in README.md (development only).
    "GACT_DEMO_PASSWORD": "Gact-demo-2026",
}
if "--atlas" in sys.argv:
    # Use the real database from .env (its demo accounts were seeded already) and email
    # sign-in codes through the SMTP settings in .env instead of showing them on screen.
    DEV_DEFAULTS.pop("GACT_MONGODB_URL")
    DEV_DEFAULTS["GACT_SEED_DEMO"] = "false"
    DEV_DEFAULTS["MFA_DELIVERY"] = "email"

for key, value in DEV_DEFAULTS.items():
    os.environ.setdefault(key, value)

if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=int(os.getenv("PORT", "8001")), reload=False)
