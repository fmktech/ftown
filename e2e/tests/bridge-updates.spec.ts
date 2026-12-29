import { expect } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { login, reconnectDashboard, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, readBridgePointer } from "../helpers/bridge-api";

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`bridge update menu displays real status at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await login(page, { face: "classic" });
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/version" && response.ok()),
      reconnectDashboard(page),
    ]);
    await waitForBridgeOnline(page);
    const bridgeId = readBridgePointer().bridgeId;
    await page.getByRole("button", { name: "Computers", exact: true }).click();
    const row = page.locator(`[data-bridge-row="${bridgeId}"]`);
    await expect(row).toBeVisible();
    const version = row.getByText(/^ftown \d+\.\d+\.\d+$/);
    await expect(version).toBeVisible();
    const runningVersion = await version.textContent();
    const report = await bridgeApiFetch("GET", "/api/host-resources");
    expect(report.status).toBe(200);
    const { resources } = report.body as { resources: { totalRamBytes: number; memoryPressure?: string } };
    const ram = row.locator("dl > div").filter({ has: page.getByText("Memory", { exact: true }) });
    const totalGb = await page.evaluate(bytes => (bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: bytes < 10 * 2 ** 30 ? 1 : 0 }), resources.totalRamBytes);
    await expect(ram.locator("dd")).toContainText(` of ${totalGb} GB free`);
    await expect(ram.getByRole("meter", { name: "Memory usage" })).toBeVisible();
    if (resources.memoryPressure && resources.memoryPressure !== "normal") await expect(ram.getByText(/^(warning|critical) pressure$/)).toBeVisible();
    else await expect(ram.getByText(/pressure$/)).toHaveCount(0);
    const more = row.getByRole("button", { name: /^More actions for / });
    await more.click();
    const actions = row.getByRole("menuitem", { name: "Updates…" });
    const bounds = await actions.boundingBox();
    expect(bounds && bounds.width >= 44 && bounds.height >= 44).toBeTruthy();
    await actions.click();
    const dialog = page.getByRole("dialog", { name: "ftown updates" });
    await expect(dialog).toBeVisible();
    const installedRow = dialog.locator("dl > div").filter({ has: page.getByText("Installed", { exact: true }) });
    const latestRow = dialog.locator("dl > div").filter({ has: page.getByText("Latest", { exact: true }) });
    await expect(installedRow.locator("dd")).not.toHaveText("Unknown", { timeout: 30_000 });
    const installedText = await installedRow.locator("dd").textContent();
    const latestText = await latestRow.locator("dd").textContent();
    const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
    const installed = installedText ?? "";
    const latest = latestText ?? "";
    expect(installed).toMatch(stable);
    expect(runningVersion).toBe(`ftown ${installed}`);
    expect(latest === "Unknown" || stable.test(latest)).toBe(true);
    const compare = (a: string, b: string) => {
      const left = a.split(".").map(BigInt), right = b.split(".").map(BigInt);
      for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
      return 0;
    };
    const newerRelease = latest !== "Unknown" && compare(latest, installed) > 0;
    const headline = latest === "Unknown" ? "Update status unavailable" : newerRelease ? "Update available" : "Up to date";
    await expect(dialog.getByRole("status")).toContainText(headline);
    const manualVersion = newerRelease ? latest : installed;
    await dialog.getByText("Setup & runtime details").click();
    await expect(dialog.getByText(/Manual setup on /)).toBeVisible();
    await expect(dialog.locator("code").first()).toHaveText(`npx ftown@${manualVersion} setup`);
    await expect(dialog.getByRole("button", { name: "Update and restart" })).toHaveCount(0);
    await expect(dialog.getByText(/^Updates are disabled on /)).toBeVisible();
    await expect(page.getByRole("dialog", { name: "App update available", exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`bridge-updates-${viewport.width}.png`) });
    await page.keyboard.press("Escape"); await expect(dialog).toBeHidden(); await expect(more).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test("application build change requires an explicit reload", async ({ page }) => {
  let buildId = "e2e-distinct-build";
  await page.route("**/api/version", route => route.fulfill({ json: { buildId } }));

  // The notice appears as soon as the first bridge opens the dashboard.
  await login(page, { face: "classic", bridge: "writer" });
  const notice = page.getByRole("dialog", { name: "App update available", exact: true });
  await expect(notice).toBeVisible();
  await expect(notice.getByText(/unsent dialog input may be lost/)).toBeVisible();
  const reload = notice.getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeEnabled();
  const later = notice.getByRole("button", { name: "Later", exact: true });
  await expect(later).toBeFocused();
  const originalDocument = await page.evaluate(() => performance.timeOrigin);
  await later.click();
  await expect(notice).toBeHidden();
  await expect(page.getByRole("button", { name: "Computers", exact: true })).toBeEnabled();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(originalDocument);

  buildId = "e2e-another-build";
  await login(page, { face: "classic", bridge: "writer" });
  await expect(notice).toBeVisible();
  await Promise.all([
    page.waitForEvent("framenavigated", { predicate: frame => frame === page.mainFrame() }),
    reload.click(),
  ]);
  await expect(page.getByRole("button", { name: "Computers", exact: true })).toBeVisible({ timeout: 45_000 });
  expect(await page.evaluate(() => performance.timeOrigin)).not.toBe(originalDocument);
});
