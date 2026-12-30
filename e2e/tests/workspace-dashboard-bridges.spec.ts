import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { backToAgents, mapOf, openComputers, openSession } from "../helpers/app";
import { controlDirect } from "../helpers/pq-transport";
import { virtualAuthenticator } from "../helpers/passkey";
import { chooseFace } from "../helpers/pq-workspace";
import { withWorkspaceBridges } from "../helpers/workspace-dashboard";

// On the local e2e stack, from e2e/: npm test -- workspace-dashboard-bridges --project=chromium --no-deps
// The invitation fragment and freshly created device credential are ephemeral.
test.use({ trace: "off", screenshot: "off", video: "off" });

/** On the map the terminal covers it. */
async function toMap(page: Page) {
  if (await page.getByTestId("terminal-header").isVisible()) await backToAgents(page, "map");
  await expect(mapOf(page)).toBeVisible();
}
async function checkOwner(page: Page, face: "classic" | "map", owner: string, session = owner + " shell") {
  if (face === "map") await toMap(page);
  await openSession(page, session);
  const terminal = page.locator(".xterm:visible");
  await expect(terminal.locator(".xterm-rows")).toContainText(/[$%#>]/);
  const marker = randomUUID().slice(0, 8);
  await terminal.click();
  await page.keyboard.type(`printf '%s:%s\\n' '${marker}' "$(cat owner)"`);
  await page.keyboard.press("Enter");
  await expect(terminal.locator(".xterm-rows")).toContainText(marker + ":" + owner);
}

for (const face of ["classic", "map"] as const) test(`one workspace passkey unlock opens both bridge terminals and routes input to their owners (${face})`, async ({ page }) => {
  test.setTimeout(300_000);
  // A relay socket can survive the bridge process that was answering on it.
  await controlDirect(page, true);
  const authenticator = await virtualAuthenticator(page);
  await withWorkspaceBridges(async ({ writer, member, invitation, workspaceId, approveBrowser, stopMember, startMember, sessionNames }) => {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const computers = async () => { if (face === "map") await toMap(page); await openComputers(page, face); };
    await page.goto("/");
    // A new device has chosen nothing, and gets the map.
    if (face === "classic") await chooseFace(page, workspaceId, face);
    await page.getByLabel("Private invitation link").fill(invitation);
    await button("Open invitation").click();
    await button("Prepare device").click();
    await button("Create workspace passkey").click();
    await button("Confirm with passkey").click();
    const comparison = page.getByLabel("Confirmation code");
    await expect(comparison).toHaveText(/^[A-F0-9]{10}$/);
    await approveBrowser((await comparison.innerText()).trim());
    await button("Unlock with passkey").click();
    await computers();
    const writerCard = page.getByRole("region", { name: writer, exact: true });
    const memberCard = page.getByRole("region", { name: member, exact: true });
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await authenticator.setPresence(false);
    await expect(memberCard.getByText("Online", { exact: true })).toBeVisible();
    await page.reload();
    await computers();
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await expect(memberCard.getByText("Online", { exact: true })).toBeVisible();
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await button("Close computers").click();
    await checkOwner(page, face, writer);
    await checkOwner(page, face, member);
    const renamed = "Renamed member shell";
    if (face === "map") {
      await toMap(page);
      await page.getByRole("button", { name: `More about ${member} shell`, exact: true }).click();
    } else await page.getByRole("button", { name: new RegExp(member + " shell") }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename" }).click();
    const rename = page.getByRole("dialog", { name: "Rename session" });
    await rename.getByLabel("Session name").fill(renamed);
    await rename.getByRole("button", { name: "Rename" }).click();
    await expect.poll(sessionNames).toEqual([[writer + " shell"], [renamed]]);
    await checkOwner(page, face, writer);
    await computers();
    await stopMember();
    await expect(page.getByText("1 online · 2 total", { exact: true })).toBeVisible({ timeout: 90_000 });
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await button("Close computers").click();
    await checkOwner(page, face, writer);
    await startMember();
    await computers();
    await expect(memberCard.getByText("Online", { exact: true })).toBeVisible({ timeout: 90_000 });
    await button("Close computers").click();
    await checkOwner(page, face, member, renamed);
  });
});
