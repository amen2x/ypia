import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createConversationSync } from "../../static/js/voice-conversation-sync.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function response(status, httpStatus = 200) {
  return {
    ok: httpStatus >= 200 && httpStatus < 300,
    status: httpStatus,
    json: async () => ({ status }),
  };
}

function syncHarness(responses) {
  const requests = [];
  const delays = [];
  const sync = createConversationSync({
    fetchImpl: async (url, options) => {
      requests.push({ url, ...options });
      const next = responses[requests.length - 1];
      if (next instanceof Error) throw next;
      assert.notEqual(next, undefined, "Unexpected extra sync request");
      return next;
    },
    wait: async (ms) => { delays.push(ms); },
  });
  return { sync, requests, delays };
}

for (const [statuses, expectedDelays] of [
  [["synced"], []],
  [["pending", "synced"], [3000]],
  [["pending", "pending", "synced"], [3000, 5000]],
]) {
  test(`sync ${statuses.join(" -> ")} stops at synced`, async () => {
    const harness = syncHarness(statuses.map((status) => response(status)));
    assert.equal(await harness.sync("synthetic-parent", "synthetic-conversation"), "synced");
    assert.equal(harness.requests.length, statuses.length);
    assert.deepEqual(harness.delays, expectedDelays);
    for (const request of harness.requests) {
      assert.equal(request.url, "/api/parent/voice-conversations/sync");
      assert.equal(request.method, "POST");
      assert.deepEqual(JSON.parse(request.body), {
        userId: "synthetic-parent", conversationId: "synthetic-conversation",
      });
    }
  });
}

test("pending stops after four requests with 3s/5s/8s waits", async () => {
  const harness = syncHarness(Array.from({ length: 4 }, () => response("pending")));
  assert.equal(await harness.sync("parent", "conversation"), "exhausted");
  assert.equal(harness.requests.length, 4);
  assert.deepEqual(harness.delays, [3000, 5000, 8000]);
});

for (const httpStatus of [400, 401, 403, 404, 500, 502]) {
  test(`HTTP ${httpStatus} is terminal even with a pending body`, async () => {
    const harness = syncHarness([response("pending", httpStatus)]);
    assert.equal(await harness.sync("parent", "conversation"), "stopped");
    assert.equal(harness.requests.length, 1);
    assert.deepEqual(harness.delays, []);
  });
}

for (const httpStatus of [200, 502]) {
  test(`unavailable at HTTP ${httpStatus} is terminal`, async () => {
    const harness = syncHarness([response("unavailable", httpStatus)]);
    assert.equal(await harness.sync("parent", "conversation"), "stopped");
    assert.equal(harness.requests.length, 1);
    assert.deepEqual(harness.delays, []);
  });
}

for (const [label, result] of [
  ["network failure", new Error("synthetic network failure")],
  ["invalid JSON", { ok: true, json: async () => { throw new SyntaxError("synthetic invalid JSON"); } }],
  ["missing status", { ok: true, json: async () => ({}) }],
  ["null response body", { ok: true, json: async () => null }],
  ["unknown status", response("unexpected")],
]) {
  test(`${label} is terminal`, async () => {
    const harness = syncHarness([result]);
    assert.equal(await harness.sync("parent", "conversation"), "stopped");
    assert.equal(harness.requests.length, 1);
    assert.deepEqual(harness.delays, []);
  });
}

test("duplicate starts share one loop, including after completion", async () => {
  const pending = deferred();
  const harness = syncHarness([pending.promise, response("synced")]);
  const first = harness.sync("parent", "conversation");
  assert.equal(harness.sync("parent", "conversation"), first);
  pending.resolve(response("pending"));
  assert.equal(await first, "synced");
  assert.equal(await harness.sync("parent", "conversation"), "already_finished");
  assert.equal(harness.requests.length, 2);
  assert.deepEqual(harness.delays, [3000]);
});

test("different conversation IDs have independent sync loops", async () => {
  const firstResponse = deferred();
  const harness = syncHarness([firstResponse.promise, response("synced"), response("synced")]);
  const first = harness.sync("parent", "first");
  assert.equal(await harness.sync("parent", "second"), "synced");
  firstResponse.resolve(response("pending"));
  assert.equal(await first, "synced");
  assert.deepEqual(harness.requests.map((request) => JSON.parse(request.body).conversationId),
    ["first", "second", "first"]);
});

