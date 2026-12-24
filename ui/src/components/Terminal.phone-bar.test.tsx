// @vitest-environment jsdom
/** The session bar on a phone is one line: status, name, pull request, menu. Everything else is in the menu. */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal } from "@/components/Terminal";
import type { TerminalTransportApi, TerminalTransportMode } from "@/lib/direct-transport/contract";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

function show(phone: boolean, mode: TerminalTransportMode = "local") {
  const transport = { subscribeTerminal: () => () => {}, sendInput: vi.fn(), sendResize: vi.fn(), getMode: () => mode, onModeChange: () => () => {},
    getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getFallbackReason: () => null, dispose: vi.fn() } as unknown as TerminalTransportApi;
  render(<Terminal transport={transport} workspacePath="Encrypted relay" sessionId="s1" bridgeId="b1" isRunning shellType="claude" sessionName="Investigate flaky product search test"
    bridgeIdentity={{ number: 1, name: "linux-builder" }} pullRequestUrl="https://github.com/acme/shop/pull/818" usage={{ inputTokens: 184_000, outputTokens: 21_400 }}
    headerActions={<button>Desktop actions</button>} phoneBar={phone ? { status: <i>state</i>, menu: details => <ul>{details.map(line => <li key={line}>{line}</li>)}</ul> } : undefined} />);
  return within(screen.getByTestId("terminal-header"));
}

it("shows status, name and pull request, and hands the rest to the menu", () => {
  const bar = show(true);
  expect(bar.getByText("state")).toBeTruthy();
  expect(bar.getByText("Investigate flaky product search test")).toBeTruthy();
  expect(bar.getByRole("link", { name: /818/ })).toBeTruthy();
  expect(bar.getAllByRole("listitem").map(item => item.textContent)).toEqual(["linux-builder · Encrypted relay", "184.0K in · 21.4K out"]);
  expect(bar.queryByText("Desktop actions")).toBeNull(); expect(bar.queryByText("running")).toBeNull();
  expect(bar.queryByText("Encrypted relay")).toBeNull();
});

it("keeps a lost connection in sight, as typing is paused then", () => {
  expect(show(true, "unavailable").getByText("Not connected")).toBeTruthy();
});

it("leaves the bar on a larger screen as it was", () => {
  const bar = show(false);
  for (const text of ["Desktop actions", "running", "Encrypted relay", "184.0K in / 21.4K out", "linux-builder"]) expect(bar.getByText(text)).toBeTruthy();
});
