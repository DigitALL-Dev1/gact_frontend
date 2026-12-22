"""Tests for the GACT sign-in API, against an in-memory MongoDB.

Run from the backend folder:  python -m pytest tests -q
"""
import os

os.environ["GACT_MONGODB_URL"] = "mongomock://"
os.environ["APP_ENV"] = "development"
os.environ["MFA_DELIVERY"] = "console"
os.environ["GACT_SEED_DEMO"] = "true"
os.environ["GACT_DEMO_PASSWORD"] = "Demo-pass-2026"
os.environ["GOOGLE_CLIENT_ID"] = "test-client.apps.googleusercontent.com"
os.environ["GOOGLE_WORKSPACE_DOMAINS"] = "greendigitall.com"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402
from api import gact_auth  # noqa: E402
from api.gact_db import accounts, mfa_challenges  # noqa: E402

PASSWORD = "Demo-pass-2026"


@pytest.fixture()
def client():
    with TestClient(main.app) as c:
        yield c


@pytest.fixture(autouse=True)
def reset_lockouts():
    import asyncio
    asyncio.run(accounts.update_many({}, {"$set": {"failed_attempts": 0, "locked_until": None}}))
    yield


def sign_in(client, route, body):
    r = client.post(f"/api/gact/auth/{route}/login", json=body)
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["mfa_required"] is True and data["dev_code"]
    v = client.post("/api/gact/auth/verify-mfa", json={"challenge_id": data["challenge_id"], "code": data["dev_code"]})
    assert v.status_code == 200, v.text
    return v.json()


def test_hcm_staff_by_staff_id_then_code(client):
    session = sign_in(client, "hcm-staff", {"staff_id_or_email": "gl-0142", "password": PASSWORD})
    acc = session["account"]
    assert acc["account_type"] == "staff" and acc["staff_id"] == "GL-0142" and acc["role"] == "Builder"
    assert "Architecture" in acc["modules"] and len(acc["modules"]) == 13
    me = client.get("/api/gact/auth/me", headers={"Authorization": f"Bearer {session['access_token']}"})
    assert me.status_code == 200 and me.json()["email"] == "zain.israr@greendigitall.test"


def test_hcm_staff_by_email(client):
    session = sign_in(client, "hcm-staff", {"staff_id_or_email": "Bernard.George@greendigitall.test", "password": PASSWORD})
    assert session["account"]["role"] == "CEO"


def test_client_gets_client_modules_only(client):
    acc = sign_in(client, "client", {"email": "viewer@nmca.test", "password": PASSWORD})["account"]
    assert acc["account_type"] == "client"
    assert "Develop" not in acc["modules"] and "Programmes" in acc["modules"]
    assert acc["projects"] == ["nmca-eeis"]


def test_developer_gets_developer_modules(client):
    acc = sign_in(client, "developer", {"email": "dev@xassio.test", "password": PASSWORD})["account"]
    assert acc["account_type"] == "developer" and "Develop" in acc["modules"] and "Control" not in acc["modules"]


def test_same_message_for_wrong_password_unknown_and_wrong_route(client):
    wrong = client.post("/api/gact/auth/client/login", json={"email": "viewer@nmca.test", "password": "nope"})
    unknown = client.post("/api/gact/auth/client/login", json={"email": "nobody@nmca.test", "password": PASSWORD})
    other_route = client.post("/api/gact/auth/client/login", json={"email": "dev@xassio.test", "password": PASSWORD})
    assert wrong.status_code == unknown.status_code == other_route.status_code == 401
    assert wrong.json() == unknown.json() == other_route.json()


def test_five_failures_lock_the_account(client):
    body = {"staff_id_or_email": "GL-0007", "password": "wrong"}
    codes = [client.post("/api/gact/auth/hcm-staff/login", json=body).status_code for _ in range(5)]
    assert codes == [401, 401, 401, 401, 423]
    # Even the right password is refused while locked.
    r = client.post("/api/gact/auth/hcm-staff/login", json={"staff_id_or_email": "GL-0007", "password": PASSWORD})
    assert r.status_code == 423 and "locked" in r.json()["detail"]


