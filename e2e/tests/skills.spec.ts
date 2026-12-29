import { randomUUID } from "node:crypto";
import { mkdir, lstat, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";

const memberHome = process.env.E2E_SECOND_BRIDGE_HOME ?? join(E2E_DIR, ".bridge-home-2");
const exists = (path: string) => lstat(path).then(() => true, () => false);

/** The Skills page, with both computers answered. */
async function openSkills(page: Page) {
  await page.getByRole("button", { name: "Computers", exact: true }).click();
  const computers = page.getByRole("dialog", { name: "Computers" });
  for (const name of ["E2E Writer", "E2E Member"]) {
    await expect(computers.getByRole("region", { name, exact: true }).getByText("Direct connection", { exact: true })).toBeVisible({ timeout: 45_000 });
  }
  await computers.getByRole("button", { name: "Skills", exact: true }).click();
  const skills = page.getByRole("dialog", { name: "Skills", exact: true });
  await expect(skills.getByRole("status").first()).toContainText("on 2 computers", { timeout: 30_000 });
  return skills;
}

test("a skill is deleted on two computers and comes back to exactly the places it was in", async ({ page }) => {
  test.setTimeout(180_000);
  const id = randomUUID().slice(0, 8), name = `e2e-delete-${id}`, neighbour = `e2e-stays-${id}`;
  const files = { "SKILL.md": `---\nname: ${name}\ndescription: Checks deleting ${id}\n---\nBody of ${id}\n`, "scripts/run.sh": `#!/bin/sh\necho ${id}\n` };
  const folder = (home: string, skill = name) => join(home, ".claude/skills", skill);
  const link = join(BRIDGE_HOME, ".agents/skills", name);
  const beside = join(folder(BRIDGE_HOME, neighbour), "SKILL.md"), stays = `---\nname: ${neighbour}\ndescription: Stays\n---\n`;
  const linked = async () => {
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(folder(BRIDGE_HOME));
  };
  const intact = async (home: string) => {
    for (const [path, content] of Object.entries(files)) expect(await readFile(join(folder(home), path), "utf8")).toBe(content);
    expect((await stat(join(folder(home), "scripts/run.sh"))).mode & 0o777).toBe(0o755);
  };
  const write = async (path: string) => {
    await mkdir(join(path, "scripts"), { recursive: true });
    await writeFile(join(path, "SKILL.md"), files["SKILL.md"]);
    await writeFile(join(path, "scripts/run.sh"), files["scripts/run.sh"], { mode: 0o755 });
  };
  try {
    // The writer reads it from a second place too, through a link; another skill lies beside it.
    for (const home of [BRIDGE_HOME, memberHome]) await write(folder(home));
    await mkdir(join(BRIDGE_HOME, ".agents/skills"), { recursive: true });
    await symlink(folder(BRIDGE_HOME), link);
    await mkdir(folder(BRIDGE_HOME, neighbour));
    await writeFile(beside, stays);

    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    const skills = await openSkills(page);
    const row = skills.getByRole("rowheader").filter({ has: page.getByText(name, { exact: true }) });
    await expect(row).toBeVisible();

    // The confirmation names every folder on every computer. Until the button is pressed, nothing happens.
    await skills.getByRole("button", { name: `Delete ${name}`, exact: true }).click();
    const erase = page.getByRole("dialog", { name: `Delete “${name}”?`, exact: true });
    const onWriter = erase.getByRole("region", { name: "E2E Writer", exact: true }), onMember = erase.getByRole("region", { name: "E2E Member", exact: true });
    await expect(onWriter.getByRole("listitem")).toHaveCount(2);
    await expect(onWriter).toContainText(`.claude/skills/${name}`);
    await expect(onWriter).toContainText(`.agents/skills/${name}`);
    await expect(onMember).toContainText(`.claude/skills/${name}`);
    for (const home of [BRIDGE_HOME, memberHome]) await intact(home);
    await linked();
    await erase.getByRole("button", { name: "Delete on 2 computers", exact: true }).click();
    const erased = page.getByRole("dialog", { name: "Deleted", exact: true });
    await expect(erased).toBeVisible({ timeout: 30_000 });
    for (const path of [folder(BRIDGE_HOME), link, folder(memberHome)]) expect(await exists(path), path).toBe(false);
    expect(await readFile(beside, "utf8")).toBe(stays);
    await erased.getByRole("button", { name: "Close", exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(skills.getByRole("rowheader").filter({ has: page.getByText(neighbour, { exact: true }) })).toBeVisible();

    // Back on one computer, from the list of deleted skills.
    await skills.getByText(/^Deleted skills \(\d+\)$/).click();
    const deleted = skills.locator("details.skill-earlier").filter({ hasText: name });
    await deleted.getByText(name, { exact: true }).click();
    await deleted.getByRole("combobox", { name: /^Computer for the version of / }).selectOption({ label: "E2E Writer" });
    await deleted.getByRole("button", { name: new RegExp(`^Bring back ${name} of `) }).click();
    const back = page.getByRole("dialog", { name: new RegExp(`^Bring back the “${name}” of `) });
    await expect(back).toContainText(`.agents/skills/${name}`);
    await back.getByRole("button", { name: "Bring back", exact: true }).click();
    const returned = page.getByRole("dialog", { name: "Brought back", exact: true });
    await expect(returned).toBeVisible({ timeout: 30_000 });
    await intact(BRIDGE_HOME);
    await linked();
    expect(await exists(folder(memberHome))).toBe(false);
    await returned.getByRole("button", { name: "Close", exact: true }).click();

    // The other computer gets its own back from the details of the skill, which is in the list again.
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.getByRole("button").click();
    const details = skills.getByRole("region", { name, exact: true });
    await details.getByText(/^Earlier versions/).click();
    await details.getByRole("button", { name: new RegExp(`^Bring back ${name} of .* on E2E Member$`) }).click();
    await back.getByRole("button", { name: "Bring back", exact: true }).click();
    await expect(returned).toBeVisible({ timeout: 30_000 });
    await intact(memberHome);
    await intact(BRIDGE_HOME);
    await linked();
    expect(await readFile(beside, "utf8")).toBe(stays);
  } finally {
    await rm(link, { force: true });
    for (const path of [folder(BRIDGE_HOME), folder(memberHome), folder(BRIDGE_HOME, neighbour)]) await rm(path, { recursive: true, force: true });
  }
});

test("the names of skills stay readable with many computers", async ({ page }) => {
  test.setTimeout(120_000);
  const name = `e2e-many-${randomUUID().slice(0, 8)}`, folder = join(BRIDGE_HOME, ".claude/skills", name);
  try {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${"A long description of what this skill does. ".repeat(5)}\n---\n`);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    const skills = await openSkills(page);
    await expect(skills.getByRole("rowheader").filter({ hasText: name })).toBeVisible();
    // Only two computers run here: the columns of the second are repeated.
    const widen = (count: number) => skills.evaluate((dialog, count) => {
      const table = dialog.querySelector<HTMLElement>(".skills-table")!;
      table.dataset.many = String(count > 3);
      table.style.setProperty("--columns", String(count));
      dialog.style.setProperty("--computers", String(count));
      for (const row of table.querySelectorAll("tr")) {
        const cells = [...row.querySelectorAll<HTMLElement>(":scope > :is(td[data-state],thead th[title])")];
        if (!cells.length) { (row.firstElementChild as HTMLTableCellElement).colSpan = count + 2; continue; }
        for (const extra of cells.slice(2)) extra.remove();
        for (let more = Math.min(cells.length, 2); more < count; more++) cells[1].after(cells[1].cloneNode(true));
      }
    }, count);
    const layout = () => skills.evaluate((dialog, name) => {
      const main = dialog.querySelector(".skills-main")!, box = (element: Element) => { const { left, width } = element.getBoundingClientRect(); return { left: Math.round(left), width: Math.round(width) }; };
      const header = [...dialog.querySelectorAll("th[scope=row]")].find(row => row.textContent!.includes(name))!;
      return { skill: box(header), filters: box(main.querySelector(".skills-filters")!), group: box(main.querySelector(".skills-group th > div")!),
        sideways: main.scrollWidth - main.clientWidth, page: document.documentElement.scrollWidth - innerWidth };
    }, name);
    for (const width of [1024, 1280, 1440, 1920]) for (const count of [1, 3, 6, 10]) {
      await page.setViewportSize({ width, height: 800 });
      await widen(Math.max(count, 2));
      const { skill, sideways, page: outside } = await layout();
      expect(skill.width, `${count} computers at ${width}`).toBeGreaterThanOrEqual(288);
      if (count <= 6) expect(sideways, `${count} computers at ${width}`).toBeLessThanOrEqual(0);
      expect(outside).toBeLessThanOrEqual(0);
    }
    // What does not fit goes sideways; the skill, its group and the filters stay.
    await page.setViewportSize({ width: 1024, height: 800 });
    const before = await layout();
    expect(before.sideways).toBeGreaterThan(200);
    await skills.locator(".skills-main").evaluate(main => { main.scrollLeft = 200; });
    const { skill, filters, group } = await layout();
    expect({ skill, filters, group }).toEqual({ skill: before.skill, filters: before.filters, group: before.group });
    // A phone has one line for each computer and nothing beside it.
    await page.setViewportSize({ width: 390, height: 844 });
    expect((await layout()).sideways).toBeLessThanOrEqual(0);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("earlier versions are cleaned up on the ticked computer only, and the last copy of a deleted skill stays unless it is ticked", async ({ page }) => {
  test.setTimeout(180_000);
  const id = randomUUID().slice(0, 8), used = `clean-used-${id}`, gone = `clean-gone-${id}`;
  const text = (name: string) => `---\nname: ${name}\ndescription: Made for the clean-up test.\n---\n`;
  const unit = async (home: string, name: string, days: number) => {
    const at = Date.now() - days * 24 * 60 * 60 * 1000;
    const path = join(home, ".ftown/skill-backups", name, `${new Date(at).toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-")}-${id}`);
    await mkdir(join(path, "shared"), { recursive: true });
    await writeFile(join(path, "shared/SKILL.md"), text(name));
    await writeFile(join(path, "backup.json"), JSON.stringify({ version: 1, action: "remove", name, at }));
    return path;
  };
  const skill = join(BRIDGE_HOME, ".agents/skills", used);
  try {
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), text(used));
    const old = await unit(BRIDGE_HOME, used, 60), young = await unit(BRIDGE_HOME, used, 2), last = await unit(BRIDGE_HOME, gone, 50), other = await unit(memberHome, gone, 50);
    const kept = () => Promise.all([old, young, last, other, skill].map(exists));
    // What goes is moved here first and erased after that, possibly later than the answer.
    const erased = () => expect.poll(() => exists(join(BRIDGE_HOME, ".ftown/skill-backups/.cleaning"))).toBe(false);
    await login(page, { face: "classic" });
    await waitForBridgeOnline(page);
    const skills = await openSkills(page);
    await skills.getByRole("button", { name: "Clean up…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Clean up earlier versions", exact: true });
    const computer = dialog.getByRole("region", { name: "E2E Writer", exact: true });
    await computer.getByRole("checkbox", { name: /^E2E Writer/ }).check();
    await expect(computer.getByRole("list", { name: "Goes on E2E Writer, largest first" })).toContainText(used, { timeout: 30_000 });
    const tick = computer.getByRole("checkbox", { name: new RegExp(`^${gone}`) });
    await expect(tick).not.toBeChecked();
    expect(await kept()).toEqual([true, true, true, true, true]);
    await dialog.getByRole("button", { name: /^Delete \d+ earlier versions?, / }).click();
    const done = page.getByRole("dialog", { name: "Cleaned up", exact: true });
    await expect(done).toBeVisible({ timeout: 30_000 });
    await expect(done).toContainText(/Deleted: \d+ earlier versions?, /);
    expect(await kept()).toEqual([false, true, true, true, true]);
    await erased();
    await done.getByRole("button", { name: "Close", exact: true }).click();

    // The last copy goes when it is ticked, on this computer only.
    await skills.getByRole("button", { name: "Clean up…", exact: true }).click();
    await computer.getByRole("checkbox", { name: /^E2E Writer/ }).check();
    await tick.check({ timeout: 30_000 });
    await expect(computer.getByRole("list", { name: "Goes on E2E Writer, largest first" })).toContainText(gone, { timeout: 30_000 });
    await dialog.getByRole("button", { name: /^Delete \d+ earlier versions?, / }).click();
    await expect(done).toBeVisible({ timeout: 30_000 });
    await expect(done).toContainText(/Deleted: \d+ earlier versions?, /);
    expect(await kept()).toEqual([false, true, false, true, true]);
    await erased();
  } finally {
    for (const path of [skill, ...[BRIDGE_HOME, memberHome].flatMap(home => [used, gone].map(name => join(home, ".ftown/skill-backups", name)))]) await rm(path, { recursive: true, force: true });
  }
});
