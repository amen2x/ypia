// Signed-in sessions, stored on the server.
//
// Signing in creates a random 256-bit token. The browser keeps it in an HttpOnly cookie; the database
// keeps only its SHA-256 hash (table `sessions`), so a copy of the table cannot be used to sign in.
// Every /api route except the few public ones requires a live session, and any `userId` a request
// carries is replaced with the signed-in user's id, so route code that reads `userId` can never be
// pointed at someone else's data.
//
// Because the session lives in the database, it can be withdrawn: signing out, deleting the account or
// the expiry of a demo sandbox deletes the row and the very next request is signed out.
import { createHash, randomBytes } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { getPool } from "./db.js";

const COOKIE = "ypia_session";
export const SESSION_DAYS = 14;
const TOUCH_AFTER_MS = 5 * 60 * 1000; // refresh last_seen_at at most every five minutes

// Paths that work without signing in. /api/calendar/* only formats dates the caller supplies.
const PUBLIC_PATHS = new Set(["/api/health", "/api/ready", "/api/login", "/api/signup", "/api/logout", "/api/session", "/api/demo/start"]);
const PUBLIC_PREFIXES = ["/api/calendar/"];

export interface ActiveSession {
  userId: string;
  demoSandboxId: string | null;
  expiresAt: Date;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function isHttps(request: Request): boolean {
  if (process.env.COOKIE_SECURE === "true") return true;
  const forwarded = request.headers["x-forwarded-proto"];
  return request.secure || (typeof forwarded === "string" && forwarded.split(",")[0].trim() === "https");
}

function cookie(request: Request, value: string, maxAgeSeconds: number): string {
  const attributes = [`${COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`];
  if (isHttps(request)) attributes.push("Secure");
  return attributes.join("; ");
}

/** Creates a session for `userId` and sets its cookie. `expiresAt` defaults to SESSION_DAYS from now. */
export async function startSession(request: Request, response: Response, userId: string, expiresAt?: Date): Promise<void> {
  const token = randomBytes(32).toString("base64url");
  const expires = expiresAt ?? new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await getPool().query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [hashToken(token), userId, expires]);
  // Signing in replaces whatever session this browser had.
  const previous = readCookie(request, COOKIE);
  if (previous) await getPool().query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(previous)]);
  response.append("Set-Cookie", cookie(request, token, (expires.getTime() - Date.now()) / 1000));
}

/** Ends this browser's session (if any) and clears the cookie. */
export async function endSession(request: Request, response: Response): Promise<void> {
  const token = readCookie(request, COOKIE);
  if (token) await getPool().query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
  response.append("Set-Cookie", cookie(request, "", 0));
}

/** The live session behind this request's cookie, or null. */
export async function readSession(request: Request): Promise<ActiveSession | null> {
  const token = readCookie(request, COOKIE);
  if (!token || token.length > 100) return null;
  const tokenHash = hashToken(token);
  const { rows } = await getPool().query<{ user_id: string; demo_sandbox_id: string | null; expires_at: Date; last_seen_at: Date }>(
    `SELECT s.user_id, u.demo_sandbox_id, s.expires_at, s.last_seen_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     LEFT JOIN demo_sandboxes d ON d.id = u.demo_sandbox_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND (u.demo_sandbox_id IS NULL OR d.expires_at > now())`,
    [tokenHash],
  );
  const row = rows[0];
  if (!row || (process.env.PORTFOLIO_ONLY === "true" && !row.demo_sandbox_id)) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > TOUCH_AFTER_MS) {
    void getPool().query("UPDATE sessions SET last_seen_at = now() WHERE token_hash = $1", [tokenHash]).catch(() => undefined);
  }
  return { userId: row.user_id, demoSandboxId: row.demo_sandbox_id, expiresAt: new Date(row.expires_at) };
}

/** Removes expired sessions. Called periodically by the server. */
export async function deleteExpiredSessions(): Promise<number> {
  const { rowCount } = await getPool().query("DELETE FROM sessions WHERE expires_at <= now()");
  return rowCount ?? 0;
}

// Replace any userId the request carries with the signed-in user's id. Only ids that are present
// are replaced: some routes deliberately behave differently when no userId is sent.
export function bindSessionUser(request: Request, response: Response, next: NextFunction): void {
  const userId = response.locals.userId as string | undefined;
  if (userId) {
    if (typeof request.query.userId !== "undefined") {
      // Express 5 exposes req.query through a getter; shadow it with the corrected copy.
      Object.defineProperty(request, "query", { value: { ...request.query, userId }, configurable: true, enumerable: true, writable: true });
    }
    const body = request.body as Record<string, unknown> | undefined;
    if (body && typeof body === "object" && !Array.isArray(body) && "userId" in body) body.userId = userId;
  }
  next();
}

export async function requireSession(request: Request, response: Response, next: NextFunction): Promise<void> {
  const path = request.path.toLowerCase();
  if (!path.startsWith("/api/") || PUBLIC_PATHS.has(path) || PUBLIC_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    next();
    return;
  }
  let session: ActiveSession | null;
  try {
    session = await readSession(request);
  } catch (error) {
    next(error);
    return;
  }
  if (!session) {
    response.status(401).json({ error: "Please sign in again.", code: "signed_out" });
    return;
  }
  response.locals.userId = session.userId;
  response.locals.demoSandboxId = session.demoSandboxId;
  bindSessionUser(request, response, next);
}

// A user may see a parent's care if it is their own profile or they are an approved family member.
export async function canAccessParent(userId: string, parentId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ allowed: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM parents WHERE id = $2 AND user_id = $1)
         OR EXISTS (SELECT 1 FROM parent_relationships WHERE parent_id = $2 AND user_id = $1 AND status = 'approved') AS allowed`,
    [userId, parentId],
  );
  return rows[0]?.allowed === true;
}
