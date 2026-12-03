// A small, dependable migration runner.
//
// Applies backend/db/migrations/NNNN_name.sql in order. Each file runs in its own transaction and is
// recorded in schema_migrations with a checksum, so it runs exactly once per database. A Postgres
// advisory lock makes two servers starting at the same moment take turns instead of racing.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { ClientBase } from "pg";

const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);
const LOCK_ID = 7_041_977; // arbitrary, fixed: "the Y.P.I.A. migration lock"

export interface Migration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

export async function listMigrations(): Promise<Migration[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((file) => /^\d{4}_[\w-]+\.sql$/.test(file)).sort();
  return Promise.all(
    files.map(async (file) => {
      // Line endings depend on the checkout (CRLF on Windows), so they are normalized before hashing.
      const sql = (await readFile(new URL(file, MIGRATIONS_DIR), "utf8")).replace(/\r\n/g, "\n");
      return { version: file.slice(0, 4), name: file.slice(5, -4), sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

// Returns the versions it applied (empty when the database was already up to date).
export async function migrate(client: ClientBase, { log = console.log }: { log?: (message: string) => void } = {}): Promise<string[]> {
  await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text PRIMARY KEY,
      name       text NOT NULL,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ version: string; checksum: string }>("SELECT version, checksum FROM schema_migrations");
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));
    const done: string[] = [];

    for (const migration of await listMigrations()) {
      const previous = applied.get(migration.version);
      if (previous) {
        if (previous !== migration.checksum) {
          log(`warning: migration ${migration.version}_${migration.name} changed after it was applied; add a new migration instead of editing it.`);
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
          migration.version,
          migration.name,
          migration.checksum,
        ]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        if (error instanceof Error) error.message = `migration ${migration.version}_${migration.name} failed: ${error.message}`;
        throw error;
      }
      log(`applied migration ${migration.version}_${migration.name}`);
      done.push(migration.version);
    }
    return done;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]);
  }
}
