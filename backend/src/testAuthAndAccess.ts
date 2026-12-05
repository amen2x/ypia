// Accounts, sessions and who may see what, tested the way an attacker would try them: no session,
// stolen or expired sessions, a stranger who names someone else's email at sign-up, forged user ids,
// cross-site requests, password guessing, and error messages that might leak internals.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { closePool, getPool } from "./db.js";
import { startServer, Visitor } from "./testHttp.js";

const pool = getPool();
const server = await startServer();
test.after(async () => {
  await server.close();
  await closePool();
});

let counter = 0;
const unique = (name: string) => `${name}.${Date.now()}.${(counter += 1)}@example.com`;
const PASSWORD = "correct horse battery";

async function signUpParent(name = "Pat Parent") {
  const visitor = new Visitor(server.base);
  const email = unique("parent");
  const reply = await visitor.post("/api/signup", { role: "parent", fullName: name, email, password: PASSWORD });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return { visitor, email, user: reply.body.user };
}

async function signUpFamily(parentEmail: string, relationship = "daughter") {
  const visitor = new Visitor(server.base);
  const email = unique("family");
  const reply = await visitor.post("/api/signup", { role: "child", fullName: "Fran Family", email, password: PASSWORD, parentEmail, relationship });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return { visitor, email, user: reply.body.user };
}

test("every private endpoint refuses a visitor with no session", async () => {
  const anonymous = new Visitor(server.base);
  for (const path of ["/api/parents", "/api/parent/family", "/api/caregiver/parents?userId=x", "/api/parent/current-medications?userId=x",
    "/api/caregiver/documents?userId=x", "/api/parents/some-id", "/api/elevenlabs/signed-url"]) {
    const reply = await anonymous.get(path);
    assert.equal(reply.status, 401, path);
    assert.equal(reply.body.code, "signed_out");
  }
  assert.equal((await anonymous.get("/api/session")).body.user, null);
  assert.equal((await anonymous.get("/api/health")).status, 200);
});

test("sign-up stores a bcrypt hash, a hashed session token, and a safe cookie", async () => {
  const { visitor, email, user } = await signUpParent();
  const { rows: [row] } = await pool.query("SELECT email, password_hash FROM users WHERE id = $1", [user.id]);
  assert.equal(row.email, email.toLowerCase());
  assert.match(row.password_hash, /^\$2[aby]\$12\$/);

  const token = visitor.cookie.split("=")[1];
  const stored = await pool.query("SELECT token_hash FROM sessions WHERE user_id = $1", [user.id]);
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].token_hash, createHash("sha256").update(token).digest("hex"));
  assert.notEqual(stored.rows[0].token_hash, token, "the raw token is never stored");

  const again = new Visitor(server.base);
  const reply = await again.post("/api/login", { email: email.toUpperCase(), password: PASSWORD });
  assert.equal(reply.status, 200, "emails are case-insensitive");
  const setCookie = reply.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
});

test("duplicate emails (any case) and weak or oversized passwords are refused", async () => {
  const { email } = await signUpParent();
  const visitor = new Visitor(server.base);
  assert.equal((await visitor.post("/api/signup", { role: "parent", fullName: "Dup", email: email.toUpperCase(), password: PASSWORD })).status, 400);
  assert.equal((await visitor.post("/api/signup", { role: "parent", fullName: "Short", email: unique("short"), password: "1234567" })).status, 400);
  assert.equal((await visitor.post("/api/signup", { role: "parent", fullName: "Long", email: unique("long"), password: "x".repeat(73) })).status, 400);
});

test("a wrong password and an unknown email get the same answer", async () => {
  const { email } = await signUpParent();
  const visitor = new Visitor(server.base);
  const wrong = await visitor.post("/api/login", { email, password: "not the password" });
  const unknown = await visitor.post("/api/login", { email: unique("nobody"), password: "not the password" });
  assert.equal(wrong.status, 400);
  assert.deepEqual(wrong.body, unknown.body);
});

