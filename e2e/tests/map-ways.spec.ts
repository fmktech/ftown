import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The ways to an agent and back to the map that do not begin with a click on the map: a link, a reload, and an agent that is gone. */
const bar = (page: Page) => page.getByTestId("terminal-header");
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const map = (page: Page) => page.getByRole("region", { name: "Map of your agents" });
const isOpen = (page: Page, name: string) => expect(bar(page).getByRole("heading", { name })).toBeVisible({ timeout: 45_000 });
const names = (...words: string[]) => words.map(word => `${word} ${randomUUID().slice(0, 6)}`);

async function mapOn(page: Page) {
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("button", { name: "Map view (new)" }).click();
  await expect(map(page)).toBeVisible();
}
/** After a load with the map on there is no "Computers" button of today's page to wait for. */
async function unlock(page: Page) {
  const button = page.getByRole("button", { name: "Unlock with passkey", exact: true });
  await expect(button.or(bar(page)).or(map(page)).first()).toBeVisible({ timeout: 45_000 });
  if (await button.isVisible()) await button.click();
}
/** The map is seen and no terminal, and it stays so: nothing opens the agent again. */
async function staysAtMap(page: Page, name: string) {
  await expect(tile(page, name)).toBeVisible();
  await expect(page.locator(".xterm:visible")).toHaveCount(0);
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(bar(page).filter({ visible: true })).toHaveCount(0);
}
/** The map says that the open agent is gone, its terminal is gone too, and another agent opens as always. */
async function saysGone(page: Page, gone: string, other: string) {
  const words = page.getByRole("status").filter({ hasText: `${gone} is no longer in the list.` });
  await expect(words).toBeVisible({ timeout: 30_000 });
  await expect(tile(page, gone)).toHaveCount(0);
  await staysAtMap(page, other);
  await tile(page, other).click();
  await isOpen(page, other);
  await terminalRoundTrip(page);
}

test("a link opens its agent with the map on, and back leads to the map and not to the agent again", async ({ page }) => {
  test.setTimeout(240_000);
  const [linked, other] = names("Linked", "Other");
  await loginWorkspace(page, { bridge: "writer" });
  await withShells([linked, other], async () => {
    const id = await waitForSessionId(linked);
    await mapOn(page);
    await expect(tile(page, linked)).toBeVisible();
    const follow = async () => {
      await page.goto(`/workspace/connect?session=${id}`);
      await unlock(page);
      await isOpen(page, linked);
      await terminalRoundTrip(page);
      await expect.poll(() => new URL(page.url()).searchParams.has("session")).toBe(false);
    };
    await follow();
    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await staysAtMap(page, linked);
    await tile(page, other).click();
    await isOpen(page, other);

    // On a phone, with the browser's own way back.
    await page.setViewportSize({ width: 390, height: 844 });
    await follow();
    await page.goBack();
    await staysAtMap(page, linked);
  });
});

test("an open agent that is removed leads back to the map, which says so", async ({ page }) => {
  test.setTimeout(240_000);
  const [here, elsewhere, stays] = names("Here", "Elsewhere", "Stays");
  await loginWorkspace(page, { bridge: "writer" });
  await withShells([here, elsewhere, stays], async () => {
    const id = await waitForSessionId(elsewhere);
    await mapOn(page);
    // Removed in this page.
    await tile(page, here).click();
    await isOpen(page, here);
    await terminalRoundTrip(page);
    await bar(page).getByRole("button", { name: `More about ${here}` }).click();
    await page.getByRole("menu", { name: "Session actions" }).getByRole("menuitem", { name: "Remove", exact: true }).click();
    await page.getByRole("dialog", { name: `Remove “${here}”?` }).getByRole("button", { name: "Remove session" }).click();
    await saysGone(page, here, stays);

    // Removed on its computer, while a phone shows it.
    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await tile(page, elsewhere).click();
    await isOpen(page, elsewhere);
    await terminalRoundTrip(page);
    expect((await bridgeApiFetch("DELETE", `/api/sessions/${id}`)).status).toBeLessThan(300);
    await saysGone(page, elsewhere, stays);
  });
});

test("a reload with an agent open comes back to it, and a reload of the map stays on the map", async ({ page }) => {
  test.setTimeout(240_000);
  const [open, other] = names("Open", "Other");
  await loginWorkspace(page, { bridge: "writer" });
  await withShells([open, other], async () => {
    await mapOn(page);
    await tile(page, open).click();
    await isOpen(page, open);
    const before = await terminalRoundTrip(page);
    await page.reload();
    await unlock(page);
    await isOpen(page, open);
    // The same program: what it wrote before is there again.
    await expect(page.locator(".xterm-rows").first()).toContainText(before, { timeout: 30_000 });
    await terminalRoundTrip(page);

    await bar(page).getByRole("button", { name: /^Back to the map/ }).click();
    await staysAtMap(page, open);
    await page.reload();
    await unlock(page);
    await staysAtMap(page, other);
    await tile(page, other).click();
    await isOpen(page, other);
    await terminalRoundTrip(page);
  });
});
