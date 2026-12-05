import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { openSession } from "../helpers/app";
import { virtualAuthenticator } from "../helpers/passkey";
import { withWorkspaceBridges } from "../helpers/workspace-dashboard";

// On the local e2e stack, from e2e/: npm test -- workspace-dashboard-bridges --project=chromium --no-deps
// The invitation fragment and freshly created device credential are ephemeral.
test.use({ trace: "off", screenshot: "off", video: "off" });

async function checkOwner(page: Page, owner: string) {
  await openSession(page, owner + " shell");
  const terminal = page.locator(".xterm:visible");
  await expect(terminal.locator(".xterm-rows")).toContainText(/[$%#>]/);
  const marker = randomUUID().slice(0, 8);
  await terminal.click();
  await page.keyboard.type(`printf '%s:%s\\n' '${marker}' "$(cat owner)"`);
  await page.keyboard.press("Enter");
  await expect(terminal.locator(".xterm-rows")).toContainText(marker + ":" + owner);
}

test("one workspace passkey unlock opens both bridge terminals and routes input to their owners", async ({ page }) => {
  test.setTimeout(180_000);
  const authenticator = await virtualAuthenticator(page);
  await withWorkspaceBridges(async ({ writer, member, invitation, approveBrowser, stopMember, sessionNames }) => {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.goto("/workspace/connect");
    await page.getByLabel("Private invitation link").fill(invitation);
    await button("Open invitation").click();
    await button("Prepare device").click();
    await button("Create workspace passkey").click();
    await button("Confirm with passkey").click();
    const comparison = page.getByLabel("Confirmation code");
    await expect(comparison).toHaveText(/^[A-F0-9]{10}$/);
    await approveBrowser((await comparison.innerText()).trim());
    await button(writer).click();
    await button("Unlock with passkey").click();
    await button("Computers").click();
    const writerCard = page.getByRole("region", { name: writer, exact: true });
    const memberCard = page.getByRole("region", { name: member, exact: true });
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await expect(memberCard.getByText("Not connected", { exact: true })).toBeVisible();
    await authenticator.setPresence(false);
    await page.reload();
    await button(writer).click();
    await button("Computers").click();
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await memberCard.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(memberCard.getByText("Online", { exact: true })).toBeVisible();
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await button("Close bridges").click();
    await checkOwner(page, writer);
    await checkOwner(page, member);
    const renamed = "Renamed member shell";
    await page.getByRole("button", { name: new RegExp(member + " shell") }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename" }).click();
    const rename = page.getByRole("dialog", { name: "Rename session" });
    await rename.getByLabel("Session name").fill(renamed);
    await rename.getByRole("button", { name: "Rename" }).click();
    await expect.poll(sessionNames).toEqual([[writer + " shell"], [renamed]]);
    await checkOwner(page, writer);
    await button("Computers").click();
    await stopMember();
    await expect(page.getByText("1 online · 2 total", { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(writerCard.getByText("Online", { exact: true })).toBeVisible();
    await button("Close bridges").click();
    await checkOwner(page, writer);
  });
});
