// Public demo sandboxes: every visitor gets a private, complete demo family; visitors cannot see or
// change each other's sandboxes; demo logins never touch real accounts; sandboxes expire and take all
// of their data with them; and paid services are rationed per sandbox and per day.
import assert from "node:assert/strict";
import test from "node:test";
import { closePool, getPool } from "./db.js";
import { createSandbox, deleteExpiredSandboxes, DemoUnavailableError } from "./services/demoSandbox.js";
import { reserve } from "./services/usageBudget.js";
import { startServer, Visitor } from "./testHttp.js";

const pool = getPool();
const server = await startServer();
test.after(async () => {
  await server.close();
  await closePool();
});

async function openDemo(as: "susan" | "mike" | "emma" = "susan") {
  const visitor = new Visitor(server.base);
  const reply = await visitor.post("/api/demo/start", { as });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return { visitor, user: reply.body.user, demo: reply.body.demo };
}

test("opening the demo creates a complete, story-ready family and signs the visitor in", async () => {
  const { visitor, user, demo } = await openDemo("susan");
  assert.equal(user.fullName, "Susan Carter");
  assert.equal(user.role, "parent");
  assert.equal(demo.persona, "susan");
  assert.ok(new Date(demo.expiresAt).getTime() > Date.now() + 60 * 60 * 1000, "a demo lasts at least an hour");

  const session = await visitor.get("/api/session");
  assert.equal(session.body.user.id, user.id);
  assert.equal(session.body.demo.persona, "susan");

  const family = await visitor.get("/api/parent/family");
  const byName = Object.fromEntries(family.body.family.map((m: any) => [m.fullName, m.status]));
  assert.deepEqual(byName, { "Emma Carter": "pending", "Mike Carter": "approved" });

  // The story: a confirmed dose change, an upcoming appointment, a letter waiting to be checked.
  const meds = await visitor.get(`/api/parent/current-medications?userId=${user.id}`);
  assert.ok(meds.body.medications.some((m: any) => /lisinopril/i.test(m.name) && m.strength === "20 mg"));
  assert.ok(!meds.body.medications.some((m: any) => /lisinopril/i.test(m.name) && m.strength === "10 mg"), "the old dose is history");
  const next = await visitor.get(`/api/parent/next-appointment?userId=${user.id}`);
  const days = (Date.parse(`${next.body.appointment.date} 12:00 UTC`) - Date.now()) / 86_400_000;
  assert.ok(days > 0 && days < 30, "the next appointment is always a few days ahead");
  const { rows } = await pool.query("SELECT status FROM documents WHERE parent_id = $1", [user.parentId]);
  assert.deepEqual(rows.map((r) => r.status).sort(), ["confirmed", "confirmed", "needs_confirmation"]);
});

test("two visitors never see each other's changes", async () => {
  const a = await openDemo("susan");
  const b = await openDemo("susan");
  assert.notEqual(a.user.parentId, b.user.parentId);

  const emmaA = (await a.visitor.get("/api/parent/family")).body.family.find((m: any) => m.fullName === "Emma Carter");
  const approved = await a.visitor.post(`/api/parent/family/${emmaA.userId}`, { decision: "approve" });
  assert.equal(approved.status, 200);

  const familyB = (await b.visitor.get("/api/parent/family")).body.family;
  assert.equal(familyB.find((m: any) => m.fullName === "Emma Carter").status, "pending", "B's Emma is untouched");

  // A cannot read B's parent at all, even knowing the id.
  assert.equal((await a.visitor.get(`/api/parents/${b.user.parentId}`)).status, 403);
  assert.equal((await a.visitor.get(`/api/parents/${b.user.parentId}/schedule`)).status, 403);
  // ...nor decide on B's family requests.
  const emmaB = familyB.find((m: any) => m.fullName === "Emma Carter");
  assert.equal((await a.visitor.post(`/api/parent/family/${emmaB.userId}`, { decision: "approve" })).status, 404);
});

