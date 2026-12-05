import { createApp } from "./app.js";
import { closePool, getPool } from "./db.js";
import { migrate } from "./migrate.js";
import { maintenance } from "./maintenance.js";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
const MAINTENANCE_EVERY_MS = 5 * 60 * 1000;

// Bring the database schema up to date before taking traffic. A failure here stops the server, so a
// bad deploy fails loudly instead of serving errors.
async function prepareDatabase(): Promise<void> {
  const client = await getPool().connect();
  try {
    await migrate(client, { log: (message) => console.log(`[db] ${message}`) });
  } finally {
    client.release();
  }
}

async function runCleanup(): Promise<void> {
  try { await maintenance(); }
  catch { console.error("[maintenance] Database cleanup failed."); }
}

if (process.env.NODE_ENV === "production" && (!process.env.PUBLIC_ORIGIN || process.env.COOKIE_SECURE !== "true")) {
  throw new Error("Production requires PUBLIC_ORIGIN and COOKIE_SECURE=true.");
}
await prepareDatabase();
const server = createApp().listen(port, host, () => {
  console.log(`Backend listening on http://${host}:${port}`);
});
void runCleanup();
const timer = setInterval(() => void runCleanup(), MAINTENANCE_EVERY_MS);
timer.unref();

// Finish in-flight requests, then close the database pool (systemd sends SIGTERM on stop and restart).
let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`[server] ${signal} received, shutting down`);
  clearInterval(timer);
  server.close(() => {
    void closePool().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
