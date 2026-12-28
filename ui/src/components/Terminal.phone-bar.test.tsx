// @vitest-environment jsdom
/** The session bar on a phone is one line: status, name, pull request, menu. Everything else is in the menu. */
import { act, cleanup, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Terminal } from "@/components/Terminal";
import type { SessionUsage } from "@/types";
import type { TerminalDataHandlers, TerminalTransportApi, TerminalTransportMode } from "@/lib/direct-transport/contract";

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

function show(phone: boolean, mode: TerminalTransportMode = "local", props: Partial<ComponentProps<typeof Terminal>> = {}) {
  const transport = { subscribeTerminal: () => () => {}, sendInput: vi.fn(), sendResize: vi.fn(), getMode: () => mode, onModeChange: () => () => {},
    getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getFallbackReason: () => null, dispose: vi.fn() } as unknown as TerminalTransportApi;
  render(<Terminal transport={transport} workspacePath="Encrypted relay" sessionId="s1" bridgeId="b1" isRunning shellType="claude" sessionName="Investigate flaky product search test"
    bridgeIdentity={{ number: 1, name: "linux-builder" }} pullRequestUrl="https://github.com/acme/shop/pull/818" usage={{ inputTokens: 184_000, outputTokens: 21_400 }}
    headerActions={<button>Desktop actions</button>} phoneBar={phone ? { status: <i>state</i>, menu: details => <ul>{details.map(line => <li key={line}>{line}</li>)}</ul> } : undefined} {...props} />);
  return within(screen.getByTestId("terminal-header"));
}

it("shows status, name and pull request, and hands the rest to the menu", () => {
  const bar = show(true);
  expect(bar.getByText("state")).toBeTruthy();
  const name = "Investigate flaky product search test";
  expect(bar.getAllByText(name)).toHaveLength(2);
  expect(bar.getByRole("link", { name: /818/ })).toBeTruthy();
  expect(bar.getAllByRole("listitem").map(item => item.textContent)).toEqual([name, "linux-builder · Encrypted relay", "184.0K in · 21.4K out"]);
  expect(bar.queryByText("Desktop actions")).toBeNull(); expect(bar.queryByText("running")).toBeNull();
  expect(bar.queryByText("Encrypted relay")).toBeNull();
});

it("keeps a lost connection in sight, as typing is paused then", () => {
  expect(show(true, "unavailable").getByText("Not connected")).toBeTruthy();
});

it("shows that the connection is being checked, not only in the menu", () => {
  const bar = show(true, "local", { workspacePath: "Checking connection" });
  expect(bar.getAllByText(/Checking connection/).filter(shown => !shown.closest("li"))).toHaveLength(1); cleanup();
  expect(show(true, "unavailable", { workspacePath: "Checking connection" }).getByText("Not connected")).toBeTruthy(); cleanup();
  expect(show(true, "unavailable", { workspacePath: "Checking connection", offlineNotice: "linux-builder is offline" }).queryAllByText(/Checking connection/).filter(shown => !shown.closest("li"))).toHaveLength(0);
});

it("leaves an offline computer to its own notice", () => {
  const bar = show(true, "unavailable", { offlineNotice: "linux-builder is offline" });
  expect(screen.getByText("linux-builder is offline")).toBeTruthy();
  expect(bar.queryByText("Not connected")).toBeNull();
});

it("shows the saved token usage in the menu when there is no live one", () => {
  const bar = show(true, "local", { usage: undefined, persistedUsage: { inputTokens: 1_200_000, outputTokens: 456_800, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1_656_800, models: ["claude-sonnet-4-5"] } as SessionUsage });
  expect(bar.getByText(/^1\.2M in · 456\.8K out/)).toBeTruthy();
});

it("leaves the bar on a larger screen as it was", () => {
  const bar = show(false);
  for (const text of ["Desktop actions", "running", "Encrypted relay", "184.0K in / 21.4K out", "linux-builder"]) expect(bar.getByText(text)).toBeTruthy();
});

