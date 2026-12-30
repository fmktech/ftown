import { randomUUID } from "node:crypto";
import { openSession } from "../helpers/app";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";

test("a second workspace installation opens a terminal as soon as its enrollment is approved", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const name = "Enrollment shell " + randomUUID();
  const second = await browser.newContext();
  try {
    await withShells([name], async () => {
      await loginWorkspace(page, { face: "classic", browserLabel: "Race browser A", bridge: "writer" });
      const late = await second.newPage();
      await loginWorkspace(late, { face: "classic", browserLabel: "Race browser B", bridge: "writer" });
      await openSession(late, name);
      await terminalRoundTrip(late);
    });
  } finally {
    await second.close();
  }
});
