import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { openSession } from "../helpers/app";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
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
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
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

/** What the page says about text typed while the terminal is not connected. */
const heldInput = (page: Page) => page.getByTestId("held-input");

/** Types a command while the relay is gone. The page says at once that the text waits, and never what it is: it can be a password. */
async function typeOffline(page: Page, command: string) {
  await terminalInput(page, command);
  await expect(heldInput(page).getByRole("status")).toHaveText(new RegExp(`^${command.length + 1} characters not sent`));
  await expect(heldInput(page)).not.toContainText(command);
}

test("text typed while the terminal is disconnected for long waits for the person: Discard drops it, Send sends it once", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const broker = await controlBroker(page);
  const name = "Reconnected shell " + randomUUID();
  const rows = page.locator(".xterm:visible .xterm-rows"), action = (label: string) => heldInput(page).getByRole("button", { name: label, exact: true });
  const awayWith = async (command: string) => {
    await broker.disconnect();
    await page.getByRole("button", { name: "Computers", exact: true }).click();
    const computers = page.getByRole("dialog", { name: "Computers" });
    const writer = computers.getByRole("region", { name: "E2E Writer", exact: true });
    await expect(writer.getByText("Reconnecting", { exact: true })).toBeVisible();
    await computers.getByRole("button", { name: "Close computers" }).click();
    await typeOffline(page, command);
    await expect(heldInput(page).getByRole("status")).toHaveText(/not sent$/, { timeout: 20_000 }); // too old to be sent by itself
    await expect(action("Send")).toBeDisabled();
    await broker.reconnect();
    await expectTerminalPath(page, "Encrypted relay");
    await expect(action("Send")).toBeEnabled({ timeout: 30_000 });
  };
  await withShells([name], async () => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);

    await awayWith("export E2E_OFFLINE=replayed");
    await terminalRoundTrip(page);
    await terminalInput(page, 'printf "AFTER%s\\n" "${E2E_OFFLINE:-paused}"');
    await expect(rows).toContainText("AFTERpaused");
    await action("Discard").click();
    await expect(heldInput(page)).toBeHidden();
    await terminalInput(page, 'printf "DISCARDED%s\\n" "${E2E_OFFLINE:-paused}"');
    await expect(rows).toContainText("DISCARDEDpaused");

    await awayWith("E2E_SENT=$((E2E_SENT + 1))");
    await action("Send").click();
    await expect(heldInput(page)).toBeHidden();
    await terminalInput(page, 'printf "SENT%s\\n" "${E2E_SENT:-0}"');
    await expect(rows).toContainText("SENT1");
    await expect(inputNotice(page)).toBeHidden();
  });
});

test("text typed during a short gap is sent once by itself, but only to the screen it was typed for", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const broker = await controlBroker(page);
  const name = "Short gap shell " + randomUUID(), changed = test.info().outputPath("screen-changes");
  const rows = page.locator(".xterm:visible .xterm-rows");
  // How long a reconnect takes depends on the machine. For the page no time passes until it is back, so a gap of up to 30 s is a short one.
  // (After more than that it takes the computer's messages for messages from the future, and ignores them.)
  const shortGap = async (during: () => Promise<void>) => {
    await expect(rows).toHaveText(/[$%#>]\s*$/); // the prompt is there: nothing more comes to this screen by itself
    await page.clock.setFixedTime(Date.now());
    await broker.disconnect();
    await expect(page.getByTestId("terminal-header").getByText("Encrypted relay", { exact: true })).toBeHidden();
    await during();
    await broker.reconnect();
    await expectTerminalPath(page, "Encrypted relay");
  };
  /** `after`: how long the person paused before it, for the page. It joins text that waits if it follows on it within a second. */
  const count = async (label: string, after = 0) => {
    await page.clock.setFixedTime(Date.now() + after);
    await terminalInput(page, `printf "${label}%s\\n" "\${E2E_COUNT:-0}"`);
  };
  await withShells([name], async () => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);

    await shortGap(() => typeOffline(page, "E2E_COUNT=$((E2E_COUNT + 1))"));
    await expect(heldInput(page)).toBeHidden({ timeout: 30_000 });
    await count("SAME");
    await expect(rows).toContainText("SAME1");

    await terminalInput(page, `( until [ -e '${changed}' ]; do sleep 0.1; done; printf 'ANOTHER%s\\n' SCREEN ) &`);
    await terminalRoundTrip(page);
    const id = await waitForSessionId(name);
    await shortGap(async () => {
      await typeOffline(page, "E2E_COUNT=$((E2E_COUNT + 1))");
      writeFileSync(changed, "");
      // The computer itself has the other screen before the page is back.
      await expect.poll(async () => JSON.stringify((await bridgeApiFetch("GET", `/api/sessions/${id}/screen`)).body)).toContain("ANOTHERSCREEN");
    });
    await expect(rows).toContainText("ANOTHERSCREEN", { timeout: 30_000 });
    await expect(heldInput(page).getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
    await expect(heldInput(page).getByRole("status")).toHaveText(/not sent$/);
    await count("OTHER", 2_000);
    await expect(rows).toContainText("OTHER1");
    await expect(inputNotice(page)).toBeHidden();
  });
});

test("input typed while the computer stands still waits for the person, and does not reach the shell by itself later", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const name = "Frozen shell " + randomUUID().slice(0, 8);
  const bridge = Number(readFileSync(join(E2E_DIR, ".bridge.pid"), "utf8"));
  await withShells([name], async () => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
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
      // Nobody can know yet whether the computer has it. The end of the command before can be unconfirmed too, though its output is there.
      await expect(heldInput(page).getByRole("status")).toHaveText(/^\d+ characters not confirmed yet$/, { timeout: 90_000 });
      await expect(heldInput(page)).not.toContainText("secret-input");
    } finally {
      process.kill(bridge, "SIGCONT");
    }
    await expectTerminalPath(page, "Encrypted relay");
    // The computer has said how far it came: exactly this input is missing. It is too old to be sent by itself.
    await expect(heldInput(page).getByRole("status")).toHaveText("13 characters not sent", { timeout: 30_000 });
    await expect(heldInput(page).getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
    // The shell runs this first command after the reconnect as it was typed: nothing of the input before stands in front of it.
    await terminalRoundTrip(page);
    const rows = page.locator(".xterm:visible .xterm-rows");
    await expect(rows).not.toContainText("secret");
    await heldInput(page).getByRole("button", { name: "Discard", exact: true }).click();
    await expect(heldInput(page)).toBeHidden(); await expect(inputNotice(page)).toBeHidden();
    await terminalRoundTrip(page);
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
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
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