// ---------------------------------------------------------------------------
// The parent's voice module (static/js/parent/voice.js), run in a sandbox with the ElevenLabs SDK,
// the microphone and the network replaced by fakes.
// ---------------------------------------------------------------------------
const moduleSource = await readFile(new URL("../../static/js/parent/voice.js", import.meta.url), "utf8");
const voiceSource = moduleSource.replace(/^\s*import .*;\s*$/gm, "").replace(/^export /gm, "");
const flush = () => new Promise((resolve) => setImmediate(resolve));
const IDLE_STATUS = "Tap to start talking";

function voiceHarness({ confirm = () => true, registration, syncResponse, endSession, signedUrlFails = false } = {}) {
  const ui = { state: "idle", busy: false };
  const orb = { setState: (state) => { ui.state = state; }, setLevel() {}, setBusy: (busy) => { ui.busy = busy; } };
  const statusEl = { textContent: "" };
  const hintEl = { textContent: "" };
  const cardEl = { classList: { toggle() {} } };
  const sessions = [];
  const syncRequests = [];
  const lifecycleEvents = [];
  const fetchMock = async (url, options) => {
    if (url.endsWith("/signed-url")) {
      lifecycleEvents.push("signed-url");
      return signedUrlFails
        ? { ok: false, status: 500, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => ({ signedUrl: "wss://synthetic.example/session" }) };
    }
    if (url.endsWith("/register")) return registration?.promise ?? response("registered", 201);
    if (url.endsWith("/sync")) {
      syncRequests.push(JSON.parse(options.body));
      return syncResponse?.promise ?? response("synced");
    }
    throw new Error("Unexpected mocked endpoint");
  };
  const context = vm.createContext({
    orb, statusEl, hintEl, cardEl,
    user: { id: "synthetic-parent", fullName: "Synthetic Parent", role: "parent" },
    console,
    window: { confirm, location: { hostname: "ypia.example" } },
    navigator: { mediaDevices: { getUserMedia: async () => {
      lifecycleEvents.push("microphone");
      return { getTracks: () => [
        { stop: () => lifecycleEvents.push("stop-track-1") },
        { stop: () => lifecycleEvents.push("stop-track-2") },
      ] };
    } } },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    fetch: fetchMock,
    createConversationSync: () => createConversationSync({ fetchImpl: fetchMock, wait: async () => {} }),
    Conversation: {
      startSession: async (callbacks) => {
        lifecycleEvents.push("sdk-start");
        const session = { callbacks, endCalls: 0, id: `synthetic-conversation-${sessions.length + 1}` };
        sessions.push(session);
        callbacks.onConnect({ conversationId: session.id });
        return {
          getInputVolume: () => 0,
          getOutputVolume: () => 0,
          endSession: async () => {
            session.endCalls += 1;
            if (endSession) return endSession(session);
            callbacks.onDisconnect();
          },
        };
      },
    },
  });
  vm.runInContext(`${voiceSource}\nglobalThis.voiceTest = initVoice({ orb, statusEl, hintEl, cardEl, user, loadSdk: async () => ({ Conversation }) });`, context);
  const { start, end } = context.voiceTest;
  return { startConversation: start, endConversation: end, ui, status: statusEl, sessions, syncRequests, lifecycleEvents };
}

function assertIdle(harness) {
  assert.equal(harness.ui.state, "idle");
  assert.equal(harness.status.textContent, IDLE_STATUS);
}

test("permission-check tracks stop before SDK startup", async () => {
  const harness = voiceHarness();
  await harness.startConversation();
  assert.deepEqual(harness.lifecycleEvents,
    ["microphone", "stop-track-1", "stop-track-2", "signed-url", "sdk-start"]);
  assert.equal(harness.ui.state, "listening");
  await harness.endConversation();
  await flush();
});

test("permission-check tracks are released even when signed-URL retrieval fails", async () => {
  const harness = voiceHarness({ signedUrlFails: true });
  await harness.startConversation();
  assert.deepEqual(harness.lifecycleEvents,
    ["microphone", "stop-track-1", "stop-track-2", "signed-url"]);
  assert.equal(harness.sessions.length, 0);
  assert.equal(harness.syncRequests.length, 0);
  assert.equal(harness.ui.state, "error");
  assert.equal(harness.status.textContent, "Couldn’t connect");
  // The parent can simply tap again.
  await harness.startConversation();
  assert.equal(harness.lifecycleEvents.filter((event) => event === "signed-url").length, 2);
});

