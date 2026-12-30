import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

/** What an agent says on its card is put away on a phone, and its computer keeps that. */
test.use({ viewport: { width: 390, height: 844 } });

const agent = (page: Page, name: string, state: string) => page.getByRole("button", { name: new RegExp(`^${name}, ${state}`) });
const LIVE = { timeout: 30_000 };

/** Loads the page as a browser that has put nothing away itself. */
async function asAnotherDevice(page: Page) {
  await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.endsWith(":reviews")) localStorage.removeItem(key); });
  await page.reload();
  const unlock = page.getByRole("button", { name: "Unlock with passkey", exact: true }), list = page.getByRole("region", { name: "List of your agents" });
  await expect(unlock.or(list).first()).toBeVisible({ timeout: 45_000 });
  if (await unlock.isVisible()) await unlock.click();
  await expect(list).toBeVisible({ timeout: 45_000 });
}

test("a review and a question on a card are put away for every device, and the next one comes", async ({ page }) => {
  test.setTimeout(240_000);
  const name = `Fig ${randomUUID().slice(0, 6)}`;
  await loginWorkspace(page, { face: "classic", bridge: "writer" });
  await withShells([name], async () => {
    const id = await waitForSessionId(name);
    const say = async (card: object) => { const answer = await bridgeApiFetch("PUT", `/api/sessions/${id}/card`, { body: card }); expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300); };
    const review = (text: string) => page.getByRole("button", { name: `${name} for review: ${text}`, exact: true }), dismiss = (what: string) => page.getByRole("button", { name: `Dismiss the ${what} of ${name}`, exact: true });
    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.getByRole("button", { name: "Map view" }).click();

    await say({ state: "waiting_review", headline: "Three pages" });
    await expect(review("Three pages")).toBeVisible(LIVE);
    const size = (await dismiss("review").boundingBox())!;
    expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);

    // Away and back.
    await dismiss("review").click();
    await expect(review("Three pages")).toHaveCount(0);
    await expect(agent(page, name, "to review, dismissed")).toBeVisible();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(review("Three pages")).toBeVisible();

    // The computer keeps it, not only this browser.
    await dismiss("review").click();
    await expect.poll(async () => ((await bridgeApiFetch("GET", `/api/sessions/${id}/card`)).body as { declared?: { reviewDismissed?: boolean } }).declared?.reviewDismissed, LIVE).toBe(true);
    await asAnotherDevice(page);
    await expect(agent(page, name, "to review, dismissed")).toBeVisible(LIVE);
    await expect(dismiss("review")).toHaveCount(0);

    // The next one comes without a word in between, and so does a question on the card.
    await say({ state: "waiting_review", headline: "Another task" });
    await expect(review("Another task")).toBeVisible(LIVE);
    await say({ state: "blocked", headline: "Waits", blockedOn: { kind: "human", text: "Which colour?" } });
    await expect(page.getByRole("button", { name: `${name} asks you: Which colour?`, exact: true })).toBeVisible(LIVE);
    await dismiss("question").click();
    await expect(agent(page, name, "asks you, dismissed")).toBeVisible();
    await say({ blockedOn: { kind: "human", text: "Which size?" } });
    await expect(page.getByRole("button", { name: `${name} asks you: Which size?`, exact: true })).toBeVisible(LIVE);
  });
});
