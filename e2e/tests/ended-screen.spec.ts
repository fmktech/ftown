import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { controlDirect, expectTerminalPath, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

test("the last screen of an ended program is still there after the connection changed, and after a reload", async ({ page }) => {
  test.setTimeout(150_000);
  const name = `Ended ${randomUUID().slice(0, 6)}`, direct = await controlDirect(page);
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([name], async () => {
    const terminal = page.locator(".xterm:visible"), rows = terminal.locator(".xterm-rows");
    const text = async () => (await rows.textContent() ?? "").trim();
    const open = () => page.getByText(name, { exact: true }).filter({ visible: true }).first().click();
    await open();
    await expect(rows).toContainText("$", { timeout: 45_000 });
    await expectTerminalPath(page, "Direct connection");
    await terminal.click(); await page.keyboard.type("exit\n");
    await expect.poll(text, { timeout: 45_000 }).toBe("[exited]");
    await direct.disconnect();
    await expectTerminalPath(page, "Encrypted relay");
    await expect(page.locator("[data-takes-input]")).toHaveCount(1, { timeout: 45_000 }); // the new screen is read, and the old rows are gone
    // Its rows are painted a moment later. Until then there is nothing at all; painted, even an empty screen has the cell of its cursor.
    let painted = "";
    await expect.poll(async () => painted = await rows.textContent() ?? "").not.toBe("");
    expect(painted.trim()).toBe("[exited]");

    await page.reload();
    const unlock = page.getByRole("button", { name: "Unlock with passkey", exact: true }), entry = page.getByText(name, { exact: true }).filter({ visible: true });
    await expect(unlock.or(entry).first()).toBeVisible({ timeout: 45_000 });
    if (await unlock.isVisible()) await unlock.click();
    await open();
    await expect.poll(text, { timeout: 45_000 }).toBe("[exited]");
  });
});
