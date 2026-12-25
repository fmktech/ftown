import { expect, test, type Page, type Route } from "@playwright/test";

/** A phone that lost its connection, or its old files, must show a sentence and a button, never an empty dark page. */
test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

const start = "/workspace/connect";
const problem = (page: Page, name: string) => page.getByRole("alertdialog", { name, exact: true });
const ready = (page: Page) => page.getByLabel("Private invitation link");
const scripts = "**/_next/static/**/*.js*";

function countLoads(page: Page): () => number {
  let loads = 0;
  page.on("request", request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads++; });
  return () => loads;
}

test("loads the page again once by itself when its scripts are gone", async ({ page }) => {
  const loads = countLoads(page);
  // The scripts of the first page answer 404, as after a new version. The reload gets a good page.
  await page.route(scripts, route => loads() < 2 ? route.fulfill({ status: 404, body: "" }) : route.continue());
  await page.goto(start, { waitUntil: "commit" });
  await expect(ready(page)).toBeVisible();
  expect(loads()).toBe(2);
});

test("stops after one reload and lets the user try again", async ({ page }) => {
  const loads = countLoads(page);
  await page.route(scripts, route => route.fulfill({ status: 404, body: "" }));
  await page.goto(start, { waitUntil: "commit" });
  await expect(problem(page, "ftown could not be opened")).toBeVisible();
  expect(loads()).toBe(2);
  await page.unroute(scripts);
  await page.getByRole("button", { name: "Reload", exact: true }).tap();
  await expect(ready(page)).toBeVisible();
  expect(loads()).toBe(3);
});

test("says that it still loads, hears its buttons, and goes on when the rest arrives", async ({ page }) => {
  await page.goto(start);
  await expect(ready(page)).toBeVisible();
  // Everything but the last file is there. React then waits for it and takes every tap on the page.
  const held: Route[] = [];
  await page.route("**/workspace/connect/page-*.js*", route => { held.push(route); });
  await page.clock.install();
  await page.goto(start, { waitUntil: "commit" });
  await expect(page.getByText("Opening workspace…")).toBeVisible();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.clock.runFor(11_000);
  const slow = problem(page, "ftown is still loading");
  await expect(slow).toBeVisible();
  await page.getByRole("button", { name: "Copy details" }).tap();
  await expect(slow).toContainText('"kind": "slow"');
  await Promise.all(held.map(route => route.continue()));
  await expect(ready(page)).toBeVisible();
  await expect(slow).toHaveCount(0);
});

test("does not wait for ever for a storage that never answers", async ({ page }) => {
  const loads = countLoads(page);
  await page.addInitScript(() => {
    IDBFactory.prototype.open = () => { document.documentElement.dataset.asked = "1"; return {} as IDBOpenDBRequest; };
  });
  // The seconds count from the request on.
  const asked = () => expect(page.locator("html[data-asked]")).toHaveCount(1);
  await page.clock.install();
  await page.goto(start);
  await expect(page.getByText("Opening…", { exact: true })).toBeVisible();
  await asked();
  const reloaded = page.waitForEvent("load");
  await page.clock.runFor(9_000);
  await reloaded;
  expect(loads()).toBe(2);
  await asked();
  await page.clock.runFor(9_000);
  await expect(problem(page, "ftown could not be opened")).toContainText("storage of this browser");
  expect(loads()).toBe(2);
});

test("a crash shows a sentence and a button", async ({ page }) => {
  // The first list that the start screen draws is not a list.
  await page.addInitScript(() => {
    const flatMap = Array.prototype.flatMap;
    Array.prototype.flatMap = function (this: unknown[], ...args: Parameters<typeof flatMap>) {
      const result = flatMap.apply(this, args);
      return this.length ? result : { length: 1 } as unknown as typeof result;
    } as typeof flatMap;
  });
  await page.goto(start);
  await expect(problem(page, "ftown has stopped")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
});
