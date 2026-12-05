import { Pool } from "pg";
import type { PoolConfig } from "pg";

let pool: Pool | null = null;

export class DatabaseConfigurationError extends Error {}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * The database to use. YPIA_DATABASE_URL wins, so `npm run dev:local` can point the app at
 * the local database even when backend/.env names a hosted one.
 */
export function databaseUrl(): string | undefined {
  return process.env.YPIA_DATABASE_URL ?? process.env.TIMESCALE_SERVICE_URL ?? process.env.DATABASE_URL;
}

const tlsOptions = () => ({ rejectUnauthorized: process.env.DATABASE_SSL_NO_VERIFY !== "true" });

export function buildPoolConfig(connectionString = databaseUrl()): PoolConfig {

  if (connectionString) {
    let local = false;
    try {
      const url = new URL(connectionString);
      local = LOCAL_HOSTS.has(url.hostname);
      for (const name of ["sslmode", "sslcert", "sslkey", "sslrootcert"]) url.searchParams.delete(name);
      connectionString = url.toString();
    } catch {
      // Not a standard URI — leave connectionString as-is.
    }

    // Hosted databases need TLS (verified unless DATABASE_SSL_NO_VERIFY=true, for providers with
    // private certificate authorities); a database on this machine does not offer it.
    return local ? { connectionString } : { connectionString, ssl: tlsOptions() };
  }

  if (process.env.PGHOST) {
    return {
      host: process.env.PGHOST,
      user: process.env.PGUSER,
      password: process.env.PGPASSWORD,
      database: process.env.PGDATABASE,
      port: Number(process.env.PGPORT ?? 5432),
      ssl: LOCAL_HOSTS.has(process.env.PGHOST) ? undefined : tlsOptions()
    };
  }

  throw new DatabaseConfigurationError("Database configuration is unavailable");
}

export function getPool(): Pool {
  if (!pool) {
    // Keep a connection warm for 2 minutes: the voice agent gives its tools only ~1 second, and opening a
    // fresh connection to the hosted database can take several hundred milliseconds.
    pool = new Pool({
      ...buildPoolConfig(),
      idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 5_000, // fail fast (503) instead of hanging when the database is down
      statement_timeout: 15_000, // no single query may hold a connection for long
      max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    });

    // Without this handler, an error on an idle client crashes the process
    // (or gets swallowed entirely depending on Node version) with no log line.
    pool.on("error", (err) => {
      console.error("Idle database connection closed", err.name);
    });
  }
  return pool;
}

/** Closes the pool (on shutdown, and at the end of tests). Safe to call when no pool exists. */
export async function closePool(): Promise<void> {
  const current = pool;
  pool = null;
  if (current) await current.end();
}
