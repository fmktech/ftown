import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** A project is hidden from its menu on the map. Its open agents stay open, and what is typed there still arrives. */
test.use({ viewport: { width: 1440, height: 860 } });

const side = (page: Page, name: string) => page.getByRole("region", { name: `Session workspace: ${name}` });
const rows = (page: Page, name: string) => side(page, name).locator(".xterm-rows");
const tile = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name}, `) });
const hasKeyboard = (page: Page, name: string) => expect(side(page, name).locator(".xterm-helper-textarea")).toBeFocused();
const prompt = (page: Page, name: string) => expect(rows(page, name)).toContainText("$", { timeout: 45_000 });
const toMap = (page: Page) => page.getByRole("button", { name: /^Back to the map/ }).click();

test("a project is hidden, shown again with Undo and from the menu, and two terminals of it come back after a reload", async ({ page }) => {
  test.setTimeout(180_000);
  const [fig, plum, pear] = ["Fig", "Plum", "Pear"].map(word => `${word} ${randomUUID().slice(0, 6)}`), project = `Orchard ${randomUUID().slice(0, 6)}`;
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  // Pear is in the project of the helper and stays on the map.
  await withShells([pear], async () => {
    const ids: string[] = [];
    try {
      for (const name of [fig, plum]) {
        const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: project, name, shellType: "shell", command: "exec /bin/bash --norc -i" } });
        expect(created.status).toBe(201);
        ids.push((created.body as { session: { id: string } }).session.id);
      }
      await page.getByRole("button", { name: /^Account: / }).click();
      await page.getByRole("button", { name: "Map view" }).click();
      const more = page.getByRole("button", { name: `More about ${project}` }), hide = page.getByRole("menuitem", { name: "Hide project" });

      // Escape gives the keyboard back to the button.
      await more.click(); await expect(hide).toBeVisible(); await page.keyboard.press("Escape"); await expect(more).toBeFocused();
      await more.click(); await hide.click();
      await expect(page.getByText(`${project} is hidden on the map and in the list.`)).toBeVisible();
      await expect(tile(page, fig)).toHaveCount(0); await expect(tile(page, pear)).toBeVisible();
      // The line does not take the keyboard: an Enter too many must not undo it.
      await expect(page.getByRole("button", { name: "Undo" })).not.toBeFocused();
      await page.getByRole("button", { name: "Undo" }).click();
      await expect(tile(page, fig)).toBeVisible(); await expect(page.getByText(/is hidden on the map/)).toHaveCount(0);

      await tile(page, fig).click(); await prompt(page, fig);
      await page.getByRole("button", { name: "Put something beside it" }).click();
      await page.getByRole("combobox").fill(plum); await expect(page.getByRole("option", { name: new RegExp(plum) })).toBeVisible(); await page.keyboard.press("Enter");
      await prompt(page, plum); await hasKeyboard(page, plum);
      await toMap(page); await more.click(); await hide.click(); await expect(tile(page, plum)).toHaveCount(0);

      // The browser's way back leads to both, although neither has a place on the map now.
      await page.goForward(); await hasKeyboard(page, plum); await expect(side(page, fig)).toBeVisible();
      await page.keyboard.type("echo at-$((40+2))-hidden"); await page.keyboard.press("Enter"); await expect(rows(page, plum)).toContainText("at-42-hidden");
      await page.reload(); await prompt(page, fig); await prompt(page, plum); await hasKeyboard(page, plum);

      await toMap(page); await expect(tile(page, pear)).toBeVisible(); await expect(tile(page, fig)).toHaveCount(0);
      await page.getByRole("button", { name: "Menu", exact: true }).click();
      await page.getByRole("button", { name: new RegExp(`^${project}`) }).click();
      await page.keyboard.press("Escape"); await expect(tile(page, fig)).toBeVisible(); await expect(tile(page, plum)).toBeVisible();
    } finally {
      for (const id of ids) await bridgeApiFetch("DELETE", `/api/sessions/${id}`);
    }
  });
});
