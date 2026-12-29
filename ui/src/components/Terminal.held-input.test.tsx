// @vitest-environment jsdom
/** Input typed while the computer is away: what the person sees and can do. The real router, a stand-in for the connection. */
import { createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { HeldInputNotice } from "@/components/HeldInputNotice";
import { Terminal as XTerm } from "@xterm/xterm";
import { Terminal, type TerminalHandle } from "@/components/Terminal";
import type { TerminalDataHandlers, TerminalTransportApi } from "@/lib/direct-transport/contract";
import { RUN_MS, WorkspaceTerminalTransport } from "@/lib/pq/workspace-terminal-transport";

const soon = vi.hoisted(() => vi.fn());
vi.mock("@/lib/management-loader", () => ({ managementSoon: soon }));
beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
afterEach(cleanup);

/** xterm draws in slices, and a busy computer needs several: `drawn` waits until the terminal written to last has no work left. */
const work = new WeakMap<XTerm, number>(), write = XTerm.prototype.write; let written: XTerm;
XTerm.prototype.write = function (data, done) {
  written = this; work.set(this, (work.get(this) ?? 0) + 1);
  write.call(this, data, () => { work.set(this, work.get(this)! - 1); done?.(); });
};
const drawn = () => act(async () => { while (work.get(written)) await new Promise(next => setTimeout(next, 0)); });

function connection() {
  let handlers: TerminalDataHandlers | undefined;
  const sent: string[] = [];
  const api = { subscribeTerminal: (_s: string, _b: string, h: TerminalDataHandlers) => { handlers = h; return () => {}; }, sendInput: (_s: string, data: string) => { sent.push(data); }, sendResize() {}, dispose() {},
    getMode: () => "local", getFallbackReason: () => null, onModeChange: () => () => {}, onBridgeReachabilityChange: () => () => {}, getDirectlyReachableBridgeIds: () => ["b1"], onDirectCommandBridgesChange: () => () => {} } as unknown as TerminalTransportApi;
  return { api, sent, screen: async (data: string) => { act(() => handlers!.onScreen("\x1bc" + data)); await drawn(); } };
}
const OFFLINE = { offlineNotice: "laptop is offline", isRunning: false };
/** Shows a session with `$ ` on its screen, then takes the connection away as the dashboard does. */
async function away() {
  const router = new WorkspaceTerminalTransport(), ref = createRef<TerminalHandle>(), first = connection();
  const element = (key: number, props: Partial<ComponentProps<typeof Terminal>> = {}) => <Terminal key={key} ref={ref} transport={router} sessionId="s1" bridgeId="b1" isRunning shellType="shell" {...props} />;
  router.add("b1", first.api);
  const { rerender, unmount } = render(element(1)); await first.screen("$ ");
  act(() => router.remove("b1")); rerender(element(1, OFFLINE));
  return { router, first, unmount, type: (data: string) => act(() => ref.current!.sendInput(data)), show: (props?: Partial<ComponentProps<typeof Terminal>>) => rerender(element(1, props)),
    /** The dashboard builds a new terminal for the new connection. */
    back: async (text: string) => { const next = connection(); act(() => router.add("b1", next.api)); rerender(element(2)); await next.screen(text); return next; } };
}
it("fetches the parts for later only when the first screen of the computer is drawn", async () => {
  soon.mockClear(); const router = new WorkspaceTerminalTransport(), first = connection(); router.add("b1", first.api);
  render(<Terminal transport={router} sessionId="s1" bridgeId="b1" isRunning shellType="shell" />);
  await act(async () => {}); expect(soon).not.toHaveBeenCalled();
  await first.screen("$ "); expect(soon).toHaveBeenCalled();
});

const button = (name: string) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;

it("shows only how much waits, and sends it by itself to the same screen in a new terminal", async () => {
  const s = await away(); s.type("ls"); s.type("\r");
  expect(screen.getByText("3 characters not sent yet")).toBeTruthy(); expect(button("Send")).toBeNull();
  const next = await s.back("$ ");
  await waitFor(() => expect(next.sent).toEqual(["ls", "\r"]));
  expect(screen.queryByTestId("held-input")).toBeNull(); expect(s.first.sent).toEqual([]);
});

it.each([["goes by itself to the same prompt", "$ ", ["ls\r"]], ["waits when the question is another one", "Delete all? ", []]])("typed while the terminal had another size, since a notice came below it: it %s", async (_, text, sent) => {
  const s = await away(); act(() => written.resize(70, 20)); s.type("ls\r");
  const next = await s.back(text); expect([written.cols, written.rows]).not.toEqual([70, 20]);
  await waitFor(() => expect(button("Send") === null).toBe(sent.length > 0)); expect(next.sent).toEqual(sent);
});

it("leaves it to the person when the screen is another one, and shows the text only when asked", async () => {
  const s = await away(); s.type("secret\r");
  const next = await s.back("Password: ");
  await waitFor(() => expect(screen.getByText("7 characters not sent")).toBeTruthy());
  expect(next.sent).toEqual([]); expect(document.body.textContent).not.toContain("secret");
  fireEvent.click(button("Show")!); expect(screen.getByTestId("held-input").textContent).toContain("secret⏎");
  fireEvent.click(button("Hide")!); expect(document.body.textContent).not.toContain("secret");
  fireEvent.click(button("Send")!); expect(next.sent).toEqual(["secret\r"]); expect(screen.queryByTestId("held-input")).toBeNull();
});

it("goes on collecting while text waits, says that it has several lines, and offers what came after a gap on its own", async () => {
  const s = await away(); s.type("make\r"); const next = await s.back("Password: ");
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now + 60 * RUN_MS); s.type("x"); clock.mockRestore(); // after a long pause: a computer may set its clock back meanwhile
  act(() => s.router.remove("b1")); s.show(OFFLINE); s.type("ls\r"); s.type("pwd\r");
  await waitFor(() => expect(screen.getByText("5 characters not sent, and 7 typed later")).toBeTruthy());
  const last = await s.back("Password: "); await waitFor(() => expect(button("Send")!.disabled).toBe(false));
  fireEvent.click(button("Show")!); fireEvent.click(button("Send")!, { detail: 1 }); fireEvent.click(button("Send")!, { detail: 2 }); // a double click
  expect([next.sent, last.sent]).toEqual([["x"], ["make\r"]]);
  expect(screen.getByText("7 characters in 2 lines not sent")).toBeTruthy();
  expect(document.body.textContent).not.toContain("pwd"); expect(button("Show")).toBeTruthy();
  fireEvent.click(button("Send")!); expect(last.sent).toEqual(["make\r", "ls\r", "pwd\r"]); expect(screen.queryByTestId("held-input")).toBeNull();
});

