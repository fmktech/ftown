import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { openSession } from "../helpers/app";
import { test } from "../helpers/fixtures";
import { controlBroker, controlDirect, expectTerminalPath, terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

async function terminalInput(page: Page, command: string) {
  await page.locator(".xterm:visible").click();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

test("switching terminal views preserves the running shell on the direct PQ connection", async ({ page }) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const first = "Preserved shell " + suffix;
  const second = "Other shell " + suffix;
  await withShells([first, second], async () => {
    await loginWorkspace(page, { bridge: "writer" });
    await openSession(page, first);
    await expectTerminalPath(page, "Direct connection");
    await terminalRoundTrip(page);
    await terminalInput(page, `export E2E_STATE='${suffix}'; printf 'SAVED%s\\n' "$E2E_STATE"`);
    await expect(page.locator(".xterm:visible .xterm-rows")).toContainText("SAVED" + suffix);

    await openSession(page, second);
    await terminalRoundTrip(page);
    await openSession(page, first);
    await expectTerminalPath(page, "Direct connection");
    await terminalRoundTrip(page);
    await terminalInput(page, 'printf "RESTORED%s\\n" "$E2E_STATE"');
    await expect(page.locator(".xterm:visible .xterm-rows")).toContainText("RESTORED" + suffix);
  });
});

test("a disconnected workspace terminal reconnects without replaying offline input", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const broker = await controlBroker(page);
  const name = "Reconnected shell " + randomUUID();
  await withShells([name], async () => {
    await loginWorkspace(page, { bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);

    await broker.disconnect();
    await page.getByRole("button", { name: "Computers", exact: true }).click();
    const computers = page.getByRole("dialog", { name: "Computers" });
    const writer = computers.getByRole("region", { name: "E2E Writer", exact: true });
    await expect(writer.getByText("Reconnecting", { exact: true })).toBeVisible();
    await computers.getByRole("button", { name: "Close computers" }).click();
    await terminalInput(page, "export E2E_OFFLINE=replayed");

    await broker.reconnect();
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);
    await terminalInput(page, 'printf "AFTER%s\\n" "${E2E_OFFLINE:-paused}"');
    await expect(page.locator(".xterm:visible .xterm-rows")).toContainText("AFTERpaused");
  });
});
