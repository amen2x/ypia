import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.BROWSER_TEST_URL;
if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) {
  throw new Error("Run npm run test:browser, or set BROWSER_TEST_URL to a disposable loopback test server.");
}

export default defineConfig({
  testDir: "./browser",
  timeout: 120_000,
  workers: 1,
  reporter: "list",
  use: { baseURL, browserName: "chromium", reducedMotion: "reduce", trace: "off" },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { ...devices["Pixel 7"], defaultBrowserType: "chromium" } }
  ]
});
