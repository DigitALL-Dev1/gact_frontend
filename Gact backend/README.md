# GACT backend

FastAPI service. The GACT sign-in API is in `api/gact_auth.py`; the older GINFINIA auth in `api/auth.py` is unchanged.

## Run

```
pip install -r requirements-dev.txt
python dev_server.py            # in-memory database, demo accounts, codes shown on screen
python dev_server.py --atlas    # the GACT database in MongoDB and SMTP from .env; codes are emailed
python main.py                  # real settings from .env
python -m pytest tests -q       # tests, in memory
```

API docs: http://127.0.0.1:8001/docs

## GACT sign-in API

All under `/api/gact/auth`:

| Method and path | Who | What happens |
| --- | --- | --- |
| `POST /hcm-staff/login` | GREEN staff, HCM staff ID (GL-0142) or email + password | Returns a challenge; a 6-digit code is emailed |
| `POST /client/login` | Client email + password | Same; refused if the invitation has expired |
| `POST /developer/login` | External developer email + password | Same; refused if the invitation has expired |
| `POST /google` | Google ID token from "Continue with Google Workspace" | Verified with Google; must be a GREEN Workspace domain; returns a session directly |
| `POST /verify-mfa` | `challenge_id` + `code` | Returns a session (access token + account) |
| `GET /me` | Bearer token | The account, its role and its modules |

Rules: the same message for unknown accounts, wrong passwords and accounts of another type; 5 failed passwords lock the account for 15 minutes; codes expire after 5 minutes and allow 5 tries; only a keyed hash of each code is stored.

## Accounts and module access

Accounts live in the MongoDB database `GACT` (setting `GACT_DATABASE_NAME`), collections `accounts` and `mfa_challenges`, separate from GINFINIA's `users`.

Each account has `account_type` (`staff`, `client`, `developer`), a `role`, and optionally its own `modules` list. Without one, it gets its type's default from `api/access.py`:

- staff: every module
- client: Home, Run and value, Programmes, GDOC, Settings
- developer: Home, Build, Develop, Verify and test, GCOM, Settings

The frontend shows only those modules. For new APIs, protect a route with `Depends(require_module("Build"))` from `api/gact_auth.py`.

## Intake API (S05, Prove and define)

All under `/api/gact/intakes`, with a Bearer token. Only accounts with the `Prove and define` module can use it (staff by default; clients and developers get 403). Each intake is stored in the `intakes` collection with the `account_id` of its author and its `module`, and every route only finds the caller's own intakes, so another person's intake answers 404.

| Method and path | What happens |
| --- | --- |
| `POST /` | Saves a new intake as a draft; with `"submit": true` it is submitted at once (422 if required fields are missing) |
| `GET /` | Your intakes, newest first; `?status=draft` or `submitted`, `limit`, `skip` |
| `GET /{id}` | One of your intakes |
| `PATCH /{id}` | Changes a draft; send only the fields that change, `null` clears one |
| `POST /{id}/submit` | Submits a draft for G0; 422 lists the missing fields in `detail.missing` |
| `DELETE /{id}` | Deletes a draft |

Submitted intakes cannot change or be deleted (409). Fields, with the frontend form name in brackets: `problem` (problem, at most 280 characters), `named_user` (user), `business_owner` (owner), `gcom_objective` (objective), `tier` (T1, T2 or T3, optional), `research_cap_usd` (cap, above 0), `voice_fields` (fields filled from a confirmed voice transcript). All but `tier` and `voice_fields` are required to submit.

## Settings

See `.env.example`. For Google sign-in, create an OAuth client ID (Web application) in Google Cloud, add the frontend origin (for example http://localhost:5173) to its authorised JavaScript origins, then set `GOOGLE_CLIENT_ID` here and `VITE_GOOGLE_CLIENT_ID` in the frontend. `GOOGLE_WORKSPACE_DOMAINS` lists the Workspace domains allowed.

The Express BRD writer (`/api/gact/brd`) uses Claude: set `ANTHROPIC_API_KEY`, and optionally `ANTHROPIC_MODEL` (default `claude-opus-5-5`).

## Demo accounts

Also added to the `GACT` database in MongoDB. Their `.test` addresses cannot receive email, so in-memory `dev_server.py` shows their code on screen; with `--atlas` codes are emailed, so give an account a real address to use it there.

Password for all: `Gact-demo-2026`. The addresses use the reserved `.test` domain, so no email can reach anyone.

| Account | Sign in with | Role |
| --- | --- | --- |
| HCM staff | `GL-0001` or bernard.george@greendigitall.test | CEO |
| HCM staff | `GL-0007` or janet.james@greendigitall.test | Key holder |
| HCM staff | `GL-0142` or zain.israr@greendigitall.test | Builder |
| Client | viewer@nmca.test | Client viewer |
| Developer | dev@xassio.test | External developer |
| Developer, expired invitation | old@contractor.test | Refused |