test("a visitor can switch person inside their own demo family", async () => {
  const { visitor, user } = await openDemo("susan");
  const mike = await visitor.post("/api/demo/switch", { as: "mike" });
  assert.equal(mike.status, 200);
  assert.equal(mike.body.user.fullName, "Mike Carter");
  assert.equal(mike.body.user.parentId, user.parentId, "Mike sees his own sandbox's Susan");
  const parents = await visitor.get("/api/caregiver/parents?userId=x");
  assert.deepEqual(parents.body.parents.map((p: any) => p.id), [user.parentId]);

  const emma = await visitor.post("/api/demo/switch", { as: "emma" });
  assert.equal(emma.body.user.linkStatus, "pending");
  assert.equal((await visitor.get(`/api/parents/${user.parentId}`)).status, 403, "pending Emma sees nothing yet");

  assert.equal((await visitor.post("/api/demo/switch", { as: "mallory" })).status, 400);
});

test("the published demo login opens a private sandbox, not a shared account", async () => {
  const one = new Visitor(server.base);
  const two = new Visitor(server.base);
  const a = await one.post("/api/login", { email: "Parent@Gmail.com", password: "123345678" });
  const b = await two.post("/api/login", { email: "parent@gmail.com", password: "123345678" });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.body.user.id, b.body.user.id);
  assert.equal((await one.post("/api/login", { email: "parent@gmail.com", password: "wrong-password" })).status, 400);
});

test("demo addresses cannot be registered, and real accounts cannot switch into a demo", async () => {
  const visitor = new Visitor(server.base);
  const taken = await visitor.post("/api/signup", { role: "parent", fullName: "Copycat", email: "child@gmail.com", password: "long-enough-1" });
  assert.equal(taken.status, 400);
  const real = await visitor.post("/api/signup", { role: "parent", fullName: "Real Person", email: `real.${Date.now()}@example.com`, password: "long-enough-1" });
  assert.equal(real.status, 201);
  assert.equal((await visitor.post("/api/demo/switch", { as: "mike" })).status, 403);
});

test("an expired sandbox is deleted with everything in it, and its visitors are signed out", async () => {
  const { visitor, user } = await openDemo("susan");
  const sandboxId = (await pool.query("SELECT demo_sandbox_id FROM users WHERE id = $1", [user.id])).rows[0].demo_sandbox_id;
  await pool.query("UPDATE demo_sandboxes SET expires_at = now() - interval '1 minute' WHERE id = $1", [sandboxId]);

  assert.ok((await deleteExpiredSandboxes()) >= 1);
  const counts = await pool.query(
    `SELECT (SELECT count(*) FROM users WHERE demo_sandbox_id = $1)::int AS users,
            (SELECT count(*) FROM parents WHERE id = $2)::int AS parents,
            (SELECT count(*) FROM schedule WHERE parent_id = $2)::int AS schedule,
            (SELECT count(*) FROM medications WHERE parent_id = $2)::int AS medications,
            (SELECT count(*) FROM documents WHERE parent_id = $2)::int AS documents,
            (SELECT count(*) FROM sessions WHERE user_id = $3)::int AS sessions`,
    [sandboxId, user.parentId, user.id],
  );
  assert.deepEqual(counts.rows[0], { users: 0, parents: 0, schedule: 0, medications: 0, documents: 0, sessions: 0 });
  assert.equal((await visitor.get("/api/parent/family")).status, 401);
});

test("paid services are rationed per sandbox and per day", async () => {
  const sandbox = await createSandbox(`budget-${Date.now()}`);
  for (let i = 0; i < 3; i += 1) assert.deepEqual(await reserve("document_reading", sandbox.id), { allowed: true });
  assert.deepEqual(await reserve("document_reading", sandbox.id), { allowed: false, scope: "demo" });

  process.env.BUDGET_DAILY_TRIVIA = "2";
  await pool.query("DELETE FROM usage_counters WHERE kind = 'trivia'");
  assert.equal((await reserve("trivia", null)).allowed, true);
  assert.equal((await reserve("trivia", null)).allowed, true);
  assert.deepEqual(await reserve("trivia", null), { allowed: false, scope: "daily" });
  delete process.env.BUDGET_DAILY_TRIVIA;

  // When the daily ceiling refuses, the sandbox's own allowance is given back.
  process.env.BUDGET_DAILY_VOICE_SESSION = "0";
  assert.deepEqual(await reserve("voice_session", sandbox.id), { allowed: false, scope: "daily" });
  const { rows } = await pool.query("SELECT voice_used FROM demo_sandboxes WHERE id = $1", [sandbox.id]);
  assert.equal(rows[0].voice_used, 0);
  delete process.env.BUDGET_DAILY_VOICE_SESSION;
});

