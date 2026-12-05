# Y.P.I.A. API

Express 5 + TypeScript with `tsx` for development and compiled JavaScript in the production image. See the [main README](../README.md) to run the whole app and [docs/architecture.md](../docs/architecture.md) for how it works.

| Command | What it does |
|---|---|
| `npm run dev:local` | API on :3000 with its own embedded Postgres on :5433 (data in `.local-db/`), restarting on changes |
| `npm start` / `npm run dev` | API against `DATABASE_URL` from `.env` |
| `npm run db:setup` | Apply pending migrations from `db/migrations/` (the server also does this on start) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | All suites on a fresh test database (`TEST_DATABASE_URL`, or a throwaway embedded Postgres) |
| `npm test -- auth calendar` | Only suites whose file name contains one of the words |
| `npm run test:live-pipeline -- samples/synthetic/demo-visit-summary.pdf` | Read one document with the real Gemini API (needs `GEMINI_API_KEY` in `.env`) and print the validated result |

Layout: `src/app.ts` (routes), `src/session.ts` and `src/protection.ts` (sign-in, limits, headers), `src/services/` (domain logic), `src/test*.ts` (suites), `db/migrations/` (schema), `samples/synthetic/` (made-up documents for testing).
