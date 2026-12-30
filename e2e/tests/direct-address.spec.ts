import { randomUUID } from "node:crypto";
import { test } from "../helpers/fixtures";
import { loginWorkspace } from "../helpers/pq-workspace";
import { openSession } from "../helpers/app";
import { controlDirect, expectTerminalPath, terminalRoundTrip, withShells } from "../helpers/pq-transport";

test("the same workspace terminal upgrades from encrypted relay to authenticated WebRTC and back", async ({ page }) => {
  test.setTimeout(180_000);
  const network = await controlDirect(page, true);
  const name = "Direct upgrade " + randomUUID();
  await withShells([name], async () => {
    await loginWorkspace(page, { face: "classic", bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);

    await network.reconnect();
    await expectTerminalPath(page, "Direct connection");
    await terminalRoundTrip(page);

    await network.disconnect();
    await expectTerminalPath(page, "Encrypted relay");
    await terminalRoundTrip(page);
  });
});
