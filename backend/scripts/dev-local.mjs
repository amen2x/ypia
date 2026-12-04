// Run the backend against a Postgres database on this computer: no cloud account needed.
//
//   npm run dev:local     start (creates the database the first time, then applies migrations)
//
// The database lives in backend/.local-db/ (git-ignored) and keeps its data between runs. The demo
// family is created per visitor when someone presses "Susan's view" or "Mike's view".
// Gemini and ElevenLabs keys still come from backend/.env; the database URL in .env is ignored.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import { setupDatabase } from "../src/dbSetup.ts";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = path.join(backendDir, ".local-db", "data");
const PORT = Number(process.env.YPIA_LOCAL_DB_PORT ?? 5433);
const USER = "ypia";
const PASSWORD = "ypia-local-only"; // only reachable from this computer
const DATABASE = "ypia";

const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: USER, password: PASSWORD, port: PORT, persistent: true, onLog: () => {} });

const firstRun = !existsSync(path.join(dataDir, "PG_VERSION"));
if (firstRun) {
  console.log("Creating the local database (first run only)...");
  await pg.initialise();
}
await pg.start();
if (firstRun) await pg.createDatabase(DATABASE);

const url = `postgres://${USER}:${PASSWORD}@127.0.0.1:${PORT}/${DATABASE}`;
await setupDatabase(url);
console.log(`Local database on port ${PORT}. Open http://127.0.0.1:5000 and press "Susan's view" to try the demo.`);

const server = spawn(process.execPath, ["--watch", "--env-file-if-exists=.env", "--import", "tsx", "src/server.ts"], {
  cwd: backendDir,
  stdio: "inherit",
  env: {
    // On one computer every request comes from the same address, so the per-visitor demo limits
    // (meant for the public site) are relaxed unless set explicitly.
    DEMO_PER_CLIENT_PER_HOUR: "1000",
    DEMO_RATE_PER_HOUR: "1000",
    ...process.env,
    YPIA_DATABASE_URL: url,
  },
});

let stopping = false;
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  server.kill();
  await pg.stop().catch(() => {});
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
server.on("exit", (code) => shutdown(code ?? 0));
