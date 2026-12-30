import { login, waitForBridgeOnline } from "../helpers/app";
import { test as setup } from "../helpers/fixtures";

setup("workspace browser enrolls with a passkey and connects to both bridges", async ({ page }) => {
  setup.setTimeout(180_000);
  await login(page, { face: "classic", browserLabel: "E2E setup browser" });
  await waitForBridgeOnline(page);
});
