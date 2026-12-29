// @vitest-environment jsdom
/** The PR review and what makes a page of Markdown come after the first terminal: what the person sees until they are here. */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, Session } from "@/types";
import type { MessageClient } from "@/lib/message-client";
import { SessionOverview } from "./SessionOverview";
import { SessionWorkspace } from "./SessionWorkspace";

const net = vi.hoisted(() => ({ here: undefined as unknown, asked: [] as { come: () => void; fail: () => void }[], parts: {} as Record<string, unknown> }));
vi.mock("@/lib/management-loader", () => ({
  managementHere: () => net.here,
  loadManagement: () => new Promise((come, no) => { net.asked.push({ come: () => { net.here = net.parts; come(net.parts); }, fail: () => no(new Error("offline")) }); }),
}));
beforeEach(() => {
  net.here = undefined; net.asked = [];
  net.parts = { PullRequestReview: ({ visible }: { visible: boolean }) => <section hidden={!visible}>The changes</section>, markdownPreviewDocument: (text: string, name: string) => `${name}: ${text}` };
  vi.stubGlobal("ResizeObserver", class {
    constructor(private tell: (entries: unknown[]) => void) {}
    observe(target: Element) { this.tell([{ target, contentRect: DOMRect.fromRect({ width: 900 }) }]); }
    unobserve() {} disconnect() {}
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const one: Session = { id: "one", bridgeId: "bridge", name: "one", status: "running", createdAt: "", updatedAt: "", pullRequestUrl: "https://github.com/owner/repo/pull/1" };
const closeReview = vi.fn();
const page = (reviewOpen: boolean) => <SessionWorkspace session={one} client={null} userId="user" readable sendCommand={vi.fn()} securityGeneration={0} open={false} onClose={vi.fn()} isDesktop
  mobileTab="review" onMobileTab={vi.fn()} onRefit={vi.fn()} reviewOpen={reviewOpen} reviewActivation={1} onCloseReview={closeReview}><input aria-label="Typed text" /></SessionWorkspace>;

it("asks for nothing while no review is open", () => {
  render(page(false)); expect(net.asked).toHaveLength(0);
});

it("says in the place of the review that it loads, then is the review; the terminal beside it stays the same", async () => {
  render(page(true));
  const terminal = screen.getByLabelText("Typed text"), panel = within(screen.getByRole("tabpanel", { name: "PR review" }));
  expect(panel.getByRole("status").textContent).toBe("Loading…"); expect(net.asked).toHaveLength(1);
  await act(async () => net.asked[0].come());
  expect(screen.getByText("The changes")).toBeTruthy(); expect(screen.queryByText("Loading…")).toBeNull(); expect(screen.getByLabelText("Typed text")).toBe(terminal);
});

it("says when the review could not be loaded: it can be tried again or closed", async () => {
  render(page(true)); await act(async () => net.asked[0].fail());
  const panel = within(screen.getByRole("tabpanel", { name: "PR review" }));
  expect(panel.getByRole("status").textContent).toBe("This could not be loaded. Check the connection.");
  fireEvent.click(panel.getByRole("button", { name: "Close" })); expect(closeReview).toHaveBeenCalledOnce();
  fireEvent.click(panel.getByRole("button", { name: "Try again" })); await act(async () => net.asked[1].come());
  expect(screen.getByText("The changes")).toBeTruthy();
});

it("keeps the keyboard on Try again while it loads, asks once, then gives it to the frame of the agent", async () => {
  render(<div tabIndex={-1} data-testid="frame">{page(true)}</div>); await act(async () => net.asked[0].fail());
  const again = screen.getByRole("button", { name: "Try again" }); again.focus(); fireEvent.click(again); fireEvent.click(again);
  expect(net.asked).toHaveLength(2); expect(again.getAttribute("aria-disabled")).toBe("true"); expect(document.activeElement).toBe(again);
  await act(async () => net.asked[1].come());
  expect(screen.getByText("The changes")).toBeTruthy(); expect(document.activeElement).toBe(screen.getByTestId("frame"));
});

it("leaves the keyboard in the terminal when the review comes", async () => {
  render(<div tabIndex={-1}>{page(true)}</div>); const terminal = screen.getByLabelText("Typed text"); terminal.focus();
  await act(async () => net.asked[0].come());
  expect(screen.getByText("The changes")).toBeTruthy(); expect(document.activeElement).toBe(terminal);
});

it("is the review at once when it came in the meantime", () => {
  const { rerender } = render(page(false)); net.here = net.parts; rerender(page(true));
  expect(screen.getByText("The changes")).toBeTruthy(); expect(screen.queryByText("Loading…")).toBeNull(); expect(net.asked).toHaveLength(0);
});

it("shows a brief as soon as the Markdown part is here", async () => {
  const manager: Session = { ...one, name: "Manager", brief: { text: "# Goal", notes: [], updatedAt: "2026-01-01T00:00:00.000Z" } };
  render(<SessionOverview session={manager} sessions={[manager, { ...one, id: "two", name: "Child", parentSessionId: "one" }]} now={Date.parse("2026-01-01T00:02:00.000Z")} />);
  expect(net.asked).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: /brief/ }));
  expect(screen.getByText("Loading…")).toBeTruthy(); expect(screen.queryByTitle("Brief: Manager")).toBeNull();
  await act(async () => net.asked[0].come());
  expect(screen.getByTitle("Brief: Manager").getAttribute("srcdoc")).toBe("Manager brief: # Goal");
});

it("never shows a Markdown file as raw page: it waits for the part, an HTML file does not", async () => {
  const revision = "9".repeat(64), text = "# <b>Title</b>", ids = ["40000000-4000-4000-8000-000000000001", "40000000-4000-4000-8000-000000000002"], preview = "12345678-1234-4234-8234-123456789abc";
  vi.spyOn(globalThis.crypto.subtle, "digest").mockResolvedValue(new Uint8Array(32).fill(0x99).buffer);
  const send = vi.fn(async (command: Command) => {
    const base = { previewId: preview, fileId: (command.payload as { fileId: string }).fileId, revision, totalBytes: text.length };
    return { requestId: "r", success: true, data: command.type === "session_preview_chunk" ? { ...base, state: "chunk", offset: 0, dataBase64: btoa(text), done: true } : { ...base, state: "ready" } };
  });
  const session: Session = { ...one, preview: { id: preview, files: [{ id: ids[0], fileName: "a.html", kind: "html" }, { id: ids[1], fileName: "b.md", kind: "markdown" }] } };
  render(<SessionWorkspace session={session} client={{} as unknown as MessageClient} userId="user" readable sendCommand={send} securityGeneration={0} open onClose={vi.fn()} isDesktop mobileTab="preview" onMobileTab={vi.fn()} onRefit={vi.fn()}><div /></SessionWorkspace>);
  await screen.findByTitle("Preview: a.html"); expect(net.asked).toHaveLength(0);
  fireEvent.click(screen.getByRole("tab", { name: "b.md" }));
  expect(await screen.findByText("Loading…")).toBeTruthy(); expect(screen.queryByTitle("Preview: b.md")).toBeNull();
  await act(async () => net.asked[0].come());
  expect((await screen.findByTitle("Preview: b.md")).getAttribute("srcdoc")).toBe(`b.md: ${text}`);
});
