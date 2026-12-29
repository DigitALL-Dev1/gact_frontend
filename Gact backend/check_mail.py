"""Checks the shared GCOM mailbox from .env: can GACT send and receive with it? Sends nothing and reads no email.

    python check_mail.py
"""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
os.chdir(HERE)
sys.path.insert(0, str(HERE))
# Only the mail settings are needed here, so do not connect to the real database.
os.environ["GACT_MONGODB_URL"] = "mongomock://"

if __name__ == "__main__":
    from dotenv import load_dotenv

    load_dotenv(override=False)
    from api import gcom_outside

    lines = gcom_outside.check()
    print("\n".join(lines))
    sys.exit(any("NOT" in line for line in lines))
