import { expect, test } from "@playwright/test";

test("the homepage and saved account bookmarks open workspace enrollment", async ({ page }) => {
  for (const path of ["/", "/dashboard", "/login", "/pair", "/connect"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/workspace\/connect$/);
    await expect(page.getByLabel("Private invitation link")).toBeVisible();
  }
  await page.goto("/dashboard?session=worker_1&attention=evt-2&returnTo=external");
  await expect(page).toHaveURL(/\/workspace\/connect\?session=worker_1&attention=evt-2$/);
  await page.goto("/dashboard?session=..%2Fbad&attention=invalid%20id");
  await expect(page).toHaveURL(/\/workspace\/connect$/);
});

test("retired hosted routes cannot create account sessions, issue tokens, or return device data", async ({ request }) => {
  for (const path of [
    "/api/auth/session", "/api/auth/nonce", "/api/auth/token", "/api/auth/relay-token",
    "/api/account/ledger", "/api/pair/unused", "/api/security/endpoints",
    "/api/security/device-names", "/api/push", "/api/push/events",
  ]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(404);
    const result = await request.post(path, { data: {} });
    expect([404, 405], path).toContain(result.status());
  }
  expect((await request.get("/api/version")).ok()).toBe(true);
});
