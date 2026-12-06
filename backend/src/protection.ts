// Request-level protection: rate limits, same-origin checks for state changes, and response headers.
import type { NextFunction, Request, Response } from "express";

import { createHmac } from "node:crypto";
import { getPool } from "./db.js";

export interface RateLimitOptions {
  name: string;
  windowMs: number;
  max: number;
  key: (request: Request, response: Response) => string | null;
  message?: string;
}

let secret: string | undefined;

export async function clientKey(identifier: string): Promise<string> {
  if (!secret) {
    const { rows } = await getPool().query<{ secret: string }>("SELECT secret FROM request_key WHERE singleton");
    secret = rows[0].secret;
  }
  return createHmac("sha256", secret).update(identifier).digest("hex");
}

export function rateLimit({ name, windowMs, max, key, message }: RateLimitOptions) {
  return async function limit(request: Request, response: Response, next: NextFunction): Promise<void> {
    const id = key(request, response);
    if (!id || (process.env.NODE_ENV !== "production" && process.env.RATE_LIMITS === "off")) {
      next();
      return;
    }
    const bucket = await clientKey(name + ":" + id);
    const { rows: [window] } = await getPool().query<{ used: number; retry: number }>(
      `INSERT INTO request_windows AS w (bucket, used, expires_at)
       VALUES ($1, 1, now() + $2 * interval '1 millisecond')
       ON CONFLICT (bucket) DO UPDATE SET
         used = CASE WHEN w.expires_at <= now() THEN 1 ELSE least(w.used + 1, $3::int + 1) END,
         expires_at = CASE WHEN w.expires_at <= now() THEN excluded.expires_at ELSE w.expires_at END
       RETURNING used, greatest(1, ceil(extract(epoch FROM expires_at - now())))::int AS retry`,
      [bucket, windowMs, max]
    );
    if (window.used > max) {
      response.setHeader("Retry-After", String(window.retry));
      response.status(429).json({ error: message ?? "Too many attempts. Please wait a few minutes and try again.", code: "rate_limited" });
      return;
    }
    next();
  };
}

export function clientIp(request: Request): string {
  if (process.env.VERCEL === "1" && process.env.VERCEL_ENV !== "development") {
    const ip = request.get("x-vercel-forwarded-for")?.split(",")[0].trim();
    if (ip) return ip;
  }
  return request.ip ?? request.socket.remoteAddress ?? "unknown";
}

// ---------------------------------------------------------------------------
// Same-origin check (CSRF defence in depth)
//
// The session cookie is SameSite=Lax, so browsers already refuse to send it with cross-site POSTs. As a
// second layer, any state-changing request that carries an Origin header must come from this site.
// ---------------------------------------------------------------------------

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function allowedOrigins(): Set<string> {
  const origins = new Set<string>(process.env.PUBLIC_ORIGIN || process.env.NODE_ENV === "production" ? [] : ["http://localhost:5000", "http://127.0.0.1:5000", "http://localhost:3000", "http://127.0.0.1:3000"]);
  for (const origin of (process.env.PUBLIC_ORIGIN ?? "").split(",")) if (origin.trim()) origins.add(origin.trim().replace(/\/$/, ""));
  return origins;
}

export function sameOriginOnly(request: Request, response: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(request.method)) {
    next();
    return;
  }
  const origin = request.headers.origin;
  if (!origin) {
    next(); // same-origin form posts from older browsers, curl, server-to-server; the cookie rules still apply
    return;
  }
  if (allowedOrigins().has(origin)) {
    next();
    return;
  }
  response.status(403).json({ error: "This request came from another website and was refused.", code: "cross_origin" });
}

// ---------------------------------------------------------------------------
// API response headers: nothing here is cacheable or sniffable.
// ---------------------------------------------------------------------------

export function apiHeaders(_request: Request, response: Response, next: NextFunction): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  next();
}
