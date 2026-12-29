"""Tests for the GACT intake API, against an in-memory MongoDB.

Run from the backend folder:  python -m pytest tests -q
"""
import os

os.environ["GACT_MONGODB_URL"] = "mongomock://"
os.environ["APP_ENV"] = "development"
os.environ["MFA_DELIVERY"] = "console"
os.environ["GACT_SEED_DEMO"] = "true"
os.environ["GACT_DEMO_PASSWORD"] = "Demo-pass-2026"

import asyncio  # noqa: E402

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import main  # noqa: E402
from api.gact_db import intakes  # noqa: E402

PASSWORD = "Demo-pass-2026"
URL = "/api/gact/intakes"

COMPLETE = {
    "problem": "Engineers lose 6 hours a week re-entering site data",
    "named_user": "Site engineers, Lae",
    "business_owner": "Bernard George",
    "gcom_objective": "G1.2 Grow digital revenue",
    "research_cap_usd": 40,
}


@pytest.fixture()
def client():
    with TestClient(main.app) as c:
        yield c


@pytest.fixture(autouse=True)
def empty_intakes():
    asyncio.run(intakes.delete_many({}))
    yield


def headers(client, route, body):
    r = client.post(f"/api/gact/auth/{route}/login", json=body)
    assert r.status_code == 200, r.text
    data = r.json()
    v = client.post("/api/gact/auth/verify-mfa", json={"challenge_id": data["challenge_id"], "code": data["dev_code"]})
    assert v.status_code == 200, v.text
    return {"Authorization": f"Bearer {v.json()['access_token']}"}


@pytest.fixture()
def zain(client):
    return headers(client, "hcm-staff", {"staff_id_or_email": "GL-0142", "password": PASSWORD})


@pytest.fixture()
def janet(client):
    return headers(client, "hcm-staff", {"staff_id_or_email": "GL-0007", "password": PASSWORD})


@pytest.fixture()
def bernard(client):
    return headers(client, "hcm-staff", {"staff_id_or_email": "GL-0001", "password": PASSWORD})


def test_save_a_draft_then_read_it_back(client, zain):
    r = client.post(URL, json={"problem": "  Site data is typed twice  ", "voice_fields": ["problem"]}, headers=zain)
    assert r.status_code == 201, r.text
    draft = r.json()
    assert draft["status"] == "draft" and draft["account_id"] == "acc-zi" and draft["module"] == "Prove and define"
    assert draft["problem"] == "Site data is typed twice" and draft["voice_fields"] == ["problem"]

    got = client.get(f"{URL}/{draft['id']}", headers=zain)
    assert got.status_code == 200 and got.json()["problem"] == "Site data is typed twice"
    stored = asyncio.run(intakes.find_one({"_id": draft["id"]}))
    assert stored["account_id"] == "acc-zi" and stored["module"] == "Prove and define"


def test_update_a_draft_then_submit(client, zain):
    draft = client.post(URL, json={"problem": "Site data is typed twice"}, headers=zain).json()
    early = client.post(f"{URL}/{draft['id']}/submit", headers=zain)
    assert early.status_code == 422
    assert set(early.json()["detail"]["missing"]) == {"Named user", "Business owner", "GCOM trace", "Research cap"}

    rest = {k: v for k, v in COMPLETE.items() if k != "problem"} | {"tier": "T2"}
    upd = client.patch(f"{URL}/{draft['id']}", json=rest, headers=zain)
    assert upd.status_code == 200 and upd.json()["tier"] == "T2" and upd.json()["problem"] == "Site data is typed twice"

    sub = client.post(f"{URL}/{draft['id']}/submit", headers=zain)
    assert sub.status_code == 200 and sub.json()["status"] == "submitted" and sub.json()["submitted_at"]

    # Submitted intakes are frozen.
    assert client.patch(f"{URL}/{draft['id']}", json={"tier": "T3"}, headers=zain).status_code == 409
    assert client.delete(f"{URL}/{draft['id']}", headers=zain).status_code == 409
    assert client.post(f"{URL}/{draft['id']}/submit", headers=zain).status_code == 409


