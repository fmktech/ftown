import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { login, openSession, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { behindRouters } from "../helpers/router";

/** The titles on the board as the computer itself has them. */
async function savedTickets(project: string) {
  const { projects } = (await bridgeApiFetch("POST", "/api/project-board/list_projects", { body: {} })).body as { projects: { id: string; name: string }[] };
  const projectId = projects.find(row => row.name === project)?.id;
  const { tickets } = (await bridgeApiFetch("POST", "/api/project-board/get_project_board", { body: { projectId } })).body as { tickets: { title: string }[] };
  return tickets.map(row => row.title);
}

for (const [lost, what] of [["answer", "new ticket"], ["request", "comment"]] as const) {
  test(`a ${what} whose ${lost} is lost on the direct connection is looked up and never doubled`, async ({ page }) => {
    // The browser takes about half a minute to notice that a direct connection is dead.
    test.setTimeout(150_000);
    const id = randomUUID(), name = `Lost ${id}`, project = `Board ${id}`, ticket = `Ship ${id}`;
    const created = await bridgeApiFetch("POST", "/api/sessions", { body: { projectName: "E2E", shellType: "shell", name } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const sessionId = (created.body as { session: { id: string } }).session.id;
    const routers = await behindRouters(page);
    try {
      await login(page, { face: "classic" });
      await waitForBridgeOnline(page);
      await page.getByRole("button", { name: "+ Create project", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Project name", { exact: true }).fill(project);
      await dialog.getByLabel("Home computer").selectOption({ label: "E2E Writer" });
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      await openSession(page, name);
      const way = page.getByRole("group", { name: "Connection overview" }).getByRole("status");
      await expect(way).toHaveText("Direct connection", { timeout: 30_000 });
      await page.getByRole("region", { name: project, exact: true }).getByRole("button", { name: /^Open board for / }).click();
      const board = page.getByRole("main").getByRole("region", { name: `${project} board` });
      const title = board.getByLabel("Ticket title");
      await expect(title).toBeEnabled();
      // On a board the label is about the computer of the board.
      await expect(way).toHaveText("E2E Writer · Direct connection");
      expect(routers.length).toBeGreaterThan(0);

      const add = async () => { await title.fill(ticket); await board.getByRole("button", { name: "Add ticket" }).click(); };
      const cards = board.getByRole("article").filter({ hasText: ticket });
      if (what === "new ticket") {
        for (const router of routers) router.answersLost = true;
        await add();
        await expect(board.getByText("Saving on E2E Writer…")).toBeVisible();
        // Only now the computer certainly has the ticket and the page certainly has no answer.
        await expect.poll(() => savedTickets(project)).toEqual([ticket]);
        for (const router of routers) router.silent = true;
        await expect(board.getByText(/^Saved\./)).toBeVisible({ timeout: 60_000 });
        await expect(title).toHaveValue("");
        await page.getByRole("button", { name: "Back to workspace" }).click();
        await page.getByRole("region", { name: project, exact: true }).getByRole("button", { name: /^Open board for / }).click();
        await expect(cards).toHaveCount(1);
      } else {
        await add();
        await cards.getByRole("button", { name: ticket }).click();
        const open = page.getByRole("dialog"), text = open.getByLabel("New comment"), comments = open.getByRole("listitem").filter({ hasText: "Smoke test passed" });
        await text.fill("Smoke test passed");
        for (const router of routers) router.silent = true;
        await open.getByRole("button", { name: "Add comment" }).click();
        // The field is at the bottom of a window that scrolls, the notice at its top.
        await expect(open.getByText("Saving on E2E Writer…")).toBeInViewport({ ratio: 1 });
        await expect(open.getByText("Not saved so far. Your text is still here.")).toBeInViewport({ ratio: 1, timeout: 60_000 });
        await expect(comments).toHaveCount(0);
        await expect(text).toHaveValue("Smoke test passed");
        await open.getByRole("button", { name: "Try again" }).click();
        await expect(comments).toHaveCount(1);
        await expect(text).toHaveValue("");
      }
    } finally {
      await bridgeApiFetch("DELETE", `/api/sessions/${sessionId}`);
      for (const router of routers) router.close();
    }
  });
}
