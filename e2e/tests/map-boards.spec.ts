import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { waitForSessionId } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/** Boards and discussions beside their agents, asked from a real computer. Each test has a project of its own: other tests use the same computer before it. */
test.use({ viewport: { width: 1440, height: 860 } });

const BAD = "<img src=x onerror=alert(1)> **not bold**";
async function command<T>(args: string[], sessionId?: string): Promise<T> {
  const { stdout } = await promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), ...args, "--json"], { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: sessionId }), timeout: 45_000 });
  return JSON.parse(stdout) as T;
}
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const NEXT_TURN = { timeout: 75_000 };

async function mapOn(page: Page) {
  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("button", { name: "Map view" }).click();
  await expect(page.getByRole("region", { name: "Map of your agents" })).toBeVisible();
}

test("a board and an answered thread come to the map, open at the right place, and can be turned off", async ({ page }) => {
  test.setTimeout(300_000);
  const mark = randomUUID().slice(0, 6), name = `Fig ${mark}`, ticket = `Albums ${mark} ${BAD}`, title = `Tone ${mark}`, projectName = `Orchard ${mark}`;
  const board = (page: Page) => page.getByRole("region", { name: `Board of ${projectName}` }), talk = (page: Page) => page.getByRole("region", { name: `Discussion of ${projectName}` });
  const { project } = await command<{ project: { id: string } }>(["projects", "create", projectName]);
  const on = ["--project", project.id];
  try {
    await withShells([name], async () => {
      const id = await waitForSessionId(name);
      await command(["tickets", "create", "--title", ticket, "--link", id, ...on]);
      // The person begins the thread, an agent answers.
      const { id: threadId } = await command<{ id: string }>(["discuss", "post", "general", "--title", title, "--text", "Is it too stiff?", ...on]);
      await loginWorkspace(page, { face: "classic", bridge: "writer" });
      await mapOn(page);

      await expect(board(page).getByRole("button", { name: `Ticket Albums ${mark}`, exact: false })).toContainText(BAD);
      await expect(board(page).locator("img, strong")).toHaveCount(0);
      await expect(talk(page)).toContainText("Is it too stiff?");
      await expect(talk(page).getByRole("button", { name: new RegExp(`^${title}`) })).not.toHaveAccessibleName(/answered you/);
      await expect(tile(page, name)).toBeVisible();

      // What came while a terminal covered the map is there after the way back.
      await tile(page, name).click();
      await expect(page.locator(".xterm-rows")).toContainText("$", { timeout: 45_000 });
      await command(["discuss", "reply", threadId, "--text", `Shorter now ${mark}`, ...on], id);
      await page.getByRole("button", { name: /^Back to the map/ }).click();
      const answered = talk(page).getByRole("button", { name: `${title}, answered you. Open the thread` });
      await expect(answered).toBeVisible(NEXT_TURN);

      // The ticket opens as a ticket, the thread as a thread.
      await board(page).getByRole("button", { name: `Ticket Albums ${mark}`, exact: false }).click();
      await expect(page.getByRole("heading", { name: `Albums ${mark}`, level: 2 })).toHaveText(ticket);
      await page.getByRole("button", { name: "Close ticket" }).click();
      await page.getByRole("button", { name: "Back to workspace" }).click();
      await answered.click();
      await expect(page.getByRole("heading", { name: title, exact: true, level: 4 })).toBeVisible();
      await expect(page.getByText(`Shorter now ${mark}`).and(page.locator(":not(.m2 *)"))).toBeVisible();
      await page.getByRole("button", { name: "Back to workspace" }).click();
      await expect(talk(page)).toBeVisible();
      await expect(answered).toHaveCount(0);

      // A new ticket comes while the map stands there.
      await command(["tickets", "create", "--title", `Window ${mark}`, ...on]);
      await expect(board(page).getByRole("button", { name: `Ticket Window ${mark}`, exact: false })).toBeVisible(NEXT_TURN);

      await page.getByRole("button", { name: "Menu", exact: true }).click();
      await page.getByRole("switch", { name: /^Show boards/ }).click();
      await expect(board(page)).toHaveCount(0); await expect(talk(page)).toHaveCount(1);
      await page.getByRole("switch", { name: /^Show discussions/ }).click();
      await expect(talk(page)).toHaveCount(0);
      await page.keyboard.press("Escape");
      // After a new start the switches are as they were left.
      await page.reload();
      await expect(tile(page, name)).toBeVisible({ timeout: 45_000 }); await expect(board(page)).toHaveCount(0);
      await page.getByRole("button", { name: "Menu", exact: true }).click(); await page.getByRole("switch", { name: /^Show boards/ }).click();
      await expect(board(page).getByRole("button", { name: `Ticket Window ${mark}`, exact: false })).toBeVisible();
    }, projectName);
  } finally { await command(["projects", "delete", project.id]); }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("the newest ticket and the thread are rows of the project", async ({ page }) => {
    test.setTimeout(180_000);
    const mark = randomUUID().slice(0, 6), name = `Plum ${mark}`, projectName = `Orchard ${mark}`;
    const { project } = await command<{ project: { id: string } }>(["projects", "create", projectName]), on = ["--project", project.id];
    try {
      await withShells([name], async () => {
        await command(["tickets", "create", "--title", `Albums ${mark}`, ...on]);
        await command(["discuss", "post", "general", "--title", `Tone ${mark}`, "--text", "Is it too stiff?", ...on]);
        await loginWorkspace(page, { face: "classic", bridge: "writer" });
        await page.getByRole("button", { name: "Open navigation menu" }).tap();
        await page.getByRole("button", { name: "Map view" }).tap();
        const ticket = page.getByRole("button", { name: new RegExp(`Albums ${mark}`) }), thread = page.getByRole("button", { name: new RegExp(`Tone ${mark}`) });
        await expect(ticket).toBeVisible(); await expect(thread).toBeVisible();
        for (const row of [ticket, thread]) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await thread.tap(); await expect(page.getByRole("heading", { name: `Tone ${mark}`, exact: true, level: 4 })).toBeVisible();
        await page.getByRole("button", { name: "Back to workspace" }).tap();
        await ticket.tap(); await expect(page.getByRole("heading", { name: `Albums ${mark}`, level: 2 })).toBeVisible();
      }, projectName);
    } finally { await command(["projects", "delete", project.id]); }
  });
});
