# Y.P.I.A. architecture

How the pieces fit together, and the rules the code is built to keep. For setup, see the [README](../README.md).

## Overview

```mermaid
flowchart LR
  B[Browser] -->|pages| N[nginx]
  N -->|"/ (pages)"| F[Flask + gunicorn]
  N -->|"/api"| X[Express API]
  F -. "who is signed in?" .-> X
  X --> P[(PostgreSQL)]
  X --> G[Google Gemini]
  X --> E[ElevenLabs]
  X --> R[RxNorm]
```

| Part | Where | Job |
|---|---|---|
| Website | `app.py`, `templates/`, `static/` | Serves the pages. Before rendering a page that shows care data, it asks the API who the session cookie belongs to and redirects if nobody (or the wrong kind of account) is signed in. Sets a strict Content-Security-Policy, so templates contain no inline scripts (CI checks this). In development it also forwards `/api/*` to Express; in production nginx does. |
| API | `backend/src` (Express 5, TypeScript, run with `tsx`) | All application logic: sessions, the family circle, documents, schedule, tasks, voice tools, games. Requests are validated with zod. |
| Database | PostgreSQL 17 | Everything both sides share. Schema in `backend/db/migrations/`. |
| AI and data services | Gemini, ElevenLabs, RxNorm | Gemini reads documents, writes trivia, reviews calendar points and suggests facts to remember. ElevenLabs runs the voice assistant. RxNorm matches medication names. |

The parent's pages are plain ES modules (`static/js/parent/`). The family dashboard (`static/js/caregiver/`) is a small single-page app: `store.js` holds the loaded data, and each view in `views/` renders from it.

## Rules the code keeps

These are the decisions that the tests protect. Change them only on purpose.

1. **AI reads the paperwork; people confirm the care.** Gemini output is never treated as medical fact. Nothing from a document changes medications, appointments or "What changed" until the parent reviews it and confirms it.
2. **A medication on a document is not a medication she takes.** Appearing in a document does not mean started, and missing from one does not mean stopped. Only an explicit status (started, changed, stopped) produces a change. RxNorm matching never decides whether a medication is active. Unclear cases are left unchanged.
3. **No invented dates.** An appointment is created only from an explicit date and time. "Follow up next month" stays an instruction.
4. **The parent decides who sees her care.** A family member who signs up creates a *pending* request. Only the parent can approve or decline it, and she can remove someone later.
5. **The server decides who you are.** Identity comes from the session, never from the request body or query string.
6. **Secrets and medical text stay out of logs.** Provider errors are sanitized before logging, and users only ever see fixed, friendly messages.

## Sign-in and sessions (`session.ts`, `services/auth.ts`)

- Passwords are hashed with bcrypt (12 rounds). Unknown emails are compared against a dummy hash, so response time does not reveal whether an account exists.
- Signing in creates a random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` when `COOKIE_SECURE=true`). The `sessions` table stores only its SHA-256 hash. Sessions last 14 days, and signing out deletes the row.
- Every `/api` route except health, login, signup, logout, session and demo start requires a live session. Any `userId` in a request is **overwritten** with the signed-in user's id, so route code cannot be pointed at someone else's data.
- `protection.ts` adds per-IP rate limits (sign-in, sign-up, demo, uploads), a same-origin check on state-changing requests (`PUBLIC_ORIGIN` lists the allowed origins), and security headers.

## The family circle (`services/family.ts`)

`parent_relationships` links a family member to a parent with status `pending`, `approved`, `declined` or `revoked`. Every caregiver route resolves parent ids through approved links only. A pending family member can sign in and sees a "waiting for approval" screen, but no data. `testAuthAndAccess.ts` covers the unrelated, pending, declined, revoked and substituted-id cases.

## Document pipeline

```
upload → validate → Gemini extraction → zod schema → RxNorm → saved as "needs_confirmation"
       → parent reviews, edits or removes items → confirm → reconcile → confirmed care record
       → "What changed" and the family's views
