// The family circle: who may see a parent's care, decided by the parent.
//
// A family member who signs up names the parent's email; that creates a *pending* link. Only the
// parent can approve it ("approved") or turn it down ("declined"), and she can later remove an approved
// member ("revoked"). Nothing is approved automatically: previously, simply logging in approved the
// link, so anyone who knew a parent's email could read her medications and documents.
import { getPool } from "../db.js";

export type SessionRole = "parent" | "caregiver";
export type LinkStatus = "approved" | "pending" | "declined" | "revoked";

export interface SessionUser {
  id: string;
  fullName: string;
  role: SessionRole;
  parentId: string | null;
  // For family members: the state of their link to a parent (null for parents).
  linkStatus: LinkStatus | null;
}

export async function describeSessionUser(userId: string): Promise<SessionUser | null> {
  const pool = getPool();
  const { rows: users } = await pool.query<{ id: string; full_name: string }>(
    "SELECT id, full_name FROM users WHERE id = $1",
    [userId],
  );
  if (users.length === 0) return null;
  const user = users[0];

  const { rows: own } = await pool.query<{ id: string }>("SELECT id FROM parents WHERE user_id = $1 LIMIT 1", [userId]);
  if (own.length > 0) return { id: user.id, fullName: user.full_name, role: "parent", parentId: own[0].id, linkStatus: null };

  // Approved links first, then pending, then declined.
  const { rows: links } = await pool.query<{ parent_id: string; status: LinkStatus }>(
    `SELECT parent_id, status FROM parent_relationships WHERE user_id = $1
     ORDER BY CASE status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, created_at ASC
     LIMIT 1`,
    [userId],
  );
  const link = links[0];
  return {
    id: user.id,
    fullName: user.full_name,
    role: "caregiver",
    parentId: link?.status === "approved" ? link.parent_id : null,
    linkStatus: link?.status ?? null,
  };
}

export async function isOwnParentProfile(userId: string, parentId: string): Promise<boolean> {
  const { rows } = await getPool().query("SELECT 1 FROM parents WHERE id = $1 AND user_id = $2", [parentId, userId]);
  return rows.length > 0;
}

export interface FamilyMember {
  userId: string;
  fullName: string;
  email: string;
  relationship: string;
  status: LinkStatus;
  requestedAt: string;
  approvedAt: string | null;
}

const MEMBER_COLUMNS = `u.id AS user_id, u.full_name, u.email, pr.relationship, pr.status,
                        pr.created_at AS requested_at, pr.approved_at`;

interface MemberRow {
  user_id: string;
  full_name: string;
  email: string;
  relationship: string;
  status: LinkStatus;
  requested_at: Date;
  approved_at: Date | null;
}

const toMember = (row: MemberRow): FamilyMember => ({
  userId: row.user_id,
  fullName: row.full_name,
  email: row.email,
  relationship: row.relationship,
  status: row.status,
  requestedAt: new Date(row.requested_at).toISOString(),
  approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null,
});

export async function listFamilyForParent(parentId: string): Promise<FamilyMember[]> {
  const { rows } = await getPool().query<MemberRow>(
    `SELECT ${MEMBER_COLUMNS}
     FROM parent_relationships pr JOIN users u ON u.id = pr.user_id
     WHERE pr.parent_id = $1 AND pr.status IN ('pending', 'approved')
     ORDER BY (pr.status = 'pending') DESC, u.full_name ASC`,
    [parentId],
  );
  return rows.map(toMember);
}

export async function decideFamilyRequest(
  parentId: string,
  approverUserId: string,
  memberUserId: string,
  decision: "approve" | "decline",
): Promise<FamilyMember | null> {
  // Approve: only a pending request. Decline: a pending request becomes "declined", an approved
  // member becomes "revoked". Anything else (already decided, or not this parent's) matches nothing.
  const { rows } = await getPool().query<MemberRow>(
    `WITH updated AS (
       UPDATE parent_relationships
       SET status = CASE WHEN $4 = 'approve' THEN 'approved' WHEN status = 'approved' THEN 'revoked' ELSE 'declined' END,
           approved_by = CASE WHEN $4 = 'approve' THEN $2 ELSE approved_by END,
           approved_at = CASE WHEN $4 = 'approve' THEN now() ELSE approved_at END
       WHERE parent_id = $1 AND user_id = $3
         AND status = ANY (CASE WHEN $4 = 'approve' THEN ARRAY['pending'] ELSE ARRAY['pending', 'approved'] END)
       RETURNING *
     )
     SELECT ${MEMBER_COLUMNS} FROM updated pr JOIN users u ON u.id = pr.user_id`,
    [parentId, approverUserId, memberUserId, decision],
  );
  return rows[0] ? toMember(rows[0]) : null;
}