test("a stranger who names a parent's email gets a pending request and sees nothing", async () => {
  const parent = await signUpParent("Sue Parent");
  const stranger = await signUpFamily(parent.email);
  assert.equal(stranger.user.linkStatus, "pending");
  assert.equal(stranger.user.parentId, null);

  assert.equal((await stranger.visitor.get(`/api/parents/${parent.user.parentId}`)).status, 403);
  assert.equal((await stranger.visitor.get(`/api/parents/${parent.user.parentId}/schedule`)).status, 403);
  assert.deepEqual((await stranger.visitor.get("/api/caregiver/parents?userId=x")).body.parents, []);
  const link = await stranger.visitor.get(`/api/users/${stranger.user.id}/parent`);
  assert.equal(link.status, 200);
  assert.equal(link.body.parentId, null, "no fallback to some other parent");
  assert.equal((await stranger.visitor.get(`/api/caregiver/medications?userId=x&parentId=${parent.user.parentId}`)).status, 403);
});

test("the parent approves, then removes, a family member; access follows her decision", async () => {
  const parent = await signUpParent("Sue Parent");
  const member = await signUpFamily(parent.email, "son");

  // Only the parent can decide, and a family member cannot approve themselves.
  assert.equal((await member.visitor.post(`/api/parent/family/${member.user.id}`, { decision: "approve" })).status, 403);
  assert.equal((await parent.visitor.post(`/api/parent/family/${member.user.id}`, { decision: "maybe" })).status, 400);

  assert.equal((await parent.visitor.post(`/api/parent/family/${member.user.id}`, { decision: "approve" })).status, 200);
  assert.equal((await member.visitor.get(`/api/parents/${parent.user.parentId}`)).status, 200);
  assert.equal((await member.visitor.get("/api/session")).body.user.linkStatus, "approved");

  assert.equal((await parent.visitor.post(`/api/parent/family/${member.user.id}`, { decision: "decline" })).status, 200);
  const { rows } = await pool.query("SELECT status FROM parent_relationships WHERE user_id = $1", [member.user.id]);
  assert.equal(rows[0].status, "revoked", "removing an approved member is recorded as revoked");
  assert.equal((await member.visitor.get(`/api/parents/${parent.user.parentId}`)).status, 403);
  // A removed member cannot be quietly re-approved by replaying the old request.
  assert.equal((await parent.visitor.post(`/api/parent/family/${member.user.id}`, { decision: "approve" })).status, 404);
});

test("a forged userId is replaced with the signed-in user's own id", async () => {
  const victim = await signUpParent("Victim Parent");
  const attacker = await signUpParent("Attacker Parent");
  await pool.query("UPDATE parents SET background_notes = 'victim secret notes' WHERE id = $1", [victim.user.parentId]);

  const reply = await attacker.visitor.get(`/api/parent/background?userId=${victim.user.id}`);
  assert.doesNotMatch(JSON.stringify(reply.body), /victim secret notes/);
  assert.equal((await attacker.visitor.get(`/api/users/${victim.user.id}/parent`)).status, 403);
  assert.equal((await attacker.visitor.get(`/api/parents/${victim.user.parentId}`)).status, 403);
  const action = await attacker.visitor.post("/api/parent/caregiver-actions", { userId: victim.user.id, text: "forged request" });
  if (action.status < 300) {
    const { rows } = await pool.query("SELECT parent_id FROM caregiver_actions WHERE id = $1", [action.body.action.id]);
    assert.equal(rows[0].parent_id, attacker.user.parentId, "the request lands on the attacker's own record");
  }
});

test("signing out ends the session on the server; a copied cookie stops working", async () => {
  const { visitor } = await signUpParent();
  const copied = new Visitor(server.base);
  copied.cookie = visitor.cookie;
  assert.equal((await copied.get("/api/parent/family")).status, 200);
  await visitor.post("/api/logout");
  assert.equal((await copied.get("/api/parent/family")).status, 401);
});

