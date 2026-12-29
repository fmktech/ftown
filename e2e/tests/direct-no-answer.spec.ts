import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { behindRouters } from "../helpers/router";

/**
 * The direct connection passes nothing on any more, but the browser still calls it alive. The page has to find that out by what was
 * typed and gets no answer, and to go on over the relay. The line runs once. What is not proved to have arrived is the person's to
 * send, and what did arrive is never offered.
 */
for (const { what, typedBefore, requestsLost, offered } of [
  { what: "Enter is lost", typedBefore: true, requestsLost: true, offered: true },
  { what: "the answer to Enter is lost", typedBefore: true, requestsLost: false, offered: false },
  { what: "only the beginning of a line arrives", typedBefore: false, requestsLost: false, offered: true },
]) {
  test(`a direct connection dies unnoticed and ${what}: the page goes on over the relay, the line runs once`, async ({ page }) => {
    test.setTimeout(150_000);
    const id = randomUUID().slice(0, 8), name = `Still ${id}`, file = join(E2E_DIR, `.bridge-home/ran-${id}`);
    const routers = await behindRouters(page);
    try {
      await loginWorkspace(page, { face: "classic", bridge: "writer" });
      await withShells([name], async () => {
        await page.getByRole("button", { name: /^Account: / }).click();
        await page.getByRole("button", { name: "Map view" }).click();
        await page.getByRole("button", { name: new RegExp(`^${name}, `) }).click();
        await terminalRoundTrip(page);
        const bar = page.getByTestId("terminal-header"), way = (text: string) => bar.getByRole("button", { name: `E2E Writer, ${text}` });
        await expect(way("Direct connection")).toBeVisible({ timeout: 45_000 });
        await terminalRoundTrip(page);
        const line = `echo ran >> '${file}' #${id}`, rows = page.locator(".xterm:visible .xterm-rows");
        if (typedBefore) { await page.keyboard.type(line); await expect(rows).toContainText(`#${id}`); }
        for (const router of routers) { router.answersLost = true; router.requestsLost = requestsLost; }
        if (!typedBefore) await page.keyboard.type(line);
        await page.keyboard.press("Enter");
        const began = Date.now();
        await expect(way("Not responding")).toBeVisible({ timeout: 10_000 });
        await expect(way("Encrypted relay")).toBeVisible({ timeout: 25_000 });
        test.info().annotations.push({ type: "seconds until the relay", description: String((Date.now() - began) / 1000) });
        const send = page.getByRole("button", { name: "Send", exact: true });
        if (offered) await send.click();
        await expect.poll(() => existsSync(file) && readFileSync(file, "utf8"), { timeout: 20_000 }).toBe("ran\n");
        await expect(send).toBeHidden();
        await terminalRoundTrip(page);
        expect(readFileSync(file, "utf8")).toBe("ran\n");
      });
    } finally { for (const router of routers) router.close(); }
  });
}
