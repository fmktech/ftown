import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { bridgeApiFetch } from "../helpers/bridge-api";
import { E2E_DIR } from "../helpers/config";
import { test } from "../helpers/fixtures";
import { controlBroker } from "../helpers/pq-transport";
import { rendezvousAddress } from "../../bridge/src/workspace/rendezvous-wire";
import { loginWorkspace, ownerCommand } from "../helpers/pq-workspace";

const memberHome = process.env.E2E_SECOND_BRIDGE_HOME ?? join(E2E_DIR, ".bridge-home-2");

test("a project board is read over the member's own connection while the writer and broker are out of the browser path", async ({ page }) => {
  test.setTimeout(180_000);
  const projectId = randomUUID();
  const project = "Member board " + projectId;
  const ticket = "Fresh member ticket " + randomUUID();
  const mutate = (action: string, fields: Record<string, unknown> = {}) =>
    bridgeApiFetch("POST", "/api/project-board/mutate_project_board", {
      bridgeHome: memberHome,
      body: { action, projectId, ...fields },
    });

  expect((await mutate("create_project", { name: project })).status).toBe(200);
  try {
    const broker = await controlBroker(page);
    const roster = await ownerCommand<{ workspaceId: string; writerId: string; members: { id: string; label: string }[] }>("workspace", "status");
    const memberId = roster.members.find(record => record.label === "E2E Member")!.id;
    const memberPeer = rendezvousAddress(roster.workspaceId, memberId);
    const writerPeer = rendezvousAddress(roster.workspaceId, roster.writerId);
    // Enrollment uses the writer. Once this browser dials the member, cut its route to the writer.
    let dialingMember = false;
    let writerBlocked = false;
    await page.route("**/api/workspace/rendezvous", route => {
      const message = route.request().postDataJSON();
      if (message.type === "relay") {
        if (message.peers.includes(memberPeer)) dialingMember = true;
        if (dialingMember && message.peers.includes(writerPeer)) {
          writerBlocked = true;
          return route.abort("internetdisconnected");
        }
      }
      return route.fallback();
    });
    await loginWorkspace(page, { bridge: "member" });
    await page.getByRole("button", { name: "Computers", exact: true }).click();
    const computers = page.getByRole("dialog", { name: "Bridges" });
    const member = computers.getByRole("region", { name: "E2E Member", exact: true });
    const writer = computers.getByRole("region", { name: "E2E Writer", exact: true });
    await expect(member.getByText("Direct connection", { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect.poll(() => writerBlocked).toBe(true);
    await expect(writer.getByText("Not connected", { exact: true })).toBeVisible();

    await broker.disconnect();
    expect((await mutate("create_ticket", { title: ticket, ticketId: randomUUID() })).status).toBe(200);
    await computers.getByRole("button", { name: "Close bridges" }).click();
    const openBoard = page.getByRole("region", { name: project, exact: true }).getByRole("button", { name: /^Open board for / });
    await openBoard.click();
    const board = page.getByRole("main").getByRole("region", { name: project + " board" });
    await expect(board.getByRole("button", { name: ticket, exact: true })).toBeVisible();
  } finally {
    await mutate("delete_project");
  }
});
