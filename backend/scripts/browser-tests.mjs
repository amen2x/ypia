import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";

const backend = fileURLToPath(new URL("../", import.meta.url));
const site = path.resolve(backend, "..");
const python = process.env.YPIA_TEST_PYTHON || (process.platform === "win32" ? path.join(site, ".venv", "Scripts", "python.exe") : "python3");
const children = new Set();

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function launch(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function ready(url, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("Service stopped before readiness");
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1500) })).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("Local service failed its readiness check");
}

async function stop(child) {
  if (!children.has(child)) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

const data = await mkdtemp(path.join(os.tmpdir(), "ypia-browser-"));
const port = await freePort();
const pg = new EmbeddedPostgres({ databaseDir: data, port, user: "ypia", password: "local-test", persistent: false, onLog: () => {} });
try {
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("ypia_browser_test");
  const apiPort = await freePort();
  const api = "http://127.0.0.1:" + apiPort;
  const webPort = await freePort();
  const web = "http://127.0.0.1:" + webPort;
  const env = { ...process.env, NODE_ENV: "production", COOKIE_SECURE: "true", PORTFOLIO_ONLY: "true",
    PUBLIC_ORIGIN: web, BACKEND_URL: api, RXNORM_OFFLINE: "true", TZ: "America/Chicago",
    YPIA_DATABASE_URL: "postgres://ypia:local-test@127.0.0.1:" + port + "/ypia_browser_test" };
  for (const key of ["GEMINI_API_KEY","ELEVENLABS_API_KEY","ELEVENLABS_AGENT_ID","FLASK_DEBUG","TRUSTED_PROXY_HOPS"]) delete env[key];
  const startApi = () => launch(process.execPath, ["dist/server.js"], backend, { ...env, HOST: "127.0.0.1", PORT: String(apiPort) });
  let service = startApi();
  await ready(api + "/api/ready", service);
  const demo = await fetch(api + "/api/demo/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(demo.status, 201);
  const cookie = demo.headers.getSetCookie()[0].split(";")[0];
  const { user } = await demo.json();
  await stop(service);
  service = startApi();
  await ready(api + "/api/ready", service);
  const resumed = await fetch(api + "/api/session", { headers: { Cookie: cookie } });
  assert.equal((await resumed.json()).user.id, user.id);
  console.log("Verified session persistence and repeatable migrations after restarting the compiled API.");
  const pages = launch(python, ["app.py"], site, { ...env, PORT: String(webPort) });
  await ready(web + "/api/ready", pages);
  const browser = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test", ...process.argv.slice(2)], {
    cwd: backend, env: { ...env, BROWSER_TEST_URL: web }, windowsHide: true, stdio: "inherit"
  });
  process.exitCode = (await once(browser, "exit"))[0] ?? 1;
} finally {
  await Promise.all([...children].map(stop));
  await pg.stop();
}
