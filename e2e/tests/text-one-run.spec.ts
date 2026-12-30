import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { expect } from "@playwright/test";
import { openSession } from "../helpers/app";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { controlBroker, controlDirect, expectTerminalPath, terminalPath, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The page is away for a moment, and the prompt it comes back to looks exactly the same. */
for (const [reruns, face] of [[0, "classic"], [1, "classic"], [2, "classic"], [0, "map"], [1, "map"]] as const) {
  test(`text typed while the line is away, and the program was started again ${reruns} times: ${reruns ? "it waits for the person" : "it goes by itself, once"} (${face})`, async ({ page }) => {
    test.setTimeout(180_000);
    await controlDirect(page, true);
    const broker = await controlBroker(page), name = "One run " + randomUUID().slice(0, 8), file = test.info().outputPath("ran");
    const rows = page.locator(".xterm:visible .xterm-rows"), held = page.getByTestId("held-input"), ran = () => existsSync(file) ? readFileSync(file, "utf8") : "";
    await withShells([name], async () => {
      await loginWorkspace(page, { face, bridge: "writer" });
      await openSession(page, name);
      await expectTerminalPath(page, "Encrypted relay");
      const id = await waitForSessionId(name), screen = async () => JSON.stringify((await bridgeApiFetch("GET", `/api/sessions/${id}/screen`)).body);
      const status = async () => ((await bridgeApiFetch("GET", `/api/sessions/${id}`)).body as { session: { status: string } }).session.status;
      await expect(rows).toHaveText(/[$%#>]\s*$/, { timeout: 45_000 });
      await expect(page.locator("[data-takes-input]")).toHaveCount(1, { timeout: 45_000 });
      const before = (await rows.textContent())!.trim();
      // For the page no time passes until it is back: held text goes by itself for ten seconds only, and the machine can be slow.
      await page.clock.setFixedTime(Date.now());
      await broker.disconnect();
      await expect(terminalPath(page, "Encrypted relay")).toBeHidden();
      await page.locator(".xterm:visible").click();
      await page.keyboard.type(`echo ran >> '${file}'`); await page.keyboard.press("Enter");
      await expect(held.getByRole("status")).toHaveText(/characters not sent/);
      for (let i = 0; i < reruns; i++) {
        expect((await bridgeApiFetch("POST", `/api/sessions/${id}/stop`)).status).toBe(200);
        await expect.poll(status).not.toBe("running");
        expect((await bridgeApiFetch("POST", `/api/sessions/${id}/retry`)).status).toBeLessThan(300);
        await expect.poll(status).toBe("running");
        await expect.poll(screen, { timeout: 30_000 }).toContain(before);
      }
      await broker.reconnect();
      await expectTerminalPath(page, "Encrypted relay");
      if (!reruns) { await expect.poll(ran, { timeout: 30_000 }).toBe("ran\n"); await expect(held).toBeHidden(); return; }
      const send = held.getByRole("button", { name: "Send", exact: true });
      await expect(send).toBeEnabled({ timeout: 30_000 });
      expect((await rows.textContent())!.trim()).toBe(before); // the same screen, so nothing else kept the text back
      expect(ran()).toBe("");
      await send.click();
      await expect.poll(ran, { timeout: 30_000 }).toBe("ran\n");
    });
  });
}
