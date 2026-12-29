import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { createShellSession, login, openSession, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, readBridgePointer, waitForSessionId } from "../helpers/bridge-api";
import { E2E_DIR, UI_BASE_URL } from "../helpers/config";
import { join } from "node:path";

/** The browser's clipboard, a real bridge and a real tmux: an image goes to the session's computer, a program's copy comes back. */
const memberHome = process.env.E2E_SECOND_BRIDGE_HOME ?? join(E2E_DIR, ".bridge-home-2");
const terminal = (page: Page) => page.locator(".xterm-rows").first();

async function withShell(page: Page, bridgeHome: string | undefined, run: () => Promise<void>): Promise<void> {
  await login(page, { face: "classic" });
  await waitForBridgeOnline(page);
  const name = `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await createShellSession(page, name, readBridgePointer(bridgeHome).bridgeId);
  const id = await waitForSessionId(name, bridgeHome);
  try {
    await page.getByRole("dialog", { name: "New Session" }).waitFor({ state: "hidden", timeout: 30_000 });
    await openSession(page, name);
    await expect(terminal(page)).toContainText(/[$%#>]/, { timeout: 30_000 });
    await page.locator(".xterm-screen").first().click();
    await run();
  } finally {
    await bridgeApiFetch("DELETE", `/api/sessions/${id}`, { bridgeHome }).catch(() => undefined);
  }
}

test.beforeEach(async ({ context }) => { await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: UI_BASE_URL }); });

test("an image in the browser's clipboard reaches a session on another bridge as a file path", async ({ page }) => {
  test.setTimeout(150_000);
  await withShell(page, memberHome, async () => {
    // Noise does not compress, so the image takes several chunks.
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 400;
      const context = canvas.getContext("2d")!; const image = context.createImageData(400, 400);
      for (let offset = 0; offset < image.data.length; offset += 65_536) crypto.getRandomValues(image.data.subarray(offset, offset + 65_536));
      for (let alpha = 3; alpha < image.data.length; alpha += 4) image.data[alpha] = 255;
      context.putImageData(image, 0, 0);
      const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), "image/png"));
      const pasted = window as unknown as { pasted: Promise<{ size: number; sha256: string }> };
      pasted.pasted = new Promise(resolve => window.addEventListener("paste", async event => {
        const bytes = await event.clipboardData!.files[0].arrayBuffer();
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        resolve({ size: bytes.byteLength, sha256: [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("") });
      }, { capture: true, once: true }));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    });
    await page.keyboard.type("sha256sum < ");
    await page.keyboard.press("Shift+Insert");
    const image = await page.evaluate(() => (window as unknown as { pasted: Promise<{ size: number; sha256: string }> }).pasted);
    expect(image.size).toBeGreaterThan(300_000);
    await expect(page.getByText("Image pasted", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(terminal(page)).toContainText(/pasted-images/);
    await page.keyboard.press("Enter");
    await expect(terminal(page)).toContainText(image.sha256, { timeout: 20_000 });
  });
});

test("text a program copies through tmux reaches the browser's clipboard", async ({ page }) => {
  test.setTimeout(150_000);
  await withShell(page, undefined, async () => {
    // Claude Code copies this way inside tmux.
    await page.keyboard.type("printf 'copié-%s' $((6*7)) | tmux load-buffer -w -");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Copied", { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("copié-42");
  });
});
