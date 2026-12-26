import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { openSession } from "../helpers/app";
import { E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { controlBroker, controlDirect, expectTerminalPath, terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { slowRelay } from "../helpers/slow-relay";

const inputNotice = (page: Page) => page.getByTestId("terminal-input-notice");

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
    await expect(inputNotice(page)).toContainText("Not connected: your input was not sent");

    await broker.reconnect();
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);
    await terminalInput(page, 'printf "AFTER%s\\n" "${E2E_OFFLINE:-paused}"');
    await expect(page.locator(".xterm:visible .xterm-rows")).toContainText("AFTERpaused");
    await expect(inputNotice(page)).toBeHidden();
  });
});

test("input typed while the computer stands still is reported, and does not reach the shell later", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const name = "Frozen shell " + randomUUID().slice(0, 8);
  const bridge = Number(readFileSync(join(E2E_DIR, ".bridge.pid"), "utf8"));
  await withShells([name], async () => {
    await loginWorkspace(page, { bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);
    const header = page.getByTestId("terminal-header");
    await expect(header.getByText("Not responding", { exact: true })).toBeHidden();

    process.kill(bridge, "SIGSTOP");
    try {
      await terminalInput(page, "secret-input");
      await expect(header.getByText("Not responding", { exact: true })).toBeVisible();
      // The connection ends once the relay has heard nothing from the computer for about 30 s.
      await expect(inputNotice(page)).toHaveText(/^Your last input may not have arrived/, { timeout: 90_000 });
      await expect(inputNotice(page)).not.toContainText("secret-input");
    } finally {
      process.kill(bridge, "SIGCONT");
    }
    await expectTerminalPath(page, "Encrypted relay");
    await expect(inputNotice(page)).toBeVisible(); // also after the reconnect, until later input is confirmed
    // The shell runs this first command after the reconnect as it was typed: nothing of the input before stands in front of it.
    await terminalRoundTrip(page);
    await expect(inputNotice(page)).toBeHidden();
    const rows = page.locator(".xterm:visible .xterm-rows");
    await expect(rows).not.toContainText("secret");
    await expect(rows).not.toContainText("command not found");
  });
});

test("text typed while a direct connection replaces a slow relay arrives complete and in order", async ({ page }) => {
  test.setTimeout(180_000);
  const direct = await controlDirect(page, true);
  await slowRelay(page, 250);
  const name = "Changed path " + randomUUID().slice(0, 8);
  await withShells([name], async () => {
    await loginWorkspace(page, { bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);
    const directPath = page.getByTestId("terminal-header").getByText("Direct connection", { exact: true });
    await page.keyboard.type("echo '");
    let typed = "", changedAt = -1;
    const type = async () => { const key = String.fromCharCode(97 + typed.length % 26); typed += key; await page.keyboard.type(key, { delay: 100 }); };
    while (typed.length < 5) await type();
    await direct.reconnect();
    // Nobody clicks into the terminal again: it must keep the keyboard. Stops 10 keys after the change.
    while (changedAt < 0 || typed.length < changedAt + 10) {
      expect(typed.length, "keys typed before the direct connection").toBeLessThan(400);
      await type();
      if (changedAt < 0 && await directPath.isVisible()) changedAt = typed.length;
    }
    await page.keyboard.type("' | tr a-z A-Z");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await page.locator(".xterm:visible .xterm-rows").innerText()).replace(/\s+/g, "")).toContain(typed.toUpperCase());
    await expect(inputNotice(page)).toBeHidden();
  });
});
