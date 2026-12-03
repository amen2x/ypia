// Isolated public demos.
//
// Anyone can try Y.P.I.A. without signing up. Each visitor who opens the demo gets a *sandbox*: a
// private copy of the Carter family (Susan, Mike and Emma) created in one transaction, with every user
// and parent row pointing at the sandbox. What a visitor does there (approving Emma, confirming a
// document, finishing a task) is invisible to every other visitor and to real accounts, because every
// read is already scoped to the signed-in user's own parent or approved links, and demo people can only
// ever be linked to each other.
//
// Sandboxes expire (DEMO_TTL_MINUTES, default 120). Deleting the sandbox row cascades to the users,
// parents, sessions and every record that belongs to them.
import { createHash, randomBytes } from "node:crypto";
import { getPool } from "../db.js";
import { DEMO_PERSONAS, seedFamily, type DemoPersona } from "./demoFamily.js";

export { DEMO_PASSWORD, DEMO_PERSONAS, type DemoPersona } from "./demoFamily.js";

const ttlMinutes = () => clampInt(process.env.DEMO_TTL_MINUTES, 120, 10, 24 * 60);
const maxActive = () => clampInt(process.env.DEMO_MAX_ACTIVE, 500, 1, 100_000);
const perClientPerHour = () => clampInt(process.env.DEMO_PER_CLIENT_PER_HOUR, 20, 1, 10_000);

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export class DemoUnavailableError extends Error {
  constructor(public readonly reason: "busy" | "too_many") {
    super(reason === "busy" ? "The demo is very busy right now." : "Too many demos were opened from this connection.");
  }
}

// IPs are only kept as a salted hash, for the per-visitor limit. The salt changes when the server restarts.
const salt = randomBytes(16);
export const clientKey = (ip: string | undefined) => createHash("sha256").update(salt).update(ip ?? "unknown").digest("hex").slice(0, 32);

export const isDemoPersona = (value: unknown): value is DemoPersona => typeof value === "string" && value in DEMO_PERSONAS;

export function demoPersonaForEmail(email: string): DemoPersona | null {
  const normalized = email.trim().toLowerCase();
  return (Object.keys(DEMO_PERSONAS) as DemoPersona[]).find((key) => DEMO_PERSONAS[key].email === normalized) ?? null;
}

export interface Sandbox {
  id: string;
  expiresAt: Date;
  people: Record<DemoPersona, string>;
}

export async function createSandbox(client: string): Promise<Sandbox> {
  const db = await getPool().connect();
  try {
    await db.query("BEGIN");
    // One sandbox at a time per visitor key, so the limits below cannot be raced past.
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`demo:${client}`]);
    const { rows: [counts] } = await db.query<{ active: number; recent: number }>(
      `SELECT count(*) FILTER (WHERE expires_at > now())::int AS active,
              count(*) FILTER (WHERE client_hash = $1 AND created_at > now() - interval '1 hour')::int AS recent
       FROM demo_sandboxes`,
      [client],
    );
    if (counts.recent >= perClientPerHour()) throw new DemoUnavailableError("too_many");
    if (counts.active >= maxActive()) throw new DemoUnavailableError("busy");

    const { rows: [sandbox] } = await db.query<{ id: string; expires_at: Date }>(
      `INSERT INTO demo_sandboxes (expires_at, client_hash) VALUES (now() + make_interval(mins => $1), $2) RETURNING id, expires_at`,
      [ttlMinutes(), client],
    );
    const family = await seedFamily(db, sandbox.id);
    await db.query("COMMIT");
    return {
      id: sandbox.id,
      expiresAt: new Date(sandbox.expires_at),
      people: { susan: family.susanId, mike: family.mikeId, emma: family.emmaId },
    };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** The user id of `persona` inside the sandbox, if the sandbox is still live. */
export async function sandboxPerson(sandboxId: string, persona: DemoPersona): Promise<{ userId: string; expiresAt: Date } | null> {
  const { rows } = await getPool().query<{ id: string; expires_at: Date }>(
    `SELECT u.id, s.expires_at FROM users u JOIN demo_sandboxes s ON s.id = u.demo_sandbox_id
     WHERE u.demo_sandbox_id = $1 AND u.demo_persona = $2 AND s.expires_at > now()`,
    [sandboxId, persona],
  );
  return rows[0] ? { userId: rows[0].id, expiresAt: new Date(rows[0].expires_at) } : null;
}

export interface SandboxStatus {
  expiresAt: string;
  persona: DemoPersona | null;
}

export async function sandboxStatus(sandboxId: string, userId: string): Promise<SandboxStatus | null> {
  const { rows } = await getPool().query<{ expires_at: Date; demo_persona: DemoPersona | null }>(
    `SELECT s.expires_at, u.demo_persona FROM demo_sandboxes s JOIN users u ON u.demo_sandbox_id = s.id
     WHERE s.id = $1 AND u.id = $2`,
    [sandboxId, userId],
  );
  return rows[0] ? { expiresAt: new Date(rows[0].expires_at).toISOString(), persona: rows[0].demo_persona } : null;
}

/** Deletes expired sandboxes and everything in them. Returns how many were removed. */
export async function deleteExpiredSandboxes(): Promise<number> {
  const { rowCount } = await getPool().query("DELETE FROM demo_sandboxes WHERE expires_at <= now()");
  return rowCount ?? 0;
}
