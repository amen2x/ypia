// Runs every backend test suite against a fresh, throwaway test database.
//
//   npm test                      all suites
//   npm test -- calendar auth     only suites whose file name contains one of the words
//
// Database: TEST_DATABASE_URL if set (CI uses a Postgres service container); otherwise a temporary
// embedded Postgres is started on port 5434 and deleted afterwards. The database is wiped, migrated
// and loaded with the fixtures in src/testFixtures.ts before the suites run. As a safety catch, the
// runner refuses to wipe a database whose name does not contain "test".
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate } from "../src/migrate.ts";
import { seedTestFixtures } from "../src/testFixtures.ts";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Every suite, in a stable order. Unit suites first (fast), then the database and HTTP suites.
const SUITES = [
  "src/testReconcileCareState.ts",
  "src/testProcessCareUpdate.ts",
  "src/testVoiceConversationsSerialization.ts",
  "src/testVoiceConversationSync.mjs",
  "src/testCalendar.ts",
  "src/testCalendarExport.ts",
  "src/testAppointmentCalendarChain.ts",
  "src/testParentRequestFlow.ts",
  "src/testConversationMemory.ts",
  "src/testParentContext.ts",
  "src/testCaregiverDocumentsAuthorization.ts",
  "src/testDocumentConfirmation.ts",
  "src/testCaregiverActions.ts",
  "src/testDocumentPipeline.ts",
  "src/testDemoSandbox.ts",
  "src/testAuthAndAccess.ts",
];

const filters = process.argv.slice(2).map((word) => word.toLowerCase());
const selected = filters.length ? SUITES.filter((file) => filters.some((word) => file.toLowerCase().includes(word))) : SUITES;

async function startEmbedded() {
  const { default: EmbeddedPostgres } = await import("embedded-postgres");
  const dir = await mkdtemp(path.join(tmpdir(), "ypia-test-db-"));
  const db = new EmbeddedPostgres({ databaseDir: dir, user: "ypia", password: "ypia-test", port: 5434, persistent: false, onLog: () => {} });
  await db.initialise();
  await db.start();
  await db.createDatabase("ypia_test");
  return {
    url: "postgres://ypia:ypia-test@127.0.0.1:5434/ypia_test",
    stop: async () => {
      await db.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function prepare(url) {
  const name = new URL(url).pathname.slice(1);
  if (!/test/i.test(name)) throw new Error(`Refusing to wipe database "${name}": its name must contain "test".`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    await migrate(client, { log: () => {} });
    await seedTestFixtures(client);
  } finally {
    await client.end();
  }
}

function run(file, env) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["--import", "tsx", file], { cwd: backendDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => {
      output += "\n[runner] timed out after 120s";
      child.kill();
    }, 120_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ file, code: code ?? 1, output, ms: Date.now() - started });
    });
  });
}

let embedded = null;
let exitCode = 0;
try {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    embedded = await startEmbedded();
    url = embedded.url;
  }
  await prepare(url);

  const env = { ...process.env, YPIA_DATABASE_URL: url, DATABASE_URL: url, RATE_LIMITS: "off", RXNORM_OFFLINE: "true", TZ: process.env.TZ ?? "America/Chicago" };
  // Suites never call paid services: no keys, so every external call takes its offline path.
  for (const key of ["TIMESCALE_SERVICE_URL", "GEMINI_API_KEY", "ELEVENLABS_API_KEY", "ELEVENLABS_AGENT_ID"]) delete env[key];

  const results = [];
  for (const file of selected) {
    const result = await run(file, env);
    results.push(result);
    const ok = result.code === 0;
    console.log(`${ok ? "PASS" : "FAIL"}  ${file}  (${(result.ms / 1000).toFixed(1)}s)`);
    if (!ok) {
      console.log(result.output.split("\n").slice(-40).map((line) => `      ${line}`).join("\n"));
      exitCode = 1;
    }
  }
  const failed = results.filter((result) => result.code !== 0).length;
  console.log(`\n${results.length - failed} of ${results.length} suites passed.`);
} catch (error) {
  console.error("Test run could not start:", error instanceof Error ? error.message : error);
  exitCode = 1;
} finally {
  if (embedded) await embedded.stop();
}
process.exitCode = exitCode;