test("one connection cannot open unlimited sandboxes", async () => {
  process.env.DEMO_PER_CLIENT_PER_HOUR = "2";
  const key = `flood-${Date.now()}`;
  await createSandbox(key);
  await createSandbox(key);
  await assert.rejects(createSandbox(key), (error: unknown) => error instanceof DemoUnavailableError && error.reason === "too_many");
  delete process.env.DEMO_PER_CLIENT_PER_HOUR;
});

test("sandboxes are created concurrently without interfering", async () => {
  const started = Date.now();
  const sandboxes = await Promise.all(Array.from({ length: 8 }, (_, i) => createSandbox(`parallel-${i}-${started}`)));
  assert.equal(new Set(sandboxes.map((s) => s.id)).size, 8);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM users WHERE demo_sandbox_id = ANY($1)", [sandboxes.map((s) => s.id)]);
  assert.equal(rows[0].n, 24);
});

test("only one visitor can claim the last active sandbox", async () => {
  const { rows } = await pool.query("SELECT count(*)::int AS active FROM demo_sandboxes WHERE expires_at > now()");
  process.env.DEMO_MAX_ACTIVE = String(rows[0].active + 1);
  try {
    const results = await Promise.allSettled([createSandbox("capacity-a"), createSandbox("capacity-b")]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const refused = results.find(result => result.status === "rejected");
    assert.ok(refused?.reason instanceof DemoUnavailableError && refused.reason.reason === "busy");
  } finally {
    delete process.env.DEMO_MAX_ACTIVE;
  }
});

test("two HTTP instances enforce one sign-in limit and return a retry time", async () => {
  const second = await startServer();
  const previous = process.env.RATE_LIMITS;
  delete process.env.RATE_LIMITS;
  try {
    const clients = [new Visitor(server.base), new Visitor(second.base)];
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, index) =>
      clients[index % 2].post("/api/login", { email: "limit@example.com" })));
    assert.equal(attempts.filter(r => r.status === 400).length, 8);
    const refused = attempts.filter(r => r.status === 429);
    assert.equal(refused.length, 2);
    assert.ok(refused.every(r => Number(r.headers.get("retry-after")) > 0));
  } finally {
    if (previous === undefined) delete process.env.RATE_LIMITS;
    else process.env.RATE_LIMITS = previous;
    await second.close();
  }
});

test("sample letters are private, repeatable, and only carry their supplied reading into the care record", async () => {
  const { visitor, user } = await openDemo();
  assert.equal((await visitor.post("/api/documents", {})).status, 403);
  assert.equal((await visitor.get("/api/elevenlabs/signed-url")).status, 403);
  const letters = await Promise.all([visitor.post("/api/demo/sample-letter"), visitor.post("/api/demo/sample-letter")]);
  const id = letters[0].body.documentId;
  assert.ok(id);
  assert.equal(letters[1].body.documentId, id);
  const second = await openDemo();
  assert.equal((await second.visitor.post(`/api/documents/${id}/confirm`, { userId: second.user.id })).status, 404);
  for (let i = 0; i < 2; ++i) {
    const result = await visitor.post(`/api/documents/${id}/confirm`, { userId: user.id, editedData: { instructions: ["unsaved visitor text"] } });
    assert.equal(result.body.status, i === 0 ? "confirmed" : "already_confirmed");
  }
  const { rows } = await pool.query("SELECT title FROM appointments WHERE source_document_id = $1", [id]);
  assert.deepEqual(rows, [{ title: "Clinic follow-up" }]);
  const saved = await pool.query("SELECT reviewed_data FROM documents WHERE id = $1", [id]);
  assert.deepEqual(saved.rows[0].reviewed_data.instructions, []);
});
