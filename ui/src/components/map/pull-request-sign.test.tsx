// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PullRequestStatus } from "../../../../bridge/src/pull-request-status-protocol";
import type { Session } from "@/types";
import { PullRequestStatusProvider } from "../PullRequestStatusProvider";
import { PullRequestSign } from "./pieces";
import type { MapActions } from "./types";

const url = "https://github.com/owner/repo/pull/42";
afterEach(cleanup);
it.each([
  [{ state: "failed" }, "Pull request 42, a check failed", "m2-pr-failed"],
  [{ state: "unknown", checks: "cancelled" }, "Pull request 42, a check was cancelled", "m2-pr-cancelled"],
  [{ state: "unknown" }, "Pull request 42", "m2-pr-unknown"],
] as [Partial<PullRequestStatus>, string, string][])("the sign of a pull request says %s", async (status, name, look) => {
  const send = vi.fn(async () => ({ requestId: "x", success: true, data: { bridgeId: "b", nextRefreshAt: new Date(Date.now() + 60_000).toISOString(), statuses: [{ url, checkedAt: new Date().toISOString(), stale: false, ...status }] } }));
  const session = { id: "s", bridgeId: "b", pullRequestUrl: url } as Session;
  render(<PullRequestStatusProvider send={send} connected readyBridgeIds={["b"]} sessions={[session]}><PullRequestSign session={session} actions={{} as MapActions} /></PullRequestStatusProvider>);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.getByRole("button", { name }).classList.contains(look)).toBe(true);
});
