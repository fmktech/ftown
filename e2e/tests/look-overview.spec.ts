import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The Overview of a manager (ui/src/app/overview.css): room for a finger, letters that can be read, nothing beside the screen. Today's page keeps its own. */
const LONG = "Drawings of the old and the new lighthouse in four colours";
async function family(run: (names: { boss: string; worker: string }) => Promise<void>) {
  const mark = randomUUID().slice(0, 6), boss = `Elm ${mark}`, worker = `${LONG} ${mark}`, ids: string[] = [];
  const create = async (name: string, more: object = {}) => {
    const made = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name, command: "exec /bin/bash --norc -i", ...more } });
    expect(made.status, JSON.stringify(made.body)).toBe(201); const { id } = (made.body as { session: { id: string } }).session; ids.unshift(id); return id;
  };
  try { await create(worker, { parentSessionId: await create(boss) }); await run({ boss, worker }); }
  finally { for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`); }
}
const faults = (place: Locator) => place.evaluate(root => {
  const seen = [...root.querySelectorAll<HTMLElement>("*")].filter(element => element.offsetParent && !element.matches("style, .sr-only"));
  const name = (element: HTMLElement) => (element.textContent ?? "").trim().slice(0, 30);
  return {
    low: seen.filter(element => element.matches("button, a") && Math.min(element.getBoundingClientRect().height, element.getBoundingClientRect().width) < 44).map(name),
    small: seen.filter(element => [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim()) && parseFloat(getComputedStyle(element).fontSize) < 14).map(name),
    sideways: root.scrollWidth > root.clientWidth,
  };
});
const overviewOf = (page: Page, boss: string) => page.getByRole("region", { name: `Overview: ${boss}` });

for (const colorScheme of ["light", "dark"] as const) test(`the Overview fits a finger and every screen, ${colorScheme}`, async ({ page }) => {
  test.setTimeout(180_000);
  await page.emulateMedia({ colorScheme }); await page.setViewportSize({ width: 1440, height: 900 });
  await family(async ({ boss, worker }) => {
    await loginWorkspace(page, { face: "map", bridge: "writer" });
    await page.getByRole("button", { name: new RegExp(`^${boss}, `) }).click();
    const overview = overviewOf(page, boss), row = overview.getByRole("button", { name: worker });
    await expect(row).toBeVisible({ timeout: 45_000 });
    // The same words as the agent has on the map, and the symbol of its program.
    await expect(row.locator(".m2-mark")).toBeVisible(); await expect(row).toContainText(/running|idle|working/); await expect(row.getByRole("img", { name: /^Shell/i })).toBeVisible();
    expect(await faults(overview), "closed").toEqual({ low: [], small: [], sideways: false });
    await row.click(); await expect(row).toHaveAttribute("aria-expanded", "true");
    expect(await faults(overview), "open").toEqual({ low: [], small: [], sideways: false });
    // The one cross of all windows, drawn, without an edge.
    const cross = await page.getByRole("button", { name: "Close Overview", exact: true }).evaluate(element => { const { width, height } = element.getBoundingClientRect(); return [width, height, getComputedStyle(element).borderTopColor]; });
    expect(cross).toEqual([44, 44, "rgba(0, 0, 0, 0)"]);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const tab = page.getByRole("tab", { name: "Overview" });
      if (await tab.getAttribute("aria-selected") !== "true") await tab.click();
      await expect(row).toBeVisible();
      expect(await faults(overview), `${width}`).toEqual({ low: [], small: [], sideways: false });
    }
  });
});

test("today's page keeps its Overview", async ({ page }) => {
  test.setTimeout(180_000); await page.setViewportSize({ width: 1440, height: 900 });
  await family(async ({ boss, worker }) => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await page.locator("#dashboard-sidebar button[data-session-select]").filter({ has: page.getByText(boss, { exact: true }) }).click();
    const overview = overviewOf(page, boss); await expect(overview.getByRole("button", { name: worker })).toBeVisible({ timeout: 45_000 });
    expect(await overview.getByRole("button", { name: worker }).evaluate(element => { const { fontSize, paddingLeft } = getComputedStyle(element); return [fontSize, paddingLeft]; })).toEqual(["13px", "4px"]);
  });
});
