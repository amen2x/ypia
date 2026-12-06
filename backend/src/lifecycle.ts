import { getPool } from "./db.js";
import { migrate } from "./migrate.js";
import { maintenance } from "./maintenance.js";

export const MAINTENANCE_EVERY_MS = 60 * 60 * 1000;

export async function prepareDatabase(): Promise<void> {
  if (process.env.NODE_ENV === "production" && (!process.env.PUBLIC_ORIGIN || process.env.COOKIE_SECURE !== "true")) {
    throw new Error("Production requires PUBLIC_ORIGIN and COOKIE_SECURE=true.");
  }
  const client = await getPool().connect();
  try {
    await migrate(client, { log: (message) => console.log(`[db] ${message}`) });
  } finally {
    client.release();
  }
}

export async function runCleanup(): Promise<void> {
  try { await maintenance(); }
  catch { console.error("[maintenance] Database cleanup failed."); }
}