def test_submit_on_create(client, zain):
    r = client.post(URL, json={**COMPLETE, "submit": True}, headers=zain)
    assert r.status_code == 201 and r.json()["status"] == "submitted"
    refused = client.post(URL, json={"problem": "Only a problem", "submit": True}, headers=zain)
    assert refused.status_code == 422
    assert asyncio.run(intakes.count_documents({})) == 1


def test_each_account_sees_only_its_own(client, zain, janet):
    mine = client.post(URL, json={"problem": "Zain's problem"}, headers=zain).json()
    client.post(URL, json={"problem": "Janet's problem"}, headers=janet)
    client.post(URL, json={**COMPLETE, "submit": True}, headers=zain)

    listing = client.get(URL, headers=zain).json()
    assert listing["total"] == 2 and {i["account_id"] for i in listing["items"]} == {"acc-zi"}
    drafts = client.get(URL, params={"status": "draft"}, headers=zain).json()
    assert drafts["total"] == 1 and drafts["items"][0]["id"] == mine["id"]

    # Another account cannot read, change or delete it; it looks as if it does not exist.
    assert client.get(f"{URL}/{mine['id']}", headers=janet).status_code == 404
    assert client.patch(f"{URL}/{mine['id']}", json={"problem": "Taken over"}, headers=janet).status_code == 404
    assert client.delete(f"{URL}/{mine['id']}", headers=janet).status_code == 404
    assert client.get(f"{URL}/{mine['id']}", headers=zain).json()["problem"] == "Zain's problem"


def test_delete_a_draft(client, zain):
    draft = client.post(URL, json={"problem": "Not needed"}, headers=zain).json()
    assert client.delete(f"{URL}/{draft['id']}", headers=zain).status_code == 204
    assert client.get(f"{URL}/{draft['id']}", headers=zain).status_code == 404


def test_module_access_is_enforced(client):
    assert client.get(URL).status_code == 401
    viewer = headers(client, "client", {"email": "viewer@nmca.test", "password": PASSWORD})
    r = client.post(URL, json={"problem": "x"}, headers=viewer)
    assert r.status_code == 403 and "Prove and define" in r.json()["detail"]
    dev = headers(client, "developer", {"email": "dev@xassio.test", "password": PASSWORD})
    assert client.get(URL, headers=dev).status_code == 403


def test_bad_values_are_refused(client, zain):
    too_long = client.post(URL, json={"problem": "x" * 281}, headers=zain)
    bad_tier = client.post(URL, json={"tier": "T9"}, headers=zain)
    bad_cap = client.post(URL, json={"research_cap_usd": 0}, headers=zain)
    unknown = client.post(URL, json={"account_id": "acc-bg"}, headers=zain)
    assert [r.status_code for r in (too_long, bad_tier, bad_cap, unknown)] == [422] * 4


def test_the_ceo_opens_and_edits_every_project_but_deletes_only_their_own(client, zain, bernard):
    theirs = client.post(URL, json={"problem": "Zain's problem"}, headers=zain).json()
    client.post(URL, json={"problem": "The CEO's own"}, headers=bernard)
    listed = client.get(URL, headers=bernard).json()
    assert listed["total"] == 2 and {i["problem"]: i["owner"] for i in listed["items"]} == {"Zain's problem": "Zain Israr", "The CEO's own": ""}
    assert client.get(f"{URL}/{theirs['id']}", headers=bernard).status_code == 200
    assert client.patch(f"{URL}/{theirs['id']}", json={"problem": "Clearer"}, headers=bernard).json()["problem"] == "Clearer"
    # It is still Zain's project.
    assert client.get(f"{URL}/{theirs['id']}", headers=zain).json()["problem"] == "Clearer"
    assert client.delete(f"{URL}/{theirs['id']}", headers=bernard).status_code == 404
    assert [i["problem"] for i in client.get(URL, headers=zain).json()["items"]] == ["Clearer"]