for (const termination of ["explicit end", "disconnect"]) {
  test(`nonterminal errors retain the session until ${termination}`, async () => {
    const harness = voiceHarness();
    await harness.startConversation();
    const session = harness.sessions[0];
    session.callbacks.onError("synthetic SDK error");
    await harness.startConversation();
    await flush();
    assert.equal(harness.sessions.length, 1, "a second tap during an error does not open a second session");
    assert.equal(harness.syncRequests.length, 0);
    assert.equal(session.endCalls, 0);
    assert.equal(harness.ui.state, "error");
    assert.equal(harness.status.textContent, "Something went wrong");
    if (termination === "explicit end") await harness.endConversation();
    else session.callbacks.onDisconnect();
    session.callbacks.onDisconnect();
    await flush();
    assertIdle(harness);
    assert.equal(session.endCalls, termination === "explicit end" ? 1 : 0);
    assert.equal(harness.syncRequests.length, 1);
  });
}

test("explicit end and SDK disconnect share one sync and reset before sync completes", async () => {
  const syncResponse = deferred();
  const harness = voiceHarness({ syncResponse });
  await harness.startConversation();
  await harness.endConversation();
  await flush();
  assertIdle(harness);
  assert.equal(harness.sessions[0].endCalls, 1);
  assert.deepEqual(harness.syncRequests, [{ userId: "synthetic-parent", conversationId: "synthetic-conversation-1" }]);
  harness.sessions[0].callbacks.onDisconnect();
  syncResponse.resolve(response("synced"));
  await flush();
  assert.equal(harness.syncRequests.length, 1);
});

test("sync waits for registration without delaying UI reset", async () => {
  const registration = deferred();
  const harness = voiceHarness({ registration });
  await harness.startConversation();
  await harness.endConversation();
  await flush();
  assertIdle(harness);
  assert.equal(harness.syncRequests.length, 0);
  registration.resolve(response("registered", 201));
  await flush();
  assert.equal(harness.syncRequests.length, 1);
});

test("disconnect-only termination syncs the captured ID once", async () => {
  const harness = voiceHarness();
  await harness.startConversation();
  harness.sessions[0].callbacks.onDisconnect();
  harness.sessions[0].callbacks.onDisconnect();
  await flush();
  assertIdle(harness);
  assert.equal(harness.sessions[0].endCalls, 0);
  assert.deepEqual(harness.syncRequests, [{ userId: "synthetic-parent", conversationId: "synthetic-conversation-1" }]);
});

test("late callbacks and old sync completion leave a new session intact", async () => {
  const syncResponse = deferred();
  const harness = voiceHarness({ syncResponse });
  await harness.startConversation();
  const old = harness.sessions[0];
  await harness.endConversation();
  await harness.startConversation();
  old.callbacks.onDisconnect();
  old.callbacks.onError("late error");
  old.callbacks.onModeChange({ mode: "speaking" });
  old.callbacks.onConnect({ conversationId: old.id });
  syncResponse.resolve(response("synced"));
  await flush();
  assert.equal(harness.ui.state, "listening");
  assert.equal(harness.status.textContent, "I’m listening…");
  assert.equal(harness.syncRequests.length, 1);
  await harness.endConversation();
  await flush();
  assert.equal(harness.sessions[1].endCalls, 1);
  assert.equal(harness.syncRequests[1].conversationId, "synthetic-conversation-2");
});

test("repeated end attempts invoke SDK endSession only once", async () => {
  const end = deferred();
  const harness = voiceHarness({ endSession: () => end.promise });
  await harness.startConversation();
  const ending = harness.endConversation();
  await harness.endConversation();
  assert.equal(harness.sessions[0].endCalls, 1);
  harness.sessions[0].callbacks.onDisconnect();
  assertIdle(harness);
  end.resolve();
  await ending;
  await flush();
  assert.equal(harness.syncRequests.length, 1);
});

test("the agent's caregiver request is sent once, and failures are never reported as sent", async () => {
  const harness = voiceHarness();
  await harness.startConversation();
  const tools = harness.sessions[0].callbacks.clientTools;
  const empty = await tools.create_caregiver_action({ text: "   " });
  assert.equal(empty.status, "error");
  assert.match(empty.message, /NOT sent/);
});

test("declining the voice assistant's family request leaves it unsent", async () => {
  const harness = voiceHarness({ confirm: () => false });
  await harness.startConversation();
  const result = await harness.sessions[0].callbacks.clientTools.create_caregiver_action({ text: "Arrange a ride" });
  assert.equal(result.status, "cancelled");
});