def test_expired_invitation_is_refused(client):
    r = client.post("/api/gact/auth/developer/login", json={"email": "old@contractor.test", "password": PASSWORD})
    assert r.status_code == 403 and "invitation has expired" in r.json()["detail"]


def test_code_is_not_in_the_challenge_and_wrong_codes_run_out(client):
    r = client.post("/api/gact/auth/client/login", json={"email": "viewer@nmca.test", "password": PASSWORD}).json()
    assert r["dev_code"] not in r["challenge_id"]
    import asyncio
    stored = asyncio.run(mfa_challenges.find_one({"_id": r["challenge_id"]}))
    assert "code" not in stored and stored["code_hash"] != r["dev_code"]
    wrong = "000000" if r["dev_code"] != "000000" else "111111"
    statuses = [client.post("/api/gact/auth/verify-mfa", json={"challenge_id": r["challenge_id"], "code": wrong}).status_code for _ in range(6)]
    assert statuses[:5] == [400] * 5 and statuses[5] == 429
    # The right code no longer works after the challenge is used up.
    late = client.post("/api/gact/auth/verify-mfa", json={"challenge_id": r["challenge_id"], "code": r["dev_code"]})
    assert late.status_code == 401


def test_me_needs_a_valid_token(client):
    assert client.get("/api/gact/auth/me").status_code == 401
    assert client.get("/api/gact/auth/me", headers={"Authorization": "Bearer not-a-token"}).status_code == 401


def _fake_google(monkeypatch, claims):
    from google.oauth2 import id_token

    def verify(token, request, audience):
        assert audience == os.environ["GOOGLE_CLIENT_ID"]
        if token == "bad-token-xxxxx":
            raise ValueError("Wrong signature")
        return claims
    monkeypatch.setattr(id_token, "verify_oauth2_token", verify)


def test_google_workspace_staff_is_provisioned(client, monkeypatch):
    _fake_google(monkeypatch, {"email": "new.person@greendigitall.com", "email_verified": True, "hd": "greendigitall.com", "name": "New Person"})
    r = client.post("/api/gact/auth/google", json={"credential": "good-token-xxxxx"})
    assert r.status_code == 200, r.text
    acc = r.json()["account"]
    assert acc["account_type"] == "staff" and acc["name"] == "New Person" and acc["role"] == "Builder"


def test_google_personal_account_is_refused(client, monkeypatch):
    _fake_google(monkeypatch, {"email": "someone@gmail.com", "email_verified": True})
    r = client.post("/api/gact/auth/google", json={"credential": "good-token-xxxxx"})
    assert r.status_code == 403 and "Workspace" in r.json()["detail"]


def test_google_bad_token_is_refused(client, monkeypatch):
    _fake_google(monkeypatch, {})
    r = client.post("/api/gact/auth/google", json={"credential": "bad-token-xxxxx"})
    assert r.status_code == 401


def test_google_not_configured(client, monkeypatch):
    monkeypatch.setattr(gact_auth, "GOOGLE_CLIENT_ID", "")
    r = client.post("/api/gact/auth/google", json={"credential": "good-token-xxxxx"})
    assert r.status_code == 503


def test_custom_modules_override_defaults(client):
    import asyncio
    asyncio.run(accounts.update_one({"_id": "acc-ex"}, {"$set": {"modules": ["Home", "Develop", "NotAModule"]}}))
    acc = sign_in(client, "developer", {"email": "dev@xassio.test", "password": PASSWORD})["account"]
    assert acc["modules"] == ["Home", "Develop"]
    asyncio.run(accounts.update_one({"_id": "acc-ex"}, {"$unset": {"modules": ""}}))
