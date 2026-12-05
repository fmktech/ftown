import { test as base } from "@playwright/test";
import { revokeTestBrowserDevices } from "./pq-workspace";

/** Revoke the test's enrolled installations through the workspace writer after use. */
export const test = base.extend<{ enrolledBrowserCleanup: void }>({
  enrolledBrowserCleanup: [async ({}, use, info) => {
    try {
      await use();
    } finally {
      await revokeTestBrowserDevices(info.testId);
    }
  }, { auto: true }],
});
