import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/** The Overview beside a manager's terminal is closed by hand and stays closed: after a reload, and when an agent below asks something. */
test.use({ viewport: { width: 1440, height: 900 } });

const bar = (page: Page) => page.getByTestId("terminal-header");
const ask = (id: string) => promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), "sessions", "attention", "--to", "human", "--title", "Paper", "--message", "Which paper?", "--option", "Yes", "--option", "No"],
  { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
async function unlock(page: Page) {
  const button = page.getByRole("button", { name: "Unlock with passkey", exact: true });
  await expect(button.or(page.getByRole("button", { name: /^Account: /  })).or(bar(page)).first()).toBeVisible({ timeout: 45_000 });
  if (await button.isVisible()) await button.click();
}

for (const map of [false, true]) {
  test(`the Overview is closed, stays closed and is opened again, ${map ? "the map" : "today's page"}`, async ({ page }) => {
    test.setTimeout(240_000);
    const mark = randomUUID().slice(0, 6), boss = `Fig ${mark}`, worker = `Plum ${mark}`, ids: string[] = [];
    const create = async (name: string, more: object = {}) => {
      const made = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name, command: "exec /bin/bash --norc -i", ...more } });
      expect(made.status, JSON.stringify(made.body)).toBe(201); const { id } = (made.body as { session: { id: string } }).session; ids.unshift(id); return id;
    };
    const overview = page.getByRole("region", { name: `Overview: ${boss}` }), offer = (words = "") => bar(page).getByRole("button", { name: `Overview${words}`, exact: true });
    const separator = page.getByRole("separator", { name: "Resize terminal and preview" }), width = async () => (await page.locator(".xterm:visible").boundingBox())!.width;
    const open = () => map ? page.getByRole("button", { name: new RegExp(`^${boss}, `) }).click() : page.locator("#dashboard-sidebar button[data-session-select]").filter({ has: page.getByText(boss, { exact: true }) }).click();
    try {
      const parent = await create(boss), child = await create(worker, { parentSessionId: parent });
      await loginWorkspace(page, { face: "classic", bridge: "writer" });
      if (map) { await page.getByRole("button", { name: /^Account: / }).click(); await page.getByRole("button", { name: "Map view" }).click(); }
      await open();
      await expect(overview).toBeVisible({ timeout: 45_000 }); await terminalRoundTrip(page);
      const narrow = await width(), high = async () => (await bar(page).boundingBox())!.height, asBefore = await high();
      await page.screenshot({ path: test.info().outputPath("open.png") });

      await page.getByRole("button", { name: "Close Overview", exact: true }).click();
      await expect(overview).toHaveCount(0); await expect(separator).toHaveCount(0);
      await expect.poll(width).toBeGreaterThan(narrow * 1.5);
      // The button takes no row from the terminal: the header stays one line.
      await expect(offer()).toBeVisible(); expect(await high()).toBe(asBefore);
      // The keyboard is in the terminal, without a click.
      await expect(page.locator(".xterm:visible textarea")).toBeFocused();
      await page.keyboard.type("echo cl''osed"); await page.keyboard.press("Enter");
      await expect(page.locator(".xterm:visible .xterm-rows")).toContainText("closed");

      await page.reload(); await unlock(page);
      if (!map) await open();
      await expect(offer()).toBeVisible({ timeout: 45_000 }); await terminalRoundTrip(page); await expect(overview).toHaveCount(0);
      const wide = await width(), room = async (words = "") => (await offer(words).boundingBox())!.width, plain = await room();
      // The same in a narrow header (about 820 px), where the button is its symbol only.
      const narrowHigh = async () => {
        await page.setViewportSize({ width: 1080, height: 900 }); await expect.poll(async () => (await bar(page).boundingBox())!.width).toBeLessThan(860);
        await expect(bar(page).getByText("Overview", { exact: true })).toBeHidden(); const now = await high();
        await page.setViewportSize({ width: 1440, height: 900 }); await expect.poll(width).toBe(wide); return now;
      };
      const narrowBefore = map ? 0 : await narrowHigh(); if (!map) expect(narrowBefore).toBe(asBefore);

      await ask(child);
      await expect(offer(", 1 open request")).toBeVisible({ timeout: 30_000 });
      await expect(overview).toHaveCount(0); expect(await width()).toBe(wide); expect(await high()).toBe(asBefore);
      // On today's page the header could break into two lines when the button grew.
      if (!map) { expect(await narrowHigh()).toBe(narrowBefore); await expect.poll(() => room(", 1 open request")).toBe(plain); }
      await expect(page.locator(".xterm:visible textarea")).toBeFocused();
      // The button stands in the header: it covers no text of the terminal.
      const [button, terminal] = await Promise.all([offer(", 1 open request").boundingBox(), page.locator(".xterm:visible").boundingBox()]);
      expect(button!.y + button!.height).toBeLessThanOrEqual(terminal!.y);
      await page.screenshot({ path: test.info().outputPath("closed.png") });

      await offer(", 1 open request").click();
      await expect(overview).toBeVisible(); await expect(page.getByRole("tabpanel", { name: "Overview" })).toBeFocused(); await expect(bar(page).getByRole("button", { name: /^Overview/ })).toHaveCount(0);
    } finally { for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`).catch(() => undefined); }
  });
}
