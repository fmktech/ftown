import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";
import { test } from "../helpers/fixtures";

/** What this browser keeps for the workspace, and the names of everything else of ftown. */
const saved = (page: Page, workspace: string) => page.evaluate(id => {
  const names = [localStorage, sessionStorage].flatMap(store => Object.keys(store));
  return { workspace: names.filter(name => name.includes(id)), envVars: localStorage.getItem("ftown:envVars"), looks: localStorage.getItem("ftown:sidebarWidth") };
}, workspace);

test("leaving a workspace also clears its saved boards and lists", async ({ page }) => {
  const project = `Board ${randomUUID()}`;
  await login(page, { face: "classic" });
  await waitForBridgeOnline(page);
  await page.getByRole("button", { name: "+ Create project", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Project name", { exact: true }).fill(project);
  await dialog.getByLabel("Home computer").selectOption({ label: "E2E Writer" });
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("region", { name: project, exact: true }).getByRole("button", { name: /^Open board for / }).click();
  const board = page.getByRole("main").getByRole("region", { name: `${project} board` });
  await board.getByLabel("Ticket title").fill("Ship it");
  await board.getByRole("button", { name: "Add ticket" }).click();
  await expect(board.getByRole("article").filter({ hasText: "Ship it" })).toBeVisible();

  const boardKey = () => page.evaluate(() => Object.keys(localStorage).find(name => name.startsWith('["ftown:board:')) ?? null);
  await expect.poll(boardKey).not.toBeNull();
  const workspace = (await boardKey())!.match(/^\["ftown:board:([\w-]{43}):/)![1];
  await page.evaluate(() => { localStorage.setItem("ftown:envVars", "[]"); localStorage.setItem("ftown:sidebarWidth", "300"); });

  await page.getByRole("button", { name: /^Account: / }).click();
  await page.getByRole("button", { name: "Return to computers", exact: true }).click();
  const manage = page.getByText("Manage this installation", { exact: true });
  await expect(manage).toBeVisible();
  await manage.click();
  await page.getByRole("button", { name: "Remove local enrollment", exact: true }).click();
  const question = page.getByRole("dialog", { name: /^Remove this installation’s key/ });
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await saved(page, workspace)).workspace.length).toBeGreaterThan(2);

  await page.getByRole("button", { name: "Remove local enrollment", exact: true }).click();
  await question.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your workspaces", exact: true })).toBeVisible();
  await expect(manage).toBeHidden();
  await expect(page.getByText("Scan an invitation from")).toBeVisible();
  expect(await saved(page, workspace)).toEqual({ workspace: [], envVars: null, looks: "300" });
});
