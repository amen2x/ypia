import { createApp } from "./app.js";
import { MAINTENANCE_EVERY_MS, prepareDatabase, runCleanup } from "./lifecycle.js";

process.env.PORTFOLIO_ONLY ??= "true";

// Functions can freeze between requests. Finish database work inside a request.
let schemaReady: Promise<void> | undefined;
let nextCleanup = 0;

export default createApp({
  async prepareRequest(_request, response, next) {
    try {
      schemaReady ??= prepareDatabase().catch((error: unknown) => {
        schemaReady = undefined;
        throw error;
      });
      await schemaReady;
    } catch {
      console.error("[db] Could not initialize the Vercel backend.");
      response.setHeader("Retry-After", "5");
      response.status(503).json({ status: "unavailable" });
      return;
    }

    if (Date.now() >= nextCleanup) {
      nextCleanup = Date.now() + MAINTENANCE_EVERY_MS;
      await runCleanup();
    }
    next();
  }
});
