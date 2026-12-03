import bcrypt from "bcrypt";
import { randomUUID } from "node:crypto";
import { getPool } from "../db.js";
import { demoPersonaForEmail } from "./demoSandbox.js";
import type { LinkStatus } from "./family.js";

const SALT_ROUNDS = 12;
// A bcrypt hash of a random string (made once per process), compared against when an email has no account.
let timingDummyHash: Promise<string> | null = null;
const dummyHash = () => (timingDummyHash ??= bcrypt.hash(randomUUID(), SALT_ROUNDS));

export class AuthError extends Error {}

export type AccountRole = "parent" | "caregiver";

export interface SignupInput {
  role: "parent" | "child";
  fullName: string;
  email: string;
  password: string;
  parentEmail?: string;
  relationship?: string;
}

export async function createAccount(input: SignupInput): Promise<{ userId: string }> {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // The demo family's addresses open a private demo instead; nobody can register them.
    if (demoPersonaForEmail(input.email)) {
      throw new AuthError("That email address is used by the demo. Please use your own email address.");
    }

    // Real accounts only: every demo sandbox has its own copy of the demo addresses.
    const existing = await client.query(
      "SELECT id FROM users WHERE lower(email) = lower($1) AND demo_sandbox_id IS NULL",
      [input.email]
    );
    if (existing.rows.length > 0) {
      throw new AuthError("An account with that email already exists");
    }

    const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
    const userId = randomUUID();

    await client.query(
      "INSERT INTO users (id, full_name, email, password_hash) VALUES ($1, $2, $3, $4)",
      [userId, input.fullName, input.email, passwordHash]
    );

    if (input.role === "parent") {
      const parentId = randomUUID();
      await client.query(
        "INSERT INTO parents (id, full_name, user_id) VALUES ($1, $2, $3)",
        [parentId, input.fullName, userId]
      );
    } else {
      if (!input.parentEmail) {
        throw new AuthError("parentEmail is required for a child account");
      }

      const parentLookup = await client.query<{ id: string; user_id: string }>(
        `SELECT p.id, p.user_id
         FROM parents p
         JOIN users u ON u.id = p.user_id
         WHERE lower(u.email) = lower($1) AND u.demo_sandbox_id IS NULL`,
        [input.parentEmail]
      );

      if (parentLookup.rows.length === 0) {
        throw new AuthError("No parent account found with that email");
      }

      await client.query(
        `INSERT INTO parent_relationships (parent_id, user_id, relationship, status)
         VALUES ($1, $2, $3, 'pending')`,
        [parentLookup.rows[0].id, userId, input.relationship ?? "other"]
      );
    }

    await client.query("COMMIT");
    return { userId };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function verifyLogin(
  email: string,
  password: string
): Promise<{ id: string; fullName: string; role: AccountRole; parentId: string | null; linkStatus?: LinkStatus | null }> {
  const pool = getPool();
  const result = await pool.query<{ id: string; full_name: string; password_hash: string }>(
    "SELECT id, full_name, password_hash FROM users WHERE lower(email) = lower($1) AND demo_sandbox_id IS NULL",
    [email]
  );

  // Spend the same bcrypt time whether or not the account exists, so response timing does not reveal
  // which email addresses have accounts.
  const user = result.rows[0];
  const matches = await bcrypt.compare(password, user?.password_hash ?? (await dummyHash()));
  if (!user) {
    throw new AuthError("Invalid email or password");
  }

  if (!matches) {
    throw new AuthError("Invalid email or password");
  }

  const parentRow = await pool.query<{ id: string }>(
    "SELECT id FROM parents WHERE user_id = $1",
    [user.id]
  );

  if (parentRow.rows.length > 0) {
    return { id: user.id, fullName: user.full_name, role: "parent", parentId: parentRow.rows[0].id };
  }

  // A family member. Their link only counts once the parent has approved it (see services/family.ts);
  // logging in never approves anything.
  const relationshipRow = await pool.query<{ parent_id: string; status: string }>(
    `SELECT parent_id, status
     FROM parent_relationships
     WHERE user_id = $1
     ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, created_at ASC
     LIMIT 1`,
    [user.id]
  );

  if (relationshipRow.rows.length > 0) {
    const { parent_id: parentId, status } = relationshipRow.rows[0];
    return {
      id: user.id,
      fullName: user.full_name,
      role: "caregiver",
      parentId: status === "approved" ? parentId : null,
      linkStatus: status as LinkStatus,
    };
  }

  throw new AuthError("Account role could not be determined");
}
