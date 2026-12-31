import { test as base } from "@playwright/test";
import { removesItsBrowser, revokeTestBrowserDevices } from "./pq-workspace";

/** Revoke the test's enrolled installations through the workspace writer after use. */
export const test = base.extend<{ enrolledBrowserCleanup: void }>({
  enrolledBrowserCleanup: [async ({}, use, info) => {
    removesItsBrowser(info.testId);
    try {
      await use();
    } finally {
      await revokeTestBrowserDevices(info.testId);
    }
  }, { auto: true }],
});
