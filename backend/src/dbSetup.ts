// Bring the configured database up to date: apply any migrations it has not had yet.
//
//   npm run db:setup     (safe to run any time; the server also runs it when it starts)
//
// Uses YPIA_DATABASE_URL, TIMESCALE_SERVICE_URL or DATABASE_URL, like the server.
import { pathToFileURL } from "node:url";
import pg from "pg";
import { migrate } from "./migrate.js";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function poolConfig(connectionString: string): pg.ClientConfig {
  const url = new URL(connectionString);
  const local = LOCAL_HOSTS.has(url.hostname);
  url.search = "";
  return local ? { connectionString: url.toString() } : { connectionString: url.toString(), ssl: { rejectUnauthorized: false } };
}

export async function setupDatabase(connectionString: string, { log = console.log }: { log?: (message: string) => void } = {}): Promise<void> {
  const client = new pg.Client(poolConfig(connectionString));
  await client.connect();
  try {
    const applied = await migrate(client, { log });
    if (applied.length === 0) log("Database is up to date.");
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.YPIA_DATABASE_URL ?? process.env.TIMESCALE_SERVICE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error("No database configured: set DATABASE_URL in backend/.env (or use `npm run dev:local`).");
    process.exit(1);
  }
  setupDatabase(url).catch((error: unknown) => {
    console.error("Database setup failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
