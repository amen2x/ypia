// Request-level protection: rate limits, same-origin checks for state changes, and response headers.
import type { NextFunction, Request, Response } from "express";

// ---------------------------------------------------------------------------
// Rate limiting
//
// A fixed-window counter per key, kept in memory. Y.P.I.A. runs as a single backend process, so this
// is exact; with several processes each would enforce its own share (acceptable for these limits).
// ---------------------------------------------------------------------------

interface Window {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  name: string;
  windowMs: number;
  max: number;
  key: (request: Request, response: Response) => string | null;
  message?: string;
}

const stores = new Set<Map<string, Window>>();

export function rateLimit({ name, windowMs, max, key, message }: RateLimitOptions) {
  const windows = new Map<string, Window>();
  stores.add(windows);
  return function limit(request: Request, response: Response, next: NextFunction): void {
    if (process.env.RATE_LIMITS === "off") {
      next();
      return;
    }
    const id = key(request, response);
    if (!id) {
      next();
      return;
    }
    const now = Date.now();
    let window = windows.get(id);
    if (!window || window.resetAt <= now) {
      window = { count: 0, resetAt: now + windowMs };
      windows.set(id, window);
    }
    window.count += 1;
    if (window.count > max) {
      const retryAfter = Math.ceil((window.resetAt - now) / 1000);
      response.setHeader("Retry-After", String(retryAfter));
      console.warn(`[rate-limit] ${name} limit reached`);
      response.status(429).json({ error: message ?? "Too many attempts. Please wait a few minutes and try again.", code: "rate_limited" });
      return;
    }
    next();
  };
}

// Drop finished windows so memory stays bounded.
const sweep = setInterval(() => {
  const now = Date.now();
  for (const windows of stores) for (const [id, window] of windows) if (window.resetAt <= now) windows.delete(id);
}, 60_000);
sweep.unref();

export const clientIp = (request: Request) => request.ip ?? request.socket.remoteAddress ?? "unknown";

// ---------------------------------------------------------------------------
// Same-origin check (CSRF defence in depth)
//
// The session cookie is SameSite=Lax, so browsers already refuse to send it with cross-site POSTs. As a
// second layer, any state-changing request that carries an Origin header must come from this site.
// ---------------------------------------------------------------------------

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function allowedOrigins(): Set<string> {
  const origins = new Set(["http://localhost:5000", "http://127.0.0.1:5000", "http://localhost:3000", "http://127.0.0.1:3000"]);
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
  const host = request.headers["x-forwarded-host"] ?? request.headers.host;
  let sameHost = false;
  try {
    sameHost = typeof host === "string" && new URL(origin).host === host.split(",")[0].trim();
  } catch {
    sameHost = false;
  }
  if (sameHost || allowedOrigins().has(origin)) {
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
