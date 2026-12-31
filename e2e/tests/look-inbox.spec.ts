import { randomUUID } from "node:crypto";
import { expect, type Locator } from "@playwright/test";
import { login, waitForBridgeOnline } from "../helpers/app";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { withShells } from "../helpers/pq-transport";

/** The inbox and the pane beside a terminal (ui/src/components/map/answers.css). */
const faults = (place: Locator) => place.evaluate(root => {
  const seen = [...root.querySelectorAll<HTMLElement>("*")].filter(element => element.offsetParent && element.getBoundingClientRect().width > 1);
  const name = (element: HTMLElement) => (element.textContent ?? "").trim().slice(0, 30);
  return {
    low: seen.filter(element => element.matches("button, textarea") && element.getBoundingClientRect().height < 44).map(name),
    small: seen.filter(element => [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim()) && parseFloat(getComputedStyle(element).fontSize) < 14).map(name),
    sideways: root.scrollWidth > root.clientWidth,
  };
});
const none = { low: [], small: [], sideways: false }, YELLOW = "rgb(255, 225, 77)";

for (const face of ["map", "classic"] as const) test(`what waits for an answer, in the inbox and at the terminal (${face})`, async ({ page }) => {
  test.setTimeout(120_000);
  const name = `Fig ${randomUUID().slice(0, 6)}`;
  await page.setViewportSize({ width: 1280, height: 900 });
  await withShells([name], async () => {
    const id = await waitForSessionId(name), made = await bridgeApiFetch("POST", `/api/sessions/${id}/attention`, { body: { title: "Review requested", message: "Shall the total stand first?" } });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    await login(page, { face }); await waitForBridgeOnline(page);
    await page.getByRole("button", { name: /^Inbox, [1-9]/ }).click();
    const inbox = page.getByRole("region", { name: "Inbox", exact: true }), item = inbox.locator(`[data-inbox-entry="${id}"]`);
    await item.getByRole("button", { name: "Reply", exact: true }).click();
    const head = item.locator("> div").first(), ground = () => head.evaluate(element => getComputedStyle(element).backgroundColor);
    const field = item.getByLabel(`Reply to ${name}`), letters = () => field.evaluate(element => getComputedStyle(element).fontSize);
    if (face === "map") {
      expect([await ground(), await letters()]).toEqual([YELLOW, "16px"]);
      await field.fill("Yes, the total first");
      for (const width of [390, 320, 1280]) { await page.setViewportSize({ width, height: 900 }); expect(await faults(item), `${width}`).toEqual(none); }
      await expect(field).toHaveValue("Yes, the total first");
    } else expect([await ground(), await letters(), await item.evaluate(element => getComputedStyle(element).borderLeftWidth)]).toEqual(["rgba(0, 0, 0, 0)", "14px", "3px"]);
    await item.getByRole("button", { name: "Open session" }).click();
    // On a wide map it stands in the band under the terminal, on today's page beside it.
    const place = page.getByRole("region", { name: face === "map" ? "Open message" : "Waiting for you" });
    if (face === "map") await place.getByRole("button", { name: "Show", exact: true }).click();
    const pane = face === "map" ? place.locator(".attention-pane") : place;
    await expect(pane.getByText("Shall the total stand first?")).toBeVisible();
    if (face === "map") expect(await faults(pane)).toEqual(none);
    else expect(await pane.getByText("Shall the total stand first?").evaluate(element => getComputedStyle(element).fontSize)).toBe("14px");
  });
});
