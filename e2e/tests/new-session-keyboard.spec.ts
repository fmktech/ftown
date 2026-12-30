import { expect } from "@playwright/test";
import { login } from "../helpers/app";
import { test } from "../helpers/fixtures";

/** Nothing that comes by itself takes the keyboard from the window for a new agent, however busy the device is. */
for (const face of ["classic", "map"] as const) test(`what is typed at once in New Session stays where it was typed (${face})`, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // A busy device: what the page wants to do "in a moment" waits until the test lets it go.
  await page.addInitScript(() => {
    const later = window.setTimeout.bind(window), held: (() => void)[] = [], world = window as unknown as { busy: boolean; letGo: () => void };
    world.busy = false;
    world.letGo = () => { world.busy = false; for (const run of held.splice(0)) run(); };
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => world.busy && !ms && typeof run === "function" ? (held.push(run), 0) : later(run, ms, ...rest)) as typeof window.setTimeout;
  });
  await login(page, { face });
  const form = page.getByRole("dialog", { name: "New Session" }), task = form.getByLabel(/^First (task|command)/), project = form.getByLabel("Project", { exact: true });
  const open = page.getByRole("button", { name: /^(Create a new session|New agent)$/ }).first();
  for (const time of ["first", "second"]) {
    await page.evaluate(() => { (window as unknown as { busy: boolean }).busy = true; });
    await open.click();
    await expect(task, time).toBeFocused(); // before anything that was put off has run
    await page.keyboard.type("Sort the receipts");
    await expect(project, time).toHaveValue(""); // nothing of the opening before
    await project.click();
    await page.keyboard.type("E2");
    await page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
    await page.keyboard.type("E");
    await expect(project, time).toHaveValue("E2E");
    await expect(task, time).toHaveValue("Sort the receipts");
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(form).toBeHidden();
  }
});

for (const face of ["classic", "map"] as const) test.describe(`with a finger (${face})`, () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test("New Session opens without the keyboard of the device, and goes to the field that is tapped", async ({ page }) => {
    await login(page, { face });
    const form = page.getByRole("dialog", { name: "New Session" }), project = form.getByLabel("Project", { exact: true });
    await page.getByRole("button", { name: /^(Create a new session|New agent)$/ }).first().tap();
    await expect(form).toBeFocused();
    await project.tap();
    await page.keyboard.type("E2E");
    await expect(project).toBeFocused();
    await expect(project).toHaveValue("E2E");
    await page.keyboard.press("Escape");
    await expect(form).toBeHidden();
  });
});
