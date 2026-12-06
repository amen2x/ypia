# Y.P.I.A. (Your Parent Is Aging)

**One calm place where an aging parent stays independent and her family stays close.**

Built by a team of four at **TigerHacks 2026**, with team-reported awards for **Best Use of ElevenLabs** and **Best Domain Name**. Official prize wording awaits confirmation.

**[Run the portfolio demo locally](#run-it-locally)** and press *Susan's view* or *Mike's view*. No sign-up needed, and each visitor gets a private copy of the sample family.

[![CI](https://github.com/amen2x/ypia/actions/workflows/ci.yml/badge.svg)](https://github.com/amen2x/ypia/actions/workflows/ci.yml)

| The family's dashboard | The parent's home |
|---|---|
| ![Mike's overview: Susan's requests, upcoming events and recent confirmed changes](docs/images/family-overview.png) | ![Susan's home: a family request to approve, her day, her medicines and the voice assistant](docs/images/parent-home.png) |

---

## Contents
- [What it does](#what-it-does)
- [Our story](#our-story)
- [Try it](#try-it)
- [How it works](#how-it-works)
- [Run it locally](#run-it-locally)
- [Tests](#tests)
- [Deployment](#deployment)
- [Security and privacy](#security-and-privacy)
- [Limitations](#limitations)
- [The team](#the-team)
- [AI acknowledgment](#ai-acknowledgment)

---

## What it does

Y.P.I.A. has two sides that share one care record.

### For the parent: large text, few steps, a voice when typing is hard
- **Talk to Y.P.I.A.** (ElevenLabs voice agent). She can ask "What's my next appointment?", "What medicines do I take?" or "What changed at my last visit?", or ask for help ("Could someone drive me to my recheck?"). Requests go straight to her family's task list. After a conversation, Gemini suggests facts worth remembering, and each one is checked before it is saved.
- **Add a document.** She photographs or uploads a prescription, visit summary or appointment letter. Gemini reads it, medication names are matched with RxNorm, and she sees *"Here's what I found. Please check it"*. She can edit or remove anything before she confirms. Nothing reaches her care record until she does.
- **Her day and her medicines**, from confirmed records only.
- **She decides who sees her care.** When a relative signs up, she gets a "Yes, allow / Not now" card. She can remove anyone later.
- **Brain games:** trivia about her own life and interests (written by Gemini, with a built-in backup), Sudoku and Solitaire. Timing and accuracy are recorded quietly.

### For the family: one place instead of a dozen phone calls
- **Overview:** what needs attention, what's coming up and what recently changed, with a weekly check-in streak.
- **Tasks:** her requests and the family's own tasks, with due dates and times.
- **Schedule:** her calendar, with attended or missed status and motivational activity points reviewed by Gemini. Add any event to Google Calendar, or download it as an `.ics` file.
- **Medications** and **Documents:** confirmed information only. A document she hasn't reviewed yet is shown as "Awaiting confirmation", never as fact.
- **Changes:** what differs between her last two confirmed visit documents, plus talking points for the next visit (copy or print).
- **Notes:** what she enjoys and how she likes her day, which the voice assistant also draws on.

| What changed, and talking points | Her documents, reviewed before saving | On a phone |
|---|---|---|
| ![Changes view with talking points](docs/images/family-changes.png) | ![Susan's documents, one waiting for her review](docs/images/parent-documents.png) | ![Susan's home on a phone](docs/images/parent-phone.png) |

---

## Our story
Ten years ago, I watched my great-grandmother slowly decline, both mentally and physically. Like many families, we felt it together, especially my mother and grandmother, who carried much of her care. They kept track of her doctor's appointments, sorted through insurance paperwork and phone calls, and made sure nothing slipped through the cracks, all while managing their own jobs and lives. That experience stayed with me. Our elders deserve dignity, autonomy, and connection in the later years of their lives, and so do the children and grandchildren who care for them. That is why our team chose to build this project for TigerHacks.

Aging often starts with small changes: a missed pill, a forgotten appointment, a word that takes longer to find. Parents tend to brush it off, and children who live far away usually find out only when something goes wrong. We designed for two people at once: the parent, whose side had to be simple and respectful, and the adult child, whose side had to fit on one calm page. Our guiding rules were **AI helps, but people decide**, and **connection, not surveillance**: no location tracking, and nothing shared without the parent's yes.

| Our first idea map | How we planned to measure it |
|---|---|
| ![Idea map](docs/images/idea-map.png) | ![How we measure](docs/images/how-we-measure.png) |

---

## Try it

On the local sign-in page, press **Susan's view** (the parent) or **Mike's view** (her son). The sample family is Susan Carter, 74, her son Mike, and her granddaughter Emma, who has asked to join and is waiting for Susan to say yes. The banner at the top switches between them.

Things to try:
1. As **Susan**, approve Emma, then switch to **Emma** and see her dashboard appear.
2. As **Susan**, open *Documents* → *Review and confirm* on the heart-clinic letter, then switch to **Mike** and find the new appointment in his *Schedule*.
3. As **Mike**, open *Changes* for the dose change and the talking points.

You can also sign in with the demo accounts directly. Each sign-in starts a fresh private copy that resets after two hours:

| Person | Email | Password |
|---|---|---|
| Susan (parent) | `parent@gmail.com` | `123345678` |
| Mike (son, approved) | `child@gmail.com` | `123345678` |
| Emma (granddaughter, waiting) | `emma.carter@example.com` | `123345678` |

To use your own accounts, sign up the parent first, then the family member with the parent's email. The parent approves the request from her home screen.

---

## How it works

```mermaid
flowchart LR
  B[Browser] -->|HTTPS| F[Flask + gunicorn]
  F -->|/api| X[Express + TypeScript]
  X --> P[(PostgreSQL)]
  X --> G[Gemini]
  X --> E[ElevenLabs]
  X --> R[RxNorm]
```

- **Website:** Flask and Jinja templates with plain JavaScript modules. No build step. Pages that show care data are guarded on the server, and a strict Content-Security-Policy is set.
- **API:** Express 5 and TypeScript, with zod validation. It owns sessions, the family circle, the document pipeline, the schedule, tasks, voice tools and games.
- **Database:** PostgreSQL 17 with versioned migrations that run on start.
- **AI and data:** Google Gemini (document reading, trivia, calendar points, memory suggestions), ElevenLabs (voice agent) and RxNorm (medication names).

The document pipeline, sessions, demo sandboxes and spending caps are explained in **[docs/architecture.md](docs/architecture.md)**.

**Stack:** Python · Flask · gunicorn · Node.js · Express · TypeScript · zod · PostgreSQL · Google Gemini · ElevenLabs · RxNorm · GitHub Actions · Docker

---

## Run it locally

**You need** Node.js 22.9+ and Python 3.9+. You don't need a database: `npm run dev:local` downloads Postgres and runs it inside the project folder.

```sh
git clone https://github.com/amen2x/ypia.git && cd ypia

# Terminal 1: API on :3000, with its own Postgres on :5433 (data in backend/.local-db/)
cd backend && npm install && npm run dev:local

# Terminal 2: website on :5000
python3 -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt && python app.py
```

Open http://127.0.0.1:5000 and press **Susan's view**. (On a Mac use `127.0.0.1`, not `localhost`, because AirPlay also uses port 5000.) Alternatively, `./setup.sh` or `setup.bat` installs everything and starts both servers.

Everything works without API keys except voice, document reading and Gemini-written trivia, which falls back to its built-in questions. To enable them, create `backend/.env`:

```sh
GEMINI_API_KEY=...
ELEVENLABS_API_KEY=...
ELEVENLABS_AGENT_ID=...
# Only when not using dev:local:
DATABASE_URL=postgres://user:password@host:5432/ypia
```

`.env` files are git-ignored; never commit keys. With your own database, `cd backend && npm run db:setup` applies the migrations (the server also does this when it starts), and `npm start` runs the API. Every setting is listed in [docs/architecture.md](docs/architecture.md#configuration).

---

## Tests

```sh
cd backend && npm run typecheck && npm test   # 16 suites on a fresh, throwaway Postgres
python -m unittest -v test_app                # website: page guards, proxy, headers
```

For the desktop and mobile browser checks, run `npx playwright install chromium` and `npm run test:browser` in `backend/` with the Python dependencies installed. The runner starts disposable local services and verifies that sessions survive an API restart.

The suites cover sign-in and access control (unrelated, pending, declined, revoked and substituted-id cases), the document pipeline from upload to confirmation, medication reconciliation, calendar export, the voice request flow and demo isolation. [CI](.github/workflows/ci.yml) runs all of them on Postgres 17 on every push, with a dependency audit and a check that templates contain no inline scripts.

---

## Deployment

### Vercel

Import the repository with the root directory set to `.`. Vercel builds `app` (Flask) and `backend` (Express) from [vercel.json](vercel.json). The browser uses one domain. Express handles `/api` and `/api/*`; Flask handles the other paths. Flask uses the Vercel-managed `YPIA_API_URL` binding to check the session cookie before rendering a family page.

1. Set `DATABASE_URL` to a direct PostgreSQL connection with verified TLS and migration permissions. Use a separate database for previews. The first API request applies the bundled migrations. Set `DATABASE_POOL_MAX` to fit your database's connection limit across function instances.
2. Set `PUBLIC_ORIGIN` to the full HTTPS origin visitors will open, `COOKIE_SECURE=true`, `PORTFOLIO_ONLY=true`, and `TZ=America/Chicago`. If you use multiple aliases, list their exact origins in `PUBLIC_ORIGIN`, separated by commas. Vercel supplies the binding automatically.
3. Check `/healthz` for Flask and `/api/ready` for Express and PostgreSQL. Open `/login`, choose Susan, then reload `/parent` to verify the bound session lookup. On Vercel, expired rows are cleaned up during API traffic. Sessions still expire on time while the project is idle.

For local Vercel routing, run `vercel dev --local` at the repository root with a disposable PostgreSQL database and `PUBLIC_ORIGIN` set to the exact local URL you open.

### Docker

Deploy the repository’s root [Dockerfile](Dockerfile) as one web service with HTTPS and persistent PostgreSQL. The image starts the API and website together and defaults to the fictional Carter family demo.

1. Select the `main` branch and the Docker runtime on the host. Leave its start-command override empty.
2. Set `DATABASE_URL` to a direct PostgreSQL connection with a trusted TLS certificate and permission to apply migrations. Set `PUBLIC_ORIGIN` to the exact public HTTPS origin, including the scheme. The image sets `PORTFOLIO_ONLY=true` and `COOKIE_SECURE=true`. Set `TZ=America/Chicago` for the sample family's appointments. See the [environment template](deploy/portfolio.env.example).
3. Set the host’s health check to `/healthz`. On first start the API applies migrations before the web service accepts traffic. Verify `/api/ready` returns `{"status":"ready"}`, then open `/login` and choose Susan. Review the sample letter, switch to Mike, and check the appointment. Portfolio mode uses one-tap entry and works without provider keys.

To build the same image locally, run `docker build -t ypia .` from the repository root. To roll back, redeploy the previous known-good commit against a compatible schema. Take a database backup before a schema change. Test a restore separately if the older release needs the earlier schema.

---

## Security and privacy

- **Sessions:** random tokens in `HttpOnly`, `SameSite=Lax` cookies. Only a hash is stored. The user always comes from the session, never from the request.
- **Consent:** family members see nothing until the parent approves them, and she can remove them at any time.
- **Confirmation:** AI output is a draft until the parent confirms it. The family never receives unconfirmed extractions.
- **Abuse limits:** rate limits on sign-in, sign-up, demos and uploads; same-origin checks on changes; daily spending caps on paid AI calls.
- **Data sent to third parties:** document images go to Google Gemini, voice conversations go through ElevenLabs, and medication names are looked up in RxNorm. Uploaded files are not stored; only what was read from them is.

---

## Limitations
- **A prototype, not a medical device.** It does not diagnose anything, and it is not ready for real patient data.
- **AI can be wrong.** That is why the parent confirms every document and the backend re-checks AI suggestions.
- **Accounts are basic:** there is no password reset or email verification yet.
- **Appointment times use the server's timezone,** not a per-parent setting.
- **Not built yet:** charts of game trends for the family, movement data from phone health apps, and alerts when trends drop.

---

## The team
- Joey
- Tiyah
- Alain
- Amen

---

## AI acknowledgment
- **Inside the product:** Google Gemini reads documents, writes trivia questions, reviews calendar points, and suggests facts to remember. ElevenLabs powers the voice assistant.
- **While building:** our team used AI coding assistants, including Claude, ChatGPT and Gemini, to help write, debug and test code and to edit this README. We reviewed and tested what we submitted, and we take responsibility for it.
