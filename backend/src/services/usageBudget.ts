// Spending limits for the paid services Y.P.I.A. calls (Gemini and ElevenLabs).
//
// A public demo must not be able to run up a bill. Before a paid call, the route asks for a unit of
// budget: a demo sandbox has a small allowance of its own, and every kind of call has a daily ceiling
// for the whole server. Both checks are single atomic UPDATE/UPSERT statements, so concurrent requests
// cannot overspend. When the answer is no, the feature says so plainly (or uses its labelled fallback).
import { getPool } from "../db.js";

export type BudgetKind = "document_reading" | "voice_session" | "schedule_review" | "trivia" | "memory_review";

const SANDBOX_COLUMN: Partial<Record<BudgetKind, "uploads_used" | "voice_used">> = {
  document_reading: "uploads_used",
  voice_session: "voice_used",
};

const DEFAULT_SANDBOX_LIMIT: Partial<Record<BudgetKind, number>> = { document_reading: 3, voice_session: 3 };
const DEFAULT_DAILY_LIMIT: Record<BudgetKind, number> = {
  document_reading: 150,
  voice_session: 60,
  schedule_review: 300,
  trivia: 400,
  memory_review: 200,
};

function limitFromEnv(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export const dailyLimit = (kind: BudgetKind) => limitFromEnv(`BUDGET_DAILY_${kind.toUpperCase()}`, DEFAULT_DAILY_LIMIT[kind]);
export const sandboxLimit = (kind: BudgetKind) => limitFromEnv(`BUDGET_DEMO_${kind.toUpperCase()}`, DEFAULT_SANDBOX_LIMIT[kind] ?? Infinity);

export type BudgetDecision = { allowed: true } | { allowed: false; scope: "demo" | "daily" };

/**
 * Reserves one paid call of `kind`. Pass the caller's demo sandbox id (null for real accounts).
 * The sandbox allowance is taken first; if the daily ceiling then refuses, the sandbox unit is returned.
 */
export async function reserve(kind: BudgetKind, demoSandboxId: string | null | undefined): Promise<BudgetDecision> {
  const ceiling = dailyLimit(kind);
  if (ceiling === 0) return { allowed: false, scope: "daily" };
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const column = SANDBOX_COLUMN[kind];
    if (demoSandboxId && column) {
      const result = await client.query(
        `UPDATE demo_sandboxes SET ${column} = ${column} + 1 WHERE id = $1 AND expires_at > now() AND ${column} < $2`,
        [demoSandboxId, sandboxLimit(kind)]
      );
      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return { allowed: false, scope: "demo" };
      }
    }
    const daily = await client.query(
      `INSERT INTO usage_counters (day, kind, count) VALUES (current_date, $1, 1)
       ON CONFLICT (day, kind) DO UPDATE SET count = usage_counters.count + 1 WHERE usage_counters.count < $2`,
      [kind, ceiling]
    );
    await client.query(daily.rowCount ? "COMMIT" : "ROLLBACK");
    return daily.rowCount ? { allowed: true } : { allowed: false, scope: "daily" };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function budgetMessage(kind: BudgetKind, decision: Extract<BudgetDecision, { allowed: false }>): string {
  const what = kind === "voice_session" ? "voice conversations" : kind === "document_reading" ? "document readings" : "AI reviews";
  return decision.scope === "demo"
    ? `This demo has used its ${what}. Open a fresh demo from the sign-in page to try again.`
    : `Y.P.I.A. has reached today's limit for ${what}. Please try again tomorrow.`;
}
