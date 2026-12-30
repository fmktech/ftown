import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";
import { atomicHtml, createPreviewFixture, previewSimpleHtml } from "../helpers/session-preview";

/** The one bar above an agent on a phone, with the map: nothing in it moves by itself, and the terminal keeps its size (ui/src/components/map/phone-places.ts). */
test.use({ hasTouch: true, isMobile: true });

const place = async (at: Locator) => { const { x, y, width, height } = (await at.boundingBox())!; return [x, y, width, height].map(Math.round); };
/** Buttons a finger misses, and whether the bar is wider than the screen. */
const faults = (bar: Locator) => bar.evaluate(element => ({
  low: [...element.querySelectorAll<HTMLElement>("button")].filter(button => button.offsetParent && Math.min(button.offsetWidth, button.offsetHeight) < 44).map(button => button.getAttribute("aria-label")),
  nameless: [...element.querySelectorAll<HTMLElement>("button")].filter(button => !button.getAttribute("aria-label")).length,
  wide: element.scrollWidth > element.clientWidth,
}));
const cover = (page: Page, edges: Record<string, number>) => page.evaluate(sides => { for (const [side, px] of Object.entries(sides)) document.documentElement.style.setProperty(`--safe-${side}`, `${px}px`); }, edges);

for (const width of [320, 390]) test(`one bar has all views of an agent, and none of them moves another or the terminal, ${width} px`, async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width, height: 780 });
  const stamp = randomUUID().slice(0, 6), name = `Orchard manager of the receipts ${stamp}`, worker = `Pear ${stamp}`, file = test.info().outputPath("typed");
  const typed = () => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  const fixture = await createPreviewFixture();
  let child = "";
  try {
    await loginWorkspace(page, { face: "map", bridge: "writer" });
    const id = await fixture.create(name);
    await atomicHtml(join(fixture.directory, "plan.html"), previewSimpleHtml("Receipt plan", 1));
    await page.getByRole("button", { name: new RegExp(`^${name}, `) }).tap();
    const bar = page.getByTestId("terminal-header"), terminal = page.locator(".xterm:visible"), tabs = page.getByRole("tablist", { name: "Workspace navigation" }), more = bar.getByRole("button", { name: /^More about / });
    const tab = (label: string | RegExp) => tabs.getByRole("tab", { name: label });
    await expect(terminal.locator(".xterm-rows")).toHaveText(/[$%#>]\s*$/, { timeout: 45_000 });
    await expect(tabs).toHaveCount(0);
    const size = await place(terminal), whole = await place(bar), dots = await place(more);

    // A line that was begun, and the keyboard put away: it is finished at the end, in the same terminal.
    const line = `echo "$(stty size)" >> '${file}'`, field = page.locator('.touch-control-bar input[aria-label="Terminal input"]');
    await page.getByRole("button", { name: "Show keyboard", exact: true }).tap(); await expect(field).toBeFocused();
    await page.keyboard.type(line); await page.keyboard.press("Enter"); await expect.poll(typed, { timeout: 30_000 }).toHaveLength(1);
    await page.keyboard.type(line.slice(0, 9)); await field.blur();

    await fixture.register(id, "plan.html");
    await expect(tab("Preview, new")).toBeVisible({ timeout: 30_000 });
    expect([await place(terminal), await place(bar), await place(more)]).toEqual([size, whole, dots]);
    await expect(tab("Terminal")).toHaveAttribute("aria-selected", "true");
    const before = [await place(tab("Terminal")), await place(tab(/^Preview/))];
    const made = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name: worker, parentSessionId: id } });
    expect(made.status, JSON.stringify(made.body)).toBe(201); child = (made.body as { session: { id: string } }).session.id;
    await expect(tab("Overview")).toBeVisible({ timeout: 30_000 });
    expect([await place(tab("Terminal")), await place(tab(/^Preview/)), await place(terminal), await place(more)]).toEqual([...before, size, dots]);
    expect(await faults(bar)).toEqual({ low: [], nameless: 0, wide: false });
    await page.screenshot({ path: test.info().outputPath("bar.png") });

    // Each view has the same bar above it, at the same place, and shows where one is.
    await tab(/^Preview/).tap();
    await expect(tab("Preview")).toHaveAttribute("aria-selected", "true"); await expect(terminal).toHaveCount(0);
    expect([await place(bar), await place(tab("Terminal")), await place(tab("Preview"))]).toEqual([whole, ...before]);
    await expect(page.locator('[id="session-preview-panel"]')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("preview.png") });
    await tab("Overview").tap(); await expect(tab("Overview")).toHaveAttribute("aria-selected", "true"); expect(await place(bar)).toEqual(whole);
    await tab("Terminal").tap();
    await expect(terminal).toBeVisible(); await expect.poll(() => place(terminal)).toEqual(size);
    // On a phone nothing raises the keyboard by itself.
    await expect(field).not.toBeFocused();
    await page.getByRole("button", { name: "Show keyboard", exact: true }).tap(); await expect(field).toBeFocused();
    await page.keyboard.type(line.slice(9)); await page.keyboard.press("Enter"); await expect.poll(typed, { timeout: 30_000 }).toHaveLength(2);
    expect(typed()[1]).toBe(typed()[0]);
    await field.blur();

    // Below the clock of the phone, and beside its camera when it lies on its side.
    await cover(page, { top: 59 }); await expect.poll(async () => (await place(bar))[1]).toBe(59);
    await page.setViewportSize({ width: 667, height: 375 }); await cover(page, { top: 0, left: 47, right: 47 });
    await expect.poll(async () => { const [x, , wide] = await place(bar); return x >= 47 && x + wide <= 620; }).toBe(true);
    expect(await faults(bar)).toEqual({ low: [], nameless: 0, wide: false });
    await page.screenshot({ path: test.info().outputPath("sideways.png") });

    await bar.getByRole("button", { name: /^Back to the map/ }).tap(); await expect(bar).toBeHidden();
  } finally {
    if (child) await bridgeApiFetch("DELETE", `/api/sessions/${child}`).catch(() => undefined);
    await fixture.cleanup();
  }
});
