import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

async function start(page, person) {
  await page.goto("/login");
  await page.locator(`[data-demo="${person}"]`).click();
  await expect(page.getByRole("region", { name: "Demo", exact: true })).toBeVisible();
}

async function switchTo(page, name) {
  await page.getByRole("button", { name: new RegExp("Switch to " + name) }).click();
  await expect(page.locator(".demo-bar-text strong")).toContainText(name);
}

async function audit(page, name) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect.soft(width, name + " horizontal overflow").toBeLessThanOrEqual(1);
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  const findings = violations.map(v => [v.id, v.nodes.map(n => n.target.join(" ")).join(", ")]);
  expect.soft(findings, name + " accessibility").toEqual([]);
}

test("Susan reviews a sample letter and Mike receives the confirmed appointment", async ({ page }) => {
  await start(page, "susan");
  await page.locator("#voicePill").click();
  await expect(page.locator("#voiceStatus")).toHaveText("Sample answer");
  await expect(page.locator("#voiceHint")).toContainText("Blood pressure recheck");
  await page.goto("/parent#documents");
  await page.getByRole("button", { name: "Open sample letter" }).click();
  const review = page.locator("#reviewDialog");
  await expect(review).toContainText("Dear Susan");
  await page.locator("#reviewConfirmButton").click();
  await expect(page.locator("#successDialog")).toBeVisible();
  await page.locator("#successCloseButton").click();
  await switchTo(page, "Mike");
  await page.goto("/#documents");
  await page.getByRole("button", { name: /View details.*Community Clinic/ }).click();
  await expect(page.locator("#docDialog")).toContainText("Clinic follow-up");
  const session = await (await page.request.get("/api/session")).json();
  const events = await (await page.request.get("/api/caregiver/appointments?userId=" + session.user.id + "&parentId=" + session.user.parentId)).json();
  expect(JSON.stringify(events)).toContain("Clinic follow-up");
});

test("Emma waits for approval, sees Susan’s care, then loses access when removed", async ({ page }) => {
  await start(page, "emma");
  await expect(page.getByRole("heading", { name: "Waiting for your parent to say yes" })).toBeVisible();
  await switchTo(page, "Susan");
  await page.getByRole("button", { name: "Yes, allow" }).click();
  await expect(page.getByRole("button", { name: "Yes, allow" })).toHaveCount(0);
  await switchTo(page, "Emma");
  await expect(page.locator("#view-overview")).toBeVisible();
  await switchTo(page, "Susan");
  await page.getByRole("button", { name: "Open my profile" }).click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Remove Emma Carter" }).click();
  await expect(page.getByRole("button", { name: "Remove Emma Carter" })).toHaveCount(0);
  await page.locator("#profileCloseButton").click();
  await switchTo(page, "Emma");
  await expect(page.getByRole("heading", { name: "Your request wasn't approved" })).toBeVisible();
  await switchTo(page, "Susan");
  await page.getByRole("button", { name: "Open my profile" }).click();
  await page.locator("#logoutButton").click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto("/parent");
  await expect(page).toHaveURL(/\/login/);
});

test("parent, caregiver and games screens fit the viewport and expose accessible controls", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/login");
  await audit(page, "Login");
  await start(page, "susan");
  for (const route of ["home", "medications", "schedule", "documents", "games"]) {
    await page.goto("/parent#" + route);
    await expect(page.locator("#view-" + route)).toBeVisible();
    await audit(page, "Susan " + route);
  }
  for (const game of ["index", "trivia", "sudoku", "solitaire"]) {
    await page.goto("/static/games/" + game + ".html");
    await expect(page.locator("main")).toBeVisible();
    await audit(page, game);
  }
  await page.goto("/parent");
  await switchTo(page, "Mike");
  for (const route of ["overview","tasks","schedule","medications","documents","changes","notes"]) {
    await page.goto("/#" + route);
    await expect(page.locator("#view-" + route)).toBeVisible();
    await audit(page, "Mike " + route);
  }
  expect(errors).toEqual([]);
});
