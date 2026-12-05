import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { openSession } from "../helpers/app";
import { test } from "../helpers/fixtures";
import { controlDirect, expectTerminalPath, relaySocket, terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace, ownerCommand } from "../helpers/pq-workspace";

test("workspace terminal contents stay encrypted on the relay", async ({ page }) => {
  test.setTimeout(180_000);
  await controlDirect(page, true);
  const frames: string[] = [];
  page.on("websocket", socket => {
    if (!relaySocket.test(socket.url())) return;
    socket.on("framereceived", ({ payload }) => frames.push(payload.toString()));
  });

  const name = "Encrypted shell " + randomUUID();
  await withShells([name], async () => {
    await loginWorkspace(page, { bridge: "writer" });
    await openSession(page, name);
    await expectTerminalPath(page, "Encrypted relay");
    frames.length = 0;
    const marker = await terminalRoundTrip(page);

    const appRecords = frames.flatMap(frame => frame.split("\n").filter(Boolean)).flatMap(line => {
      const packet = JSON.parse(line);
      const published = packet.push?.pub?.data;
      if (published?.t !== "data" || published.d !== 1 || typeof published.p !== "string") return [];
      return [Buffer.from(published.p, "base64url")];
    });
    expect(appRecords.length, "relay carried bridge-to-browser data during the terminal round trip").toBeGreaterThan(0);
    expect(appRecords.some(record => record.includes(marker)) || frames.some(frame => frame.includes(marker)),
      "terminal output remains private from the broker").toBe(false);
  });
});

type WorkspaceStatus = {
  head: string;
  members: { id: string; label: string; role: string; publicKey: string; account?: string }[];
};

test("two installations sharing a workspace passkey retain independent device keys and access", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const name = "Independent shell " + randomUUID();
  const firstLabel = "Desktop " + randomUUID();
  const secondLabel = "Second profile " + randomUUID();
  await controlDirect(page, true);
  const other = await browser.newContext();
  try {
    await withShells([name], async () => {
      await loginWorkspace(page, { browserLabel: firstLabel, bridge: "writer" });
      const second = await other.newPage();
      await loginWorkspace(second, { browserLabel: secondLabel, bridge: "writer" });
      const snapshot = () => ownerCommand<WorkspaceStatus>("workspace", "status");
      const { members } = await snapshot();
      const first = members.find(member => member.role === "pq-browser" && member.label === firstLabel);
      const otherDevice = members.find(member => member.role === "pq-browser" && member.label === secondLabel);
      expect(first).toBeDefined();
      expect(otherDevice).toBeDefined();
      expect(first!.account).toBeTruthy();
      expect(first!.account).toBe(otherDevice!.account);
      expect(first!.id).not.toBe(otherDevice!.id);
      expect(first!.publicKey).not.toBe(otherDevice!.publicKey);

      await page.reload();
      await page.getByRole("button", { name: "E2E Writer", exact: true }).click();
      await openSession(page, name);
      await terminalRoundTrip(page);
      await openSession(second, name);
      await terminalRoundTrip(second);

      await ownerCommand("workspace", "revoke", first!.id, "--head", (await snapshot()).head);
      await page.reload();
      await page.getByRole("button", { name: "E2E Writer", exact: true }).click();
      await expect(page.getByRole("alert").filter({ hasText: /refused this device|enrollment is no longer active/ })).toBeVisible({ timeout: 45_000 });
      await terminalRoundTrip(second);
    });
  } finally {
    await other.close();
  }
});