/** A terminal that stays open while its computer goes away and comes back. */
function open(phone: boolean, mode: TerminalTransportMode, workspacePath: string) {
  let now = mode, change: (id: string, mode: TerminalTransportMode) => void = () => {}, tell: TerminalDataHandlers["onInputEvent"];
  const transport = { subscribeTerminal: (_s: string, _b: string, handlers: TerminalDataHandlers) => { tell = handlers.onInputEvent; return () => {}; }, sendInput: vi.fn(), sendResize: vi.fn(), getMode: () => now,
    onModeChange: (told: typeof change) => { change = told; return () => {}; }, getDirectlyReachableBridgeIds: () => [], onDirectCommandBridgesChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getFallbackReason: () => null, dispose: vi.fn() } as unknown as TerminalTransportApi;
  const element = (props: Partial<ComponentProps<typeof Terminal>>) => <Terminal transport={transport} workspacePath={workspacePath} sessionId="s1" bridgeId="b1" isRunning shellType="claude" sessionName="Search test"
    bridgeIdentity={{ number: 1, name: "linux-builder" }} phoneBar={phone ? { status: <i>state</i>, menu: details => <ul>{details.map(line => <li key={line}>{line}</li>)}</ul> } : undefined} {...props} />;
  const { rerender } = render(element({}));
  const bar = within(screen.getByTestId("terminal-header"));
  return { bar, stall: () => act(() => tell?.("stalled")), mode: (next: TerminalTransportMode) => act(() => { now = next; change("s1", next); }),
    away: () => rerender(element({ offlineNotice: "linux-builder is offline" })), back: (next: TerminalTransportMode) => { now = next; rerender(element({})); },
    /** What the bar says beside the name, without the menu. */
    said: () => bar.queryAllByText(/Offline|Not connected|Checking connection|No answer|Not responding/).filter(shown => !shown.closest("li")).map(shown => shown.textContent) };
}

it.each([["Not connected", "unavailable", "Encrypted relay", false], ["Checking connection", "local", "Checking connection", false], ["the stalled state", "local", "Encrypted relay", true]] as const)(
  "says 'Offline' in place of %s when the computer of an open terminal goes away", (_name, mode, path, stalled) => {
    const { bar, said, away, back, stall } = open(true, mode, path);
    if (stalled) stall();
    expect(said()).toHaveLength(1); expect(said()).not.toEqual(["Offline"]);
    away();
    expect(said()).toEqual(["Offline"]);
    expect(bar.getByText("Offline").getAttribute("aria-hidden")).toBe("true"); // the notice is read out already
    expect(bar.getAllByRole("listitem").map(item => item.textContent)).toEqual(["Search test", "linux-builder · Offline"]);
    back("local");
    expect(bar.queryByText("Offline")).toBeNull(); expect(bar.queryByText("Not connected")).toBeNull();
  });

it("says 'Not connected' again when the computer is back and the terminal is not", () => {
  const { said, away, back } = open(true, "local", "Encrypted relay");
  expect(said()).toEqual([]); away(); expect(said()).toEqual(["Offline"]);
  back("unavailable"); expect(said()).toEqual(["Not connected"]);
});

it("names no connection that is gone on a larger screen either", () => {
  const { bar, away, back } = open(false, "local", "Encrypted relay");
  expect(bar.getByText("Encrypted relay")).toBeTruthy();
  away(); expect(bar.queryByText("Encrypted relay")).toBeNull(); expect(bar.queryByText("Offline")).toBeNull();
  back("local"); expect(bar.getByText("Encrypted relay")).toBeTruthy();
});

it.each([true, false])("gives its place to another bar, which hears what only the terminal knows (phone: %s)", phone => {
  const bar = vi.fn((now: { connection: string | null; problem: string | null; tokens: string | null }) => <div data-testid="terminal-header"><b>{now.connection}</b><i>{now.problem}</i><u>{now.tokens}</u></div>);
  const shown = show(phone, "local", { bar });
  expect(screen.getAllByTestId("terminal-header")).toHaveLength(1);
  for (const text of ["Encrypted relay", "184.0K in · 21.4K out"]) expect(shown.getByText(text)).toBeTruthy();
  expect(bar).toHaveBeenLastCalledWith({ connection: "Encrypted relay", problem: null, tokens: "184.0K in · 21.4K out" });
  expect(screen.queryByText("Desktop actions")).toBeNull(); expect(screen.queryByText("state")).toBeNull(); cleanup();
  show(phone, "unavailable", { bar }); expect(bar.mock.lastCall![0].problem).toBe("Not connected"); cleanup();
  show(phone, "unavailable", { bar, offlineNotice: "linux-builder is offline" }); expect(bar.mock.lastCall![0]).toMatchObject({ connection: "Offline", problem: null }); cleanup();
  bar.mockClear(); render(<Terminal transport={null} sessionId={null} bridgeId={null} isRunning={false} bar={bar} />); expect(bar).not.toHaveBeenCalled();
});
