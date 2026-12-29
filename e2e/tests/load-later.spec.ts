import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** The Skills page and the model routing are not part of the first load: the terminal comes first. */
test.use({ viewport: { width: 1280, height: 800 } });

const SCRIPTS = /\/_next\/static\/chunks\/.*\.js/, WORDS = "Show managed skills"; // Only the Skills page has them.
async function openSkills(page: Page) {
  await page.getByRole("button", { name: "Computers", exact: true }).click();
  await page.getByRole("dialog", { name: "Computers", exact: true }).getByRole("button", { name: "Skills", exact: true }).click();
  return page.getByRole("dialog", { name: "Skills", exact: true });
}

test("the Skills page is here after the first terminal, and opens although nothing more can be fetched", async ({ page }) => {
  test.setTimeout(120_000);
  const name = `Later ${randomUUID().slice(0, 6)}`;
  let here = false;
  page.on("response", response => { if (SCRIPTS.test(response.url())) response.text().then(text => { here ||= text.includes(WORDS); }, () => {}); });
  await withShells([name], async () => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await page.getByText(name, { exact: true }).filter({ visible: true }).first().click();
    await expect(page.locator(".xterm-rows")).toContainText("$", { timeout: 45_000 });
    await expect.poll(() => here, { timeout: 45_000 }).toBe(true);
    await page.route(SCRIPTS, route => route.abort());
    const skills = await openSkills(page);
    await expect(skills.getByRole("searchbox")).toBeVisible(); await expect(skills.getByRole("button", { name: "Try again" })).toHaveCount(0);
  });
});

test("who opens the Skills page before it is here sees that it loads, and then has it", async ({ page }) => {
  test.setTimeout(120_000);
  let letGo = () => {};
  const free = new Promise<void>(resolve => { letGo = resolve; });
  await page.route(SCRIPTS, async route => {
    const response = await route.fetch();
    if ((await response.text()).includes(WORDS)) await free;
    await route.fulfill({ response });
  });
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  const skills = await openSkills(page);
  await expect(skills.getByRole("status")).toHaveText("Loading…"); await expect(skills.getByRole("searchbox")).toHaveCount(0);
  letGo();
  await expect(skills.getByRole("searchbox")).toBeVisible({ timeout: 45_000 });
});