it("names a key that stops something, and leaves everything to the person", async () => {
  const s = await away(); s.type("\x03"); expect(screen.getByText("Ctrl-C not sent")).toBeTruthy();
  s.type("make test\r"); const next = await s.back("$ ");
  await waitFor(() => expect(button("Send")!.disabled).toBe(false));
  expect(screen.getByText("Ctrl-C and 10 characters not sent")).toBeTruthy(); expect(next.sent).toEqual([]);
  fireEvent.click(button("Send")!); expect(next.sent).toEqual(["\x03", "make test\r"]);
});

it("says that input is not confirmed yet while it is being found out, and only lets the person discard it", () => {
  const discard = vi.fn(), view = { state: "unconfirmed" as const, characters: 3 };
  render(<HeldInputNotice view={view} text={() => ""} onSend={vi.fn()} onDiscard={discard} onCopy={vi.fn()} />);
  expect(screen.getByRole("status").textContent).toBe("3 characters not confirmed yet"); expect(screen.getAllByRole("button").map(item => item.textContent)).toEqual(["Discard"]);
  fireEvent.click(button("Discard")!); expect(discard).toHaveBeenCalledOnce();
});

it("says when no more fits", async () => {
  const s = await away(); s.type("a"); s.type("x".repeat(1_000_000));
  expect(screen.getByText("1 character not sent. No more fits.")).toBeTruthy(); expect(screen.getByText("1,000,000 characters were not sent.")).toBeTruthy();
});

it("discards it", async () => {
  const s = await away(); s.type("abc"); fireEvent.click(button("Discard")!);
  expect(screen.queryByTestId("held-input")).toBeNull(); expect((await s.back("$ ")).sent).toEqual([]);
});

it("drops it when the session has ended", async () => {
  const s = await away(); s.type("abc"); s.show({ isRunning: false });
  expect(screen.queryByTestId("held-input")).toBeNull(); expect(s.router.heldText("s1")).toBe("");
});

it("keeps text when no screen was there to type it for, but says that a key alone was not sent", () => {
  const router = new WorkspaceTerminalTransport(), ref = createRef<TerminalHandle>();
  render(<Terminal ref={ref} transport={router} sessionId="s1" bridgeId="b1" {...OFFLINE} />);
  act(() => ref.current!.sendInput("\x03"));
  expect(screen.getByText("1 character was not sent.")).toBeTruthy(); expect(screen.queryByTestId("held-input")).toBeNull();
  act(() => ref.current!.sendInput("a"));
  expect(screen.getByTestId("held-input").textContent).toContain("1 character not sent"); expect(button("Send")!.disabled).toBe(true); expect(button("Discard")).toBeTruthy();
});
