// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { SessionWorkspace } from "./SessionWorkspace";
import { loadManagement } from "@/lib/management-loader";

vi.mock("@/hooks/usePullRequestReview", () => ({ usePullRequestReview: () => ({ state: { kind: "unavailable", reason: "unauthenticated" }, refresh: vi.fn() }) }));
beforeAll(async () => { await loadManagement(); }, 60_000);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("tells the PR review on which computer to sign in", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const session: Session = { id: "one", bridgeId: "bridge", name: "one", status: "running", createdAt: "", updatedAt: "", pullRequestUrl: "https://github.com/owner/repo/pull/1" };
  render(<SessionWorkspace session={session} computerName="studio" client={null} userId="user" readable sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop
    mobileTab="review" onMobileTab={vi.fn()} onRefit={vi.fn()} reviewOpen reviewActivation={1}><div /></SessionWorkspace>);
  expect(screen.getByText("GitHub authentication is unavailable on studio.")).toBeTruthy();
});