test("an expired session is refused even with a valid-looking cookie", async () => {
  const { visitor, user } = await signUpParent();
  await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1", [user.id]);
  assert.equal((await visitor.get("/api/parent/family")).status, 401);
  const forged = new Visitor(server.base);
  forged.cookie = "ypia_session=" + "A".repeat(43);
  assert.equal((await forged.get("/api/parent/family")).status, 401);
});

test("cross-site requests are refused", async () => {
  const { visitor } = await signUpParent();
  const reply = await visitor.post("/api/logout", {}, { Origin: "https://evil.example" });
  assert.equal(reply.status, 403);
  assert.equal(reply.body.code, "cross_origin");
  assert.equal((await visitor.get("/api/parent/family")).status, 200, "the refused request changed nothing");
  assert.equal((await visitor.post("/api/demo/start", { as: "susan" }, { Origin: "https://evil.example" })).status, 403);
});

test("password guessing is slowed down", async () => {
  process.env.RATE_LIMITS = "on";
  try {
    const { email } = await signUpParent();
    const guesser = new Visitor(server.base);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i += 1) statuses.push((await guesser.post("/api/login", { email, password: `guess-${i}` })).status);
    assert.ok(statuses.includes(429), `expected a 429 among ${statuses.join(",")}`);
    const blocked = await guesser.post("/api/login", { email, password: PASSWORD });
    assert.equal(blocked.status, 429, "even the right password waits once the account is being guessed at");
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  } finally {
    process.env.RATE_LIMITS = "off";
  }
});

test("errors never expose internals", async () => {
  const visitor = new Visitor(server.base);
  const malformed = await visitor.request("POST", "/api/login", "{not json", { "Content-Type": "application/json" });
  assert.equal(malformed.status, 400);
  assert.doesNotMatch(JSON.stringify(malformed.body), /SyntaxError|node_modules|stack|position \d/);
  const huge = await visitor.request("POST", "/api/login", JSON.stringify({ email: "a@b.co", password: "x".repeat(300_000) }), { "Content-Type": "application/json" });
  assert.equal(huge.status, 413);
  const reply = await visitor.get("/api/health");
  assert.equal(reply.headers.get("x-powered-by"), null);
  assert.equal(reply.headers.get("cache-control"), "no-store");
});

test("only the parent can start the voice assistant", async () => {
  const parent = await signUpParent();
  const member = await signUpFamily(parent.email);
  await parent.visitor.post(`/api/parent/family/${member.user.id}`, { decision: "approve" });
  process.env.ELEVENLABS_API_KEY = "test-key";
  process.env.ELEVENLABS_AGENT_ID = "test-agent";
  try {
    const reply = await member.visitor.get("/api/elevenlabs/signed-url");
    assert.equal(reply.status, 403);
    assert.equal(reply.body.code, "not_parent");
  } finally {
    delete process.env.ELEVENLABS_API_KEY;
    delete process.env.ELEVENLABS_AGENT_ID;
  }
});

test("the provider allocates a voice conversation to its signed-in parent", async t => {
  const a = await signUpParent();
  const b = await signUpParent();
  const id = "conv_test_" + Date.now();
  const originalFetch = globalThis.fetch;
  process.env.ELEVENLABS_API_KEY = "synthetic-test-only";
  process.env.ELEVENLABS_AGENT_ID = "agent_fixture";
  t.after(() => { delete process.env.ELEVENLABS_API_KEY; delete process.env.ELEVENLABS_AGENT_ID; });
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith(server.base)) return originalFetch(input, init);
    const url = new URL(String(input));
    assert.equal(url.hostname, "api.elevenlabs.io");
    assert.equal(url.searchParams.get("include_conversation_id"), "true");
    return Promise.resolve(Response.json({ signed_url: "wss://api.elevenlabs.io/test?conversation_id=" + id }));
  });
  assert.equal((await a.visitor.get("/api/elevenlabs/signed-url")).status, 200);
  const registration = "/api/parent/voice-conversations/register";
  assert.equal((await a.visitor.post(registration, { userId: a.user.id, conversationId: id })).status, 201);
  assert.equal((await b.visitor.post(registration, { userId: b.user.id, conversationId: id })).status, 404);
});
