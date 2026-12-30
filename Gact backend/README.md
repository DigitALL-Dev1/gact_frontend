# GACT backend

FastAPI service. The GACT sign-in API is in `api/gact_auth.py`; the older GINFINIA auth in `api/auth.py` is only served in development (`APP_ENV=development`). Online, copy `.env.example` to `.env` and fill it in.

## Run

```
pip install -r requirements-dev.txt
python dev_server.py            # in-memory database, demo accounts, codes shown on screen
python dev_server.py --atlas    # the GACT database in MongoDB and SMTP from .env; codes are emailed
python main.py                  # real settings from .env, as online: needs a safe SECRET_KEY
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

## Express screens API

`/api/gact/screens/{intake_id}`, for the signed-in account's own intakes. One screen set per intake is kept in the `screen_sets` collection.

| Route | What it does |
| --- | --- |
| `POST /plan` | 1. Claude reads the saved BRD, works out the screens it needs and stores them. Run again after a BRD change; screens that stay keep their drawings |
| `POST /generate` | 2. Claude draws the screens, streamed as server-sent events. Body `{}` draws every screen not drawn yet; `{"screen_ids": [...]}` draws those |
| `GET /` (no trailing path) | The stored set, with requirements no screen covers and whether the BRD changed |
| `PUT /list` | Saves the reviewed list (rename, add, remove, reorder) |
| `POST /items/{id}/change` | Claude proposes a change to one screen; nothing is stored |
| `PUT /items/{id}` | Stores a new revision of one screen |
| `POST /approve` | CEO only, when every screen is generated |

Every phone screen also gets a desktop version (`version_of` names its phone screen), drawn after it and from it. Set `desktop: false` on a screen in `PUT /list` to leave it out.

Stream events: `start`, then for each screen `screen_start`, `element` (one building block) and `screen_done` or `screen_error`, then `done` or `failed`. Each finished screen is stored at once, so closing the stream keeps it. Behind nginx, leave the `X-Accel-Buffering: no` header in place and allow a read timeout above 15 seconds.

## Express PRD API

`/api/gact/prd/{intake_id}`, for the signed-in account's own intakes. Needs a saved BRD and generated screens (409 otherwise).

| Route | What it does |
| --- | --- |
| `POST /outline` | Claude drafts the PRD outline from the BRD and the screens |
| `POST /document` | Body: the reviewed outline. Claude writes the PRD, streamed as server-sent events: `start`, `title`, `section`, `block`, then `done` with the finished document, or `error` |
| `GET /` (no trailing path) | The saved PRD; `outdated` is true when the BRD or a screen changed since it was written |
| `PUT /` (no trailing path) | Saves the PRD from the editor |

The screen figures, screen inventory, requirement ids and traceability table are made from the stored screens, not by Claude. Every PRD has the sections Screen inventory, Screen designs, Functional requirements, and Acceptance and traceability, even if the outline leaves them out.

## Express architecture API

`/api/gact/architecture/{intake_id}`, for the signed-in account's own intakes. Needs a saved BRD; the screens and PRD are used too when they are saved.

| Route | What it does |
| --- | --- |
| `POST /design` | Claude designs the architecture, streamed: `start`, `stage` (design, check, improve), `part` (items of one list), then `done` with the stored architecture, or `error` |
| `GET /` (no trailing path) | The stored architecture with its checks; `outdated` is true when the BRD or PRD changed since |
| `POST /change` | Claude proposes a change, streamed, ending in `proposal`; nothing is stored |
| `PUT /` (no trailing path) | Stores a new revision (an accepted change or a restore) and makes it a draft again |
| `POST /approve` | Approves the revision; refused while a "must" check fails or the BRD changed |

`check()` holds the rules: requirement coverage, connected parts, private data stores, one front door, backups, DX1 technology only, a plan for failures, and user flows that follow real connections. When one fails, Claude improves the design once with the findings.

## Express plan API and project access

`/api/gact/plan/{intake_id}`. Needs a saved BRD; the screens, PRD and architecture are used too when they are saved.

| Route | What it does |
| --- | --- |
| `POST /estimate` | Claude lists the build tasks with best, likely and worst hours, streamed: `start`, `tasks`, then `done` or `error` |
| `GET /` (no trailing path) | The plan, its settings and decisions; `outdated` is true when a document changed since |
| `PUT /tasks`, `PUT /settings` | Save the reviewed tasks, and the forecast settings and scenarios |
| `POST /request`, `DELETE /request?revision=` | Send the chosen plan to the CEO with its cost and time, or take it back. Changing the tasks or estimating again also takes it back |
| `POST /decision` | CEO only: Go (with baseline and cap), No-go or Pivot (with a reason). A Go locks the plan until a Pivot |

Costs and dates are calculated in the browser from the tasks (`src/data/planModel.ts`, where the assumptions are listed).

**Who can open a project:** people open their own; the CEO opens and edits every project (`project_access` in `api/gact_intake.py`), and `GET /api/gact/intakes` lists them all for the CEO with the owner's name. Only the owner can delete a draft.

## Approvals API

`GET /api/gact/approvals` lists the plans and releases sent to the CEO (`waiting`) and the answers (`answered`, the latest for each project): everyone's for the CEO, your own for others. `GET /api/gact/approvals/count` gives the number waiting. Sending and answering happen in the plan and release APIs.

## Express build board API

`/api/gact/build/{intake_id}`: the tasks of the approved plan, kept in the `builds` collection.

| Route | What it does |
| --- | --- |
| `GET /` (no trailing path) | The board with totals: done, stuck, spent, cap and the expected cost at the end |
| `POST /sync` | Puts the approved tasks on the board; after a new Go it updates them and keeps people, steps and costs |
| `PATCH /tasks/{id}` | Who does the task |
| `POST /tasks/{id}/move` | To do, Building, Testing, Checking, Done; sending back needs a reason |
| `POST /tasks/{id}/stuck` | Marks a task as stuck with the reason, or clears it |
| `POST /tasks/{id}/work`, `DELETE /tasks/{id}/work/{entry}` | Records hours and other costs, or removes a wrong entry |

The API refuses to move tasks without a Go, to start a task without a person or once the cap is reached, and to let the person who built a task approve it.

## Express test centre API

`/api/gact/tests/{intake_id}`: a checklist written by Claude, done by people, kept in the `test_lists` collection. Needs a saved BRD; the PRD, screens and architecture are used too when they are saved.

| Route | What it does |
| --- | --- |
| `POST /write` | Claude writes the checklist, streamed: `start`, `tests`, then `done` or `error`. Run again after a PRD change: unchanged tests keep their results, tests added by hand stay |
| `GET /` (no trailing path) | The checklist, its totals, what blocks release and whether the BRD or PRD changed |
| `POST /items`, `PATCH /items/{id}`, `DELETE /items/{id}` | Add, change or remove a test. Changing the steps or the expected result clears the result |
| `POST /items/{id}/result` | Pass or Fail by a named person; Fail needs a note and puts a fix task on the build board |
| `POST /items/{id}/fix` | Makes the fix task later, when there was no board at the time |
| `POST /waiver` | CEO only: release anyway, with a reason. It covers the open tests of that moment, not later failures |

Ready to release means every "must" test passed, or is covered by a waiver. Claude never sets a result.

## Express release API

`/api/gact/release/{intake_id}`: the last checks and the history of versions, kept in the `releases` collection.

| Route | What it does |
| --- | --- |
| `GET /` (no trailing path) | The checks as they are now, the version in preparation and the versions that were online |
| `PUT /draft` | Saves the version number, what is new and how to go back |
| `POST /notes` | Claude drafts what is new; nothing is stored |
| `POST /request`, `DELETE /request?version=` | Send the version to the CEO when every required check is green, or take it back. Saving new text also takes it back |
| `POST /refuse` | CEO only: ask for changes, with a reason |
| `POST /approve` | CEO only, when every required check is green; the checks are kept with the approval |
| `POST /reopen` | Changes an approved version again; it needs a new approval |
| `POST /live`, `POST /back` | A person put the version online, or took it back with a reason |

The checks come from the plan, the build board and the test centre and cannot be set by hand. They are read again when a version goes live. The API records releases; it does not deploy anything.

## Express operate and value API

`/api/gact/value/{intake_id}`: did the product help, kept in the `value_checks` collection.

| Route | What it does |
| --- | --- |
| `GET /` (no trailing path) | Goals with progress, problems, decisions and the next review date |
| `POST /goals/draft` | Claude reads the goals from the BRD and PRD and adds the ones that are not there yet; it never fills in a missing number |
| `POST /goals`, `PATCH /goals/{id}`, `DELETE /goals/{id}` | Add, change or remove a goal |
| `POST /goals/{id}/numbers`, `DELETE /goals/{id}/numbers/{n}` | Record a measured number, or remove a wrong one |
| `POST /problems`, `POST /problems/{id}/solve` | Report a problem, with a fix task on the build board when wanted, and say how it was solved |
| `POST /decision` | CEO only, once the product was online: continue, scale, fix or retire |

A review is due three months after the product first went online, and then three months after each decision.

## GCOM inbox API

`/api/gact/mail`: every person's own mailbox (GCOM module). People see only emails they sent or received; the CEO has no way into other mailboxes.

| Route | What it does |
| --- | --- |
| `GET /threads?folder=&project=&q=&page=` | One page of `inbox`, `starred`, `sent`, `archive`, `trash` or `all`, with the unread and draft counts |
| `GET /unread` | The unread count, for the menu |
| `PATCH /threads` | Read, star, move or link conversations to a project |
| `GET /threads/{id}`, `DELETE /threads/{id}` | A conversation; delete it for good once it is in the trash |
| `POST /send` | Send an email. The `key` makes sure that pressing twice sends once |
| `GET /drafts`, `PUT /drafts/{key}`, `DELETE /drafts/{key}` | Drafts |
| `POST /files?name=`, `GET /files/{id}`, `DELETE /files/{id}` | Files, 5 MB each, always sent as a download |
| `POST /threads/{id}/read`, `POST /threads/{id}/jobs`, `POST /write` | Claude summarises, finds jobs and drafts; a person puts a job on the build board and presses Send |
| `GET /people` | People in GACT with a mailbox |

### Email with people outside GACT

Off until both settings are in `.env`; restart the API after that. It never runs with the in-memory database.

| Setting | Meaning |
| --- | --- |
| `GCOM_MAIL_ADDRESS` | The one shared mailbox for all projects. Use a new mailbox, not a personal one: all GREEN staff see new emails sent to it |
| `GCOM_MAIL_PASSWORD` | Its app password (Google account, Security, App passwords; needs 2-step verification) |
| `GCOM_SMTP_HOST`, `GCOM_SMTP_PORT`, `GCOM_IMAP_HOST` | Optional, Gmail by default |

Outgoing email leaves from the shared address with the sender's name. New email is fetched every 30 seconds; the first check only remembers
where the mailbox ends, so old emails are not copied. `python check_mail.py` tells whether sending and receiving work. An answer goes to the people of that conversation, and any other new email to all GREEN staff.

## Settings

See `.env.example`. For Google sign-in, create an OAuth client ID (Web application) in Google Cloud, add the frontend origin (for example http://localhost:5173) to its authorised JavaScript origins, then set `GOOGLE_CLIENT_ID` here and `VITE_GOOGLE_CLIENT_ID` in the frontend. `GOOGLE_WORKSPACE_DOMAINS` lists the Workspace domains allowed.

The Express BRD writer (`/api/gact/brd`) uses Claude: set `ANTHROPIC_API_KEY`, and optionally `ANTHROPIC_MODEL` (default `claude-opus-5-5`). The PRD writer, the AI architect and the screen designer use the same key and model; set `ANTHROPIC_SCREEN_MODEL` to give it a different model.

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
