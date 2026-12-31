import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";
import { atomicHtml, createPreviewFixture, previewSimpleHtml } from "../helpers/session-preview";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

/**
 * Somebody types into a terminal on a phone while its agent asks something and shows a page. Neither may cover the terminal, take the keyboard
 * or change its size: every letter arrives in the program, which is asked for the size itself.
 */
test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

/** The installed command, as an agent calls it. */
const ask = (id: string, question: string) => promisify(execFile)(process.execPath, [join(E2E_DIR, "../bridge/dist/ftown-cli.js"), "sessions", "attention", "--title", "Paper", "--message", question, "--option", "Yes", "--option", "No"],
  { env: isolatedEnv(BRIDGE_HOME, { FTOWN_SESSION_ID: id }), timeout: 30_000 });
/** Writes down every size the terminal has from now on. */
const watch = (page: Page) => page.locator(".xterm:visible").evaluate(element => {
  const sizes: string[] = Object.assign(window, { sizes: [] as string[] }).sizes;
  new ResizeObserver(() => { const { width, height } = element.getBoundingClientRect(), size = `${Math.round(width)}x${Math.round(height)}`; if (sizes.at(-1) !== size) sizes.push(size); }).observe(element);
});
const sizes = (page: Page) => page.evaluate(() => (window as unknown as { sizes: string[] }).sizes);

for (const map of [false, true]) {
  test(`what an agent asks and shows leaves a terminal alone in which somebody types, ${map ? "the map" : "today's page"} on a phone`, async ({ page }) => {
    test.setTimeout(240_000);
    const name = `Fig ${randomUUID().slice(0, 6)}`, file = test.info().outputPath("typed"), typed = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    const fixture = await createPreviewFixture();
    try {
      await loginWorkspace(page, { face: "classic", bridge: "writer" });
      const id = await fixture.create(name);
      await atomicHtml(join(fixture.directory, "plan.html"), previewSimpleHtml("Fig plan", 1));
      if (map) {
        await page.getByRole("button", { name: "Open navigation menu" }).click();
        await page.getByRole("button", { name: "Map view" }).click();
        await page.getByRole("button", { name: new RegExp(`^${name}, `) }).tap();
      } else {
        await page.getByRole("tab", { name: "Workspace", exact: true }).tap();
        await page.locator("#dashboard-sidebar button[data-session-select]").filter({ has: page.getByText(name, { exact: true }) }).tap();
      }
      const terminal = page.locator(".xterm:visible"), field = page.locator('.touch-control-bar input[aria-label="Terminal input"]');
      await expect(terminal.locator(".xterm-rows")).toHaveText(/[$%#>]\s*$/, { timeout: 45_000 });
      // On a phone the letters go through the field of the key bar; the one of the terminal itself is read-only there.
      await page.getByRole("button", { name: "Show keyboard", exact: true }).tap();
      await expect(field).toBeFocused();
      const size = `echo "$(stty size) said" >> '${file}'`;
      await page.keyboard.type(size); await page.keyboard.press("Enter");
      await expect.poll(typed, { timeout: 30_000 }).toHaveLength(1);
      await watch(page);
      await expect.poll(() => sizes(page)).toHaveLength(1);

      // Both arrive in the middle of a line.
      await page.keyboard.type(size.slice(0, 12));
      await ask(id, "Which paper?");
      const row = page.getByRole("tablist", { name: "Workspace navigation" }), line = page.getByRole("region", { name: "Open question" });
      const mark = page.getByRole("button", { name: `1 open question or message of ${name}` });
      if (map) await expect(mark).toBeVisible({ timeout: 30_000 });
      else await expect(row.getByRole("tab", { name: "Waiting", exact: true })).toHaveAccessibleDescription("1 waiting", { timeout: 30_000 });
      await fixture.register(id, "plan.html");
      if (map) await expect(page.getByRole("button", { name: `More about ${name}. New preview` })).toBeVisible({ timeout: 30_000 });
      else await expect(page.locator('[id="session-preview-panel"]')).toBeHidden();
      await expect(terminal).toBeVisible(); await expect(field).toBeFocused();
      if (map) { await expect(row).toHaveCount(0); await expect(line).toHaveCount(0); }
      else await expect(row.getByRole("tab", { name: "Terminal", exact: true })).toHaveAttribute("aria-selected", "true");
      await page.keyboard.type(size.slice(12)); await page.keyboard.press("Enter");
      await expect.poll(typed, { timeout: 30_000 }).toHaveLength(2);
      expect(typed()[1]).toBe(typed()[0]);
      expect(await sizes(page)).toHaveLength(1);

      if (map) {
        // Without the keyboard both take their room, at once, and the question is answered from there.
        const box = (await mark.boundingBox())!; expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
        const [title, bar] = await Promise.all([page.getByRole("heading", { name }).boundingBox(), page.getByTestId("terminal-header").evaluate(element => element.scrollWidth <= element.clientWidth)]);
        expect(title!.width).toBeGreaterThan(60); expect(bar).toBe(true);
        await page.screenshot({ path: test.info().outputPath("typing.png") });
        await field.blur();
        await expect(line).toBeVisible(); await expect(row).toBeVisible(); await expect(mark).toHaveCount(0);
        await page.screenshot({ path: test.info().outputPath("not-typing.png") });
        expect((await sizes(page)).length).toBeGreaterThan(1);
        await line.getByRole("button", { name: "Answer" }).tap();
        await line.getByRole("radio", { name: "Yes" }).check();
        await line.getByRole("button", { name: "Send answer" }).tap();
      } else {
        await page.screenshot({ path: test.info().outputPath("typing.png") });
        await row.getByRole("tab", { name: "Waiting", exact: true }).tap();
        const pane = page.getByRole("region", { name: "Waiting for you" });
        await pane.getByRole("radio", { name: "Yes" }).check();
        await pane.getByRole("button", { name: "Send answer" }).tap();
      }
      await expect.poll(async () => ((await bridgeApiFetch("GET", `/api/sessions/${id}/attention?includeResolved=true`)).body as { events: Array<{ resolvedAt?: string }> }).events.every(event => event.resolvedAt), { timeout: 30_000 }).toBe(true);
    } finally { await fixture.cleanup(); }
  });
}
