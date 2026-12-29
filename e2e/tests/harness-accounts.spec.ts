import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { delimiter, join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { login, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, readBridgePointer } from "../helpers/bridge-api";
import { BRIDGE_HOME, E2E_DIR } from "../helpers/config";
import { isolatedEnv } from "../../scripts/test-env/real-config-env.mjs";

const execute = promisify(execFile);

async function accounts(...args: string[]): Promise<void> {
  await execute(process.execPath, [join(E2E_DIR, "..", "bridge", "dist", "ftown-cli.js"), "accounts", ...args], {
    env: isolatedEnv(BRIDGE_HOME),
    timeout: 10_000,
  });
}

interface SessionRow { id: string; name: string; account?: string; status: string }

for (const viewport of [{ name: "desktop", width: 1280, height: 900 }, { name: "mobile", width: 390, height: 844 }]) {
  test(`dashboard creates a non-default harness account session (${viewport.name})`, async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const bridgeId = readBridgePointer().bridgeId;
    const directory = await mkdtemp(join(BRIDGE_HOME, "harness-account-"));
    const accountDir = join(directory, "coding-account");
    const fakeBin = join(directory, "fake-bin");
    const receipt = join(directory, "account-receipt");
    const accountId = `coding-${Date.now().toString(36)}`;
    const name = `Account session ${viewport.name} ${accountId}`;
    let registered = false;
    try {
      await mkdir(accountDir);
      await mkdir(fakeBin);
      await writeFile(join(fakeBin, "codex"), '#!/bin/sh\nprintf "%s" "$CODEX_HOME" > "$ACCOUNT_TEST_RECEIPT"\nprintf "Account fixture ready\n"\nwhile :; do sleep 30; done\n', { mode: 0o755 });
      await accounts("add", accountId, "--harness", "codex", "--config-dir", accountDir, "--label", "Coding subscription", "--no-setup");
      registered = true;
      await login(page, { face: "classic" });
      await waitForBridgeOnline(page);
      if (viewport.name === "mobile") await page.getByRole("tab", { name: "Workspace", exact: true }).click();
      await page.getByRole("button", { name: "Computers", exact: true }).click();
      await expect(page.locator(`[data-bridge-row="${bridgeId}"]`).first()).toBeVisible({ timeout: 30_000 });
      const env = { PATH: `${fakeBin}${delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`, ACCOUNT_TEST_RECEIPT: receipt };
      await page.evaluate(vars => localStorage.setItem("ftown:envVars", JSON.stringify(vars)), env);
      await page.locator(`[data-bridge-row="${bridgeId}"]`).getByRole("button", { name: "New session", exact: true }).click();
      const modal = page.getByRole("dialog", { name: "New Session", exact: true });
      await modal.getByLabel("Project", { exact: true }).fill("E2E");
      await modal.getByLabel("Agent", { exact: true }).selectOption("codex");
      await expect(modal.locator(`input[name="ns-computer"][value="${bridgeId}"]`)).toBeChecked();
      await modal.getByText("More options").click();
      const picker = modal.getByLabel("Account", { exact: true });
      await expect(picker).toBeEnabled();
      await expect(picker.locator("option")).toHaveText(["Default account", `Coding subscription (${accountId})`]);
      await picker.selectOption(accountId);
      await modal.getByLabel(/Session Name/).fill(name);
      await testInfo.attach(`account-picker-${viewport.name}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      await modal.getByRole("button", { name: "Create Session", exact: true }).click();
      await expect(modal).toBeHidden();
      const workspace = page.getByRole("region", { name: `Session workspace: ${name}`, exact: true });
      if (viewport.name === "mobile") {
        // The session bar of a phone has one line; the account is in its menu.
        await workspace.getByRole("button", { name: "Session details and actions", exact: true }).click();
        await expect(workspace.getByText(`Account: ${accountId}`, { exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(workspace.getByRole("menu", { name: "Session actions" })).toHaveCount(0);
      } else await expect(workspace.getByLabel(`Account: ${accountId}`, { exact: true })).toBeVisible();
      await expect.poll(() => readFile(receipt, "utf8").catch(() => ""), { timeout: 20_000 }).toBe(accountDir);
      const listed = await bridgeApiFetch("GET", "/api/sessions");
      expect(listed.status).toBe(200);
      const created = (listed.body as { sessions: SessionRow[] }).sessions.find(session => session.name === name);
      expect(created).toMatchObject({ account: accountId, status: "running" });
      await testInfo.attach(`account-header-${viewport.name}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      if (viewport.name === "mobile") await page.getByRole("tab", { name: "Workspace", exact: true }).click();
      const row = page.locator('#dashboard-sidebar button[data-session-select]').filter({ has: page.getByText(name, { exact: true }) });
      const badge = row.locator(".bridge-owner");
      await expect(badge.locator(".bridge-index")).toHaveText(/^[A-Z]+$/);
      // A phone row has the room for the computer's name; the desktop sidebar shows its letter.
      await expect(badge.locator(viewport.name === "mobile" ? ".bridge-owner-name" : ".bridge-index")).toBeVisible();
      await badge.hover();
      expect(await badge.getAttribute("title")).toBeTruthy();
      await expect(row.getByLabel(`Account: ${accountId}`, { exact: true })).toBeVisible();
      await testInfo.attach(`account-sidebar-${viewport.name}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      const listed = await bridgeApiFetch("GET", "/api/sessions").catch(() => null);
      const created = (listed?.body as { sessions?: SessionRow[] } | undefined)?.sessions?.find(session => session.name === name);
      try {
        if (created) await bridgeApiFetch("DELETE", `/api/sessions/${created.id}`);
      } finally {
        if (registered) await accounts("remove", accountId);
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
}
