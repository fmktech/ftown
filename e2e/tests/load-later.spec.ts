import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { backToAgents, openComputers, openSession } from "../helpers/app";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace, ownerCommand } from "../helpers/pq-workspace";

/** The Skills page and the model routing are not part of the first load: the terminal comes first. */
test.use({ viewport: { width: 1280, height: 800 } });

const SCRIPTS = /\/_next\/static\/chunks\/.*\.js/, WORDS = "Show managed skills"; // Only the Skills page has them.
async function openSkills(page: Page, face: "classic" | "map" = "classic") {
  await openComputers(page, face);
  await page.getByRole("dialog", { name: "Computers", exact: true }).getByRole("button", { name: "Skills", exact: true }).click();
  return page.getByRole("dialog", { name: "Skills", exact: true });
}

/**
 * The end of a test that looks into files on their way. The page may ask for one more at the last moment, and a file that arrives when the
 * page is gone cannot be read any more: so all that are on their way arrive first. `letGo`: those that are held back.
 */
async function letArrive(page: Page, letGo: () => void) {
  letGo();
  await page.unrouteAll({ behavior: "wait" });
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
  try {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    const skills = await openSkills(page);
    await expect(skills.getByRole("status")).toHaveText("Loading…"); await expect(skills.getByRole("searchbox")).toHaveCount(0);
    letGo();
    await expect(skills.getByRole("searchbox")).toBeVisible({ timeout: 45_000 });
  } finally { await letArrive(page, letGo); }
});

/** The board brings its own styles too. While they hang, the page goes on and a terminal made meanwhile gets its letters. */
const BOARD = { code: [SCRIPTS, "project-workspace-identity"], styles: [/\/_next\/static\/css\/.*\.css/, ".project-workspace-tabs"] } as const;
for (const file of ["code", "styles"] as const) for (const face of ["classic", "map"] as const) test(`a project board whose ${file} hang or fail holds up nothing, and comes with "Try again" (${face})`, async ({ page }) => {
  test.setTimeout(180_000);
  const mark = randomUUID().slice(0, 6), name = `Later ${mark}`, project = `Quarry ${mark}`;
  let now: "hangs" | "fails" | "comes" = "hangs", letGo = () => {}, held = 0;
  const free = new Promise<void>(resolve => { letGo = resolve; });
  await page.route(BOARD[file][0], async route => {
    const response = await route.fetch();
    if ((await response.text()).includes(BOARD[file][1])) {
      if (now === "hangs") { held++; await free; }
      if (now === "fails") { await route.abort(); return; }
    }
    await route.fulfill({ response });
  });
  const made = await ownerCommand<{ project: { id: string } }>("projects", "create", project, "--json");
  try { await withShells([name], async () => {
    await loginWorkspace(page, { face, bridge: "writer" });
    const open = () => (face === "map" ? page.getByRole("button", { name: `Board of ${project}`, exact: true })
      : page.getByRole("region", { name: project, exact: true }).getByRole("button", { name: /^Open board for / })).click();
    const board = page.getByRole("region", { name: `${project} board` }), words = board.getByRole("status"), here = board.getByRole("button", { name: "Back to workspace" });

    // It hangs: that is said, it can be left, and a terminal works meanwhile.
    await open();
    await expect(words).toHaveText("Loading…"); await expect(here).toHaveCount(0);
    await expect.poll(() => held, { message: "the file of the board was asked for and is held back" }).toBeGreaterThan(0);
    await expect(words).toHaveText("Loading…");
    await board.getByRole("button", { name: "Close", exact: true }).click();
    await expect(board).toHaveCount(0);
    // The Skills page is a part of its own: it does not wait for the board, nor for its styles.
    const skills = await openSkills(page, face);
    await expect(skills.getByRole("searchbox")).toBeVisible({ timeout: 45_000 });
    await skills.getByRole("button", { name: "Close skills" }).click(); await expect(skills).toHaveCount(0);
    await page.keyboard.press("Escape"); await expect(page.getByRole("dialog")).toHaveCount(0);
    await openSession(page, name); await terminalRoundTrip(page);

    // It fails: that is said too, and nothing is lost for the next press.
    now = "fails"; letGo();
    if (face === "map") await backToAgents(page, face);
    await open();
    await expect(words).toHaveText("This could not be loaded. Check the connection.");
    now = "comes"; await board.getByRole("button", { name: "Try again" }).click();
    await expect(here).toBeVisible({ timeout: 45_000 }); await expect(board).toBeFocused();
    await expect(board.getByRole("navigation", { name: "Project views" })).toHaveCSS("display", "flex"); // It is drawn with its styles.
    await here.click(); await expect(board).toHaveCount(0);
  }, project); } finally { try { await letArrive(page, letGo); } finally { await ownerCommand("projects", "delete", made.project.id, "--json"); } }
});
