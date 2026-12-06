import { createApp } from "./app.js";
import { closePool } from "./db.js";
import { MAINTENANCE_EVERY_MS, prepareDatabase, runCleanup } from "./lifecycle.js";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
await prepareDatabase();
const server = createApp().listen(port, host, () => {
  console.log(`Backend listening on http://${host}:${port}`);
});
void runCleanup();
const timer = setInterval(() => void runCleanup(), MAINTENANCE_EVERY_MS);
timer.unref();

// Finish in-flight requests, then close the database pool when the host sends SIGTERM.
let stopping = false;
function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`[server] ${signal} received, shutting down`);
  clearInterval(timer);
  server.close(() => {
    void closePool().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
