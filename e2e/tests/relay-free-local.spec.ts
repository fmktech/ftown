import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { createShellSession, openSession } from "../helpers/app";
import { bridgeApiFetch, readBridgePointer, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { controlBroker, expectTerminalPath, terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

test("a connected workspace reads fresh sessions and accepts commands during a broker outage", async ({ page }) => {
  test.setTimeout(180_000);
  const broker = await controlBroker(page);
  const name = "Broker outage " + randomUUID();
  await withShells([name], async () => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Direct connection");

    await broker.disconnect();
    const fresh = "Created at the bridge " + randomUUID();
    await withShells([fresh], async () => {
      await openSession(page, fresh);
      await expectTerminalPath(page, "Direct connection");
      await terminalRoundTrip(page);
      const created = "Created in the browser " + randomUUID();
      await createShellSession(page, created, readBridgePointer().bridgeId);
      await expect(page.getByRole("dialog", { name: "New Session" })).toBeHidden();
      const id = await waitForSessionId(created);
      await bridgeApiFetch("DELETE", `/api/sessions/${id}`);
    });

    await broker.reconnect();
    await openSession(page, name);
    await expectTerminalPath(page, "Direct connection");
    await terminalRoundTrip(page);
  });
});