```

- **Upload** (`POST /api/documents`): PDF, JPG or PNG up to 15 MB. The file type is checked by its content, not only its name. Each failure has its own code and message (`services/uploadValidation.ts`): unsupported, too large, unreadable, AI not configured, AI unavailable, bad AI output, or save failed. The file itself is not stored; only the extraction is.
- **Extraction** (`services/gemini.ts`, `documentExtractor.ts`): structured JSON output, validated against `schemas.ts`. Gemini falls back through a list of models and retries temporary failures (429, 5xx). Retries never create extra rows.
- **Review** (`GET /api/parent/documents/:id/review`): the parent sees "Here's what I found. Please check it", and can edit or remove any item.
- **Confirm** (`POST /api/documents/:id/confirm`, `services/documentConfirmation.ts`): one transaction with a row lock. It saves the reviewed data, runs `reconcileCareState` (a pure function, unit tested) and applies the result. Confirming twice is a no-op.
- **What the family sees** (`services/caregiverDocuments.ts`): only reviewed data from confirmed documents. An unconfirmed document is listed with its status, but its extracted contents are never sent to the family.
- **What changed** (`services/processCareUpdate.ts`): compares the parent's last two confirmed documents.

Synthetic test documents are in `backend/samples/synthetic/`.

## Voice assistant (`static/js/parent/voice.js`, `services/voiceConversations.ts`)

The browser asks the API for a signed ElevenLabs URL (the API key never reaches the browser) and talks to the agent directly. The agent's tools call back into the API: next appointment, current medications, latest changes, background, and "ask my family". The last one creates a task on the family's list. After a conversation, the transcript is synced and Gemini suggests facts worth remembering. `memoryReview.ts` checks each suggestion before it is saved.

## Public demo (`services/demoSandbox.ts`, `services/demoFamily.ts`)

"Susan's view" and "Mike's view" on the sign-in page (and signing in with a demo email) create a **sandbox**: a private copy of the Carter family, made in one transaction. Every user and parent row points at the sandbox, and demo people can only be linked to each other, so one visitor's changes are invisible to everyone else. All dates are relative to today. Sandboxes expire after `DEMO_TTL_MINUTES` (default 120), and deleting the sandbox row cascades to everything in it.

Paid calls are capped by `services/usageBudget.ts`: each sandbox gets a few document readings and voice sessions, and each kind of call has a daily ceiling for the whole server. Both checks are single atomic SQL statements. When a cap is reached, the feature says so plainly.

## Database and migrations (`migrate.ts`, `backend/db/migrations/`)

Numbered SQL files (`0001_baseline.sql`, `0002_…`). Each runs once, in its own transaction, recorded with a checksum in `schema_migrations`. A Postgres advisory lock stops two servers from migrating at the same time. The server migrates on start, and `npm run db:setup` does the same by hand. `backend/db/legacy-migrations/` holds the hackathon-era scripts for reference only.

## Tests and CI

- `npm test` (in `backend/`) runs all 16 suites against a fresh database: `TEST_DATABASE_URL` if set, or a throwaway embedded Postgres otherwise. The runner refuses to wipe a database whose name does not contain "test".
- `python -m unittest test_app` tests the website: page guards, the proxy and the headers.
- GitHub Actions (`.github/workflows/ci.yml`) runs the typecheck, the backend suites on Postgres 17, a production dependency audit, the Flask tests and the no-inline-script check on every push and pull request.

## Configuration

Backend (`backend/.env`, git-ignored and never committed):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` (or `TIMESCALE_SERVICE_URL`) | Postgres connection. Remote hosts use TLS. |
| `GEMINI_API_KEY` | Document reading, trivia, calendar points, memory suggestions |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID` | Voice assistant |
| `PUBLIC_ORIGIN` | Site origin(s) allowed to make changes, e.g. `https://example.org` |
| `COOKIE_SECURE=true` | Only send the session cookie over HTTPS (set in production) |
| `HOST`, `PORT` | Where the API listens (default `127.0.0.1:3000`) |
| `TZ` | Timezone used for appointment times (set to the family's timezone) |
| `DEMO_TTL_MINUTES`, `DEMO_MAX_ACTIVE`, `DEMO_PER_CLIENT_PER_HOUR`, `DEMO_RATE_PER_HOUR` | Demo limits |
| `BUDGET_DAILY_<KIND>`, `BUDGET_DEMO_<KIND>` | Spending caps for paid calls |

Website: `BACKEND_URL` (default `http://127.0.0.1:3000`) and `PORT`.

## Production layout

One small Linux server: nginx terminates HTTPS (Let's Encrypt), sends `/api/` to Express on `127.0.0.1:3000` with the `X-Forwarded-*` headers (Express trusts the loopback proxy), and sends everything else to gunicorn serving Flask on `127.0.0.1:5000`. Both run as systemd services, and Postgres runs on the same machine. Nothing but nginx listens on a public port.

## Known gaps

- No password reset, email verification or account deletion screen yet.
- Appointment times use the server's timezone (`TZ`), not a per-parent timezone.
- Rate limits are kept in memory, which is right for one API process but not for several.
- There is no "rejected" document status. Cancelling a review simply leaves the document unconfirmed.
- This is a prototype. It is not a medical device and is not ready for real patient data.
