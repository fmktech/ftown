import { expect } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { bridgeApiFetch, readBridgePointer, waitForSessionId } from "../helpers/bridge-api";
import { login, waitForBridgeOnline, createShellSession, openSession, runMarkerInTerminal } from "../helpers/app";

/**
 * A bridge on this machine stays usable when the browser cannot reach the relay.
 *
 * The first visit learns the bridge's localhost port from the relay and remembers it. The relay is then made unreachable for this
 * page only (its WebSocket is refused; the bridge and every other test keep their relay), and the page is reloaded. Nothing the
 * dashboard shows after that reload can have come through the relay.
 */
test("a local bridge is listed, read and driven while the relay is unreachable", async ({ page }) => {
  test.setTimeout(180_000);
  await login(page);
  await waitForBridgeOnline(page);
  const { bridgeId } = readBridgePointer();
  await expect.poll(() => page.evaluate(id => JSON.parse(localStorage.getItem("ftown.bridgeLocalPorts.v1") ?? "{}")[id], bridgeId),
    { timeout: 30_000 }).toEqual(expect.any(Number));

  // Seed a session after closing the dashboard. Only a fresh inventory from this bridge can list it.
  const dashboard = page.url();
  await page.goto("about:blank");
  const name = `relay-free-${Date.now()}`;
  const created = await bridgeApiFetch("POST", "/api/sessions", {
    body: { projectName: "E2E", shellType: "shell", name },
  });
  expect(created.status).toBe(201);

  let refused = 0;
  await page.routeWebSocket(/\/connection\/websocket/, socket => { refused++; void socket.close({ code: 1006, reason: "relay unreachable" }).catch(() => {}); });
  await page.goto(dashboard);

  // The relay really is out of reach for this page, and stays so.
  await expect(page.locator('[aria-label^="Cloud "]').first()).not.toHaveAttribute("aria-label", /^Cloud connected/, { timeout: 30_000 });
  await expect.poll(() => refused).toBeGreaterThan(0);

  // Listed: the bridge and the session created while the dashboard was closed.
  await openSession(page, name);
  await expect(page.getByRole("button", { name: "Create a new session", exact: true })).toBeEnabled({ timeout: 30_000 });

  // Read and driven: the terminal echoes over the localhost connection.
  await runMarkerInTerminal(page, `relayfree${Date.now()}`);
  await expect(page.locator('[aria-label="Selected terminal: Local"]')).toBeVisible();

  // A command that changes something works too.
  const second = `${name}-second`;
  await createShellSession(page, second, bridgeId);
  await expect(page.getByRole("button", { name: new RegExp(second) })).toBeVisible();
  await waitForSessionId(second);
  await expect(page.locator('[aria-label^="Cloud "]').first()).not.toHaveAttribute("aria-label", /^Cloud connected/);
});
