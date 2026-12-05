import { pathToFileURL } from "node:url";
import { closePool, getPool } from "./db.js";
import { deleteExpiredSandboxes } from "./services/demoSandbox.js";
import { deleteExpiredSessions } from "./session.js";

export async function maintenance(): Promise<void> {
  await deleteExpiredSandboxes();
  await deleteExpiredSessions();
  await getPool().query("DELETE FROM trivia_preparations WHERE expires_at <= now()");
  await getPool().query("DELETE FROM request_windows WHERE expires_at <= now()");
  await getPool().query("DELETE FROM usage_counters WHERE day < current_date - 7");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await maintenance();
  } catch {
    console.error("Database cleanup failed.");
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
