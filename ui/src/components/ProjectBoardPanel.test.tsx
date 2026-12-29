// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandResponse } from "@/types";
import { ProjectBoardPanel } from "./ProjectBoardPanel";

afterEach(() => { cleanup(); localStorage.clear(); });
it("retains an attention-blocked ticket in the offline, read-only board after reopening it", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const send = vi.fn(async () => ({
    success: true, requestId: "board", data: { project, tickets: [
      { id: "ticket", title: "Ship picker", stage: "Review", sessionIds: ["remote-worker"] },
    ] },
  }));
  const props = { project, send, cacheKey: "account", sessions: [], close: vi.fn() };
  const first = render(<ProjectBoardPanel {...props} online attentionIds={new Set(["remote-worker"])} />);
  const firstColumn = await screen.findByRole("region", { name: "Blocked" });
  expect(within(firstColumn).getByText("Ship picker")).toBeTruthy();
  first.unmount();
  render(<ProjectBoardPanel {...props} online={false} attentionIds={new Set()} />);
  expect(screen.getByRole("status").textContent).toContain("offline");
  const offlineColumn = screen.getByRole("region", { name: "Blocked" });
  expect(within(offlineColumn).getByText("Ship picker")).toBeTruthy();
  const stage = within(offlineColumn).getByRole("combobox", { name: "Stage for Ship picker" }) as HTMLSelectElement;
  expect(stage.value).toBe("Blocked");
  expect(stage.title).toContain("Review");
  expect(stage.disabled).toBe(true);
});

it("discards an interrupted snapshot and displays both pages from the new revision", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const ticket = (id: string) => ({ id, title: id, stage: "Backlog", sessionIds: [] });
  const pages = [
    { success: true, data: { project, tickets: [ticket("Obsolete")], nextCursor: "before" } },
    { success: false, data: { code: "project_board_changed" } },
    { success: true, data: { project, tickets: [ticket("New first")], nextCursor: "after" } },
    { success: true, data: { project, tickets: [ticket("New second")] } },
  ];
  const send = vi.fn(async () => ({ requestId: "read", ...pages.shift()! }));
  render(<ProjectBoardPanel project={project} online attentionIds={new Set()} send={send} cacheKey="account" sessions={[]} close={vi.fn()} />);
  const column = await screen.findByRole("region", { name: "Backlog" });
  expect(within(column).getByText("New first")).toBeTruthy();
  expect(within(column).getByText("New second")).toBeTruthy();
  expect(screen.queryByText("Obsolete")).toBeNull();
});


beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

it("requires a destination before removing an occupied column and renders the saved names and order", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const original = [{ id: "Review", label: "Review" }, { id: "Done", label: "Done" }];
  const updated = [{ id: "Done", label: "Shipped" }];
  const ticket = { id: "t", title: "Build", sessionIds: [] };
  const send = vi.fn()
    .mockResolvedValueOnce({ success: true, data: { project, boardEnabled: true, columns: original, tickets: [{ ...ticket, stage: "Review" }] } })
    .mockResolvedValueOnce({ success: true, data: { project, boardEnabled: true, columns: updated, tickets: [{ ...ticket, stage: "Done" }] } });
  render(<ProjectBoardPanel project={project} online attentionIds={new Set()} send={send} cacheKey="account" sessions={[]} close={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Board settings" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove Review" }));
  fireEvent.change(screen.getByLabelText("Column 1 name"), { target: { value: "Shipped" } });
  const save = screen.getByRole("button", { name: "Save columns" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByRole("combobox", { name: /Move tickets from Review/ }), { target: { value: "Done" } });
  fireEvent.click(save);
  const shipped = await screen.findByRole("region", { name: "Shipped" });
  expect(within(shipped).getByText("Build")).toBeTruthy();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({
    action: "configure_columns", columns: updated, previousColumns: original, moveTo: { Review: "Done" },
  }) }));
});

it("deletes a board only after confirmation and restores an empty board in the same project", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const enabled = { project, boardEnabled: true, columns: [{ id: "Backlog", label: "Ideas" }], tickets: [] };
  const send = vi.fn().mockResolvedValueOnce({ success: true, data: enabled })
    .mockResolvedValueOnce({ success: true, data: { ...enabled, boardEnabled: false, columns: [] } })
    .mockResolvedValueOnce({ success: true, data: enabled });
  render(<ProjectBoardPanel project={project} online attentionIds={new Set()} send={send} cacheKey="account" sessions={[]} close={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Board settings" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete board" }));
  expect(send).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete board" }));
  const create = await screen.findByRole("button", { name: "Create board" });
  expect(screen.queryByRole("region", { name: "Ideas" })).toBeNull();
  fireEvent.click(create);
  expect(await screen.findByRole("region", { name: "Ideas" })).toBeTruthy();
  expect(send.mock.calls.map(([cmd]) => cmd.payload.action)).toEqual([undefined, "delete_board", "create_board"]);
});

it("confirms ticket deletion in its detail and keeps its subtask on the board", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const parent = { id: "a", title: "Publish", stage: "Backlog", sessionIds: [] };
  const child = { ...parent, id: "b", title: "Check release", parentTicketId: parent.id };
  const send = vi.fn().mockResolvedValueOnce({ success: true, data: { project, tickets: [parent, child] } })
    .mockResolvedValueOnce({ success: true, data: { comments: [] } })
    .mockResolvedValueOnce({ success: true, data: { project, tickets: [{ ...child, parentTicketId: null }] } });
  render(<ProjectBoardPanel project={project} online attentionIds={new Set()} send={send} cacheKey="account" sessions={[]} close={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete ticket" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(send).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Delete ticket" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete ticket" }));
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  expect(within(backlog).queryByText("Publish")).toBeNull();
  expect(within(backlog).getByText("Check release")).toBeTruthy();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({ action: "delete_ticket", ticketId: "a" }) }));
});

it("creates a project channel and thread, replies, and opens a linked thread from its ticket", async () => {
  const project = { id: "p", name: "Tooling", bridgeId: "home" };
  const ticket = { id: "t", title: "Review build", stage: "Review", sessionIds: [] };
  const channels = [{ id: "general", name: "general", archived: false }];
  const rows: { id: string; channelId: string; title: string; ticketId: string | null; author: {name: string}; seq: number; createdAt: string }[] = [];
  const posts: { id: string; threadId: string; text: string; seq: number; author: {name: string}; createdAt: string }[] = [];
  const author = { name: "User" }, createdAt = new Date().toISOString();
  const send = vi.fn(async (cmd: import("@/types").Command) => {
    const p = cmd.payload as Record<string, string>;
    let data: unknown = {};
    if (cmd.type === "get_project_board") data = { project, tickets: [ticket] };
    else if (cmd.type === "get_ticket_comments") data = { comments: [] };
    else if (p.action === "channels") data = { channels: [...channels] };
    else if (p.action === "threads") data = { threads: rows.filter(row => p.ticketId ? row.ticketId === p.ticketId : row.channelId === p.channelId) };
    else if (p.action === "thread") data = { thread: rows.find(r => r.id === p.threadId) };
    else if (p.action === "posts") data = { posts: posts.filter(post => post.seq > Number(p.after ?? 0)) };
    else if (p.action === "create_channel") channels.push({ id: p.channelId, name: p.name, archived: false });
    else if (p.action === "create_thread" || p.action === "reply") {
      if (p.action === "create_thread") rows.push({ id: p.threadId, channelId: p.channelId, title: p.title, author, createdAt, seq: 1, ticketId: null });
      posts.push({ id: p.postId, threadId: p.threadId, text: p.text, seq: posts.length + 1, author, createdAt });
    } else if (p.action === "link_ticket") rows[0].ticketId = p.ticketId;
    return { success: true, requestId: cmd.requestId, data };
  });
  render(<ProjectBoardPanel project={project} send={send} online sessions={[]} attentionIds={new Set()} cacheKey="account" close={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Discussion" }));
  await screen.findByRole("button", {name: "#general"});
  fireEvent.click(screen.getByRole("button", { name: "Create channel" }));
  const channelDialog = screen.getByRole("dialog", { name: "Create channel" });
  fireEvent.change(within(channelDialog).getByLabelText("Channel name"), { target: { value: "builds" } });
  fireEvent.click(within(channelDialog).getByRole("button", { name: "Create channel" }));
  await screen.findByRole("heading", {name: "#builds"});
  fireEvent.click(await screen.findByRole("button", { name: "New thread" }));
  fireEvent.change(screen.getByLabelText("Thread title"), { target: { value: "ARM build" } });
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Check this log" } });
  fireEvent.click(screen.getByRole("button", { name: "Post thread" }));
  await screen.findByText("Check this log");
  fireEvent.change(screen.getByLabelText("Your reply"), { target: { value: "Verified" } });
  fireEvent.click(screen.getByRole("button", { name: "Post reply" }));
  await screen.findByText("Verified");
  fireEvent.click(screen.getByRole("button", { name: "Link existing ticket" }));
  fireEvent.change(screen.getByLabelText("Ticket", { selector: "select" }), { target: { value: "t" } });
  fireEvent.click(screen.getByRole("button", { name: "Link ticket" }));
  fireEvent.click(await screen.findByRole("button", { name: "Open ticket · Review build" }));
  fireEvent.click(await screen.findByRole("button", { name: "Linked discussions" }));
  fireEvent.click(await screen.findByRole("button", { name: "ARM build" }));
  await screen.findByText("Verified");
  expect(screen.getByRole("heading", { name: "#builds" })).toBeTruthy();
});

it("appends incoming threads and replies without overlapping reads or polling a hidden discussion", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const project = { id: "p", name: "Tooling", bridgeId: "home" };
    const common = { author: { name: "Worker" }, createdAt: new Date().toISOString() };
    const thread = (seq: number) => ({ ...common, id: String(seq), seq, channelId: "general", ticketId: null, title: "Thread " + seq });
    const post = (seq: number) => ({ ...common, id: String(seq), seq, threadId: "2", text: "Reply " + seq });
    let finishPoll!: () => void;
    const send = vi.fn(async (cmd: import("@/types").Command) => {
      const p = cmd.payload as Record<string, unknown>;
      let data: unknown;
      if (cmd.type === "get_project_board") data = { project, tickets: [] };
      if (p.action === "channels") data = { channels: [{ id: "general", name: "general", archived: false }] };
      if (p.action === "threads") data = { threads: typeof p.after === "number" ? [thread(2)] : [thread(1)] };
      if (p.action === "posts" && !p.after) data = { posts: [post(1)], nextAfter: 1 };
      if (p.action === "posts" && p.after === 1) data = { posts: [post(2)] };
      if (p.action === "posts" && p.after === 2) {
        await new Promise<void>(resolve => { finishPoll = resolve; });
        data = { posts: [post(3)] };
      }
      if (p.action === "posts" && p.after === 3) data = { posts: [] };
      return { success: true, requestId: cmd.requestId, data };
    });
    const props = { project, send, sessions: [], attentionIds: new Set<string>(), cacheKey: "account", close: vi.fn() };
    const panel = render(<ProjectBoardPanel {...props} online />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Discussion" })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByRole("button", { name: "Thread 1" })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Thread 2" })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Load more" })); });
    const before = send.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(send).toHaveBeenCalledTimes(before + 1);
    await act(async () => { finishPoll(); });
    for (const seq of [1, 2, 3]) expect(screen.getByText("Reply " + seq)).toBeTruthy();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(send).toHaveBeenCalledTimes(before + 1);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({ action: "posts", after: 3 }) }));
    panel.rerender(<ProjectBoardPanel {...props} online={false} />);
    const offline = send.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(send).toHaveBeenCalledTimes(offline);
    expect(screen.getByText("Reply 1")).toBeTruthy();
    await act(async () => { panel.rerender(<ProjectBoardPanel {...props} online />); });
    expect(send.mock.calls.slice(offline).map(([cmd]) => cmd.payload)).toContainEqual(expect.objectContaining({ action: "posts", after: 3 }));
    panel.unmount();
    const stopped = send.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(send).toHaveBeenCalledTimes(stopped);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it("keeps the saved tickets visible and directs a database version error to the home bridge update dialog", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const board = { project, tickets: [{ id: "t", title: "Ship release", stage: "Review", sessionIds: [] }] };
  const openUpdates = vi.fn();
  const props = { project, sessions: [], cacheKey: "account", attentionIds: new Set<string>(), close: vi.fn(),
    bridgeNames: new Map([["home", "Build Mac"]]), onOpenUpdates: openUpdates };
  const first = render(<ProjectBoardPanel {...props} online send={vi.fn().mockResolvedValue({ success: true, data: board })} />);
  await screen.findByText("Ship release");
  first.unmount();

  let reply!: (response: CommandResponse) => void;
  const send = vi.fn(() => new Promise<CommandResponse>(resolve => { reply = resolve; }));
  render(<ProjectBoardPanel {...props} online send={send} />);
  expect(screen.getByText("Ship release")).toBeTruthy();
  expect(screen.queryByText("Loading board…")).toBeNull();
  await act(async () => reply({ requestId: "refresh", success: false, error: "Unsupported project database version" }));
  expect(screen.getByRole("alert").textContent).toContain("Build Mac");
  fireEvent.click(screen.getByRole("button", { name: "ftown updates" }));
  expect(openUpdates).toHaveBeenCalledOnce();
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.getByRole("alert")).toBeTruthy();
  await act(async () => reply({ requestId: "refresh", success: true, data: board }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Ship release")).toBeTruthy();
});

it("names the column a card is in as its stage, and still moves the ticket", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" };
  const send = vi.fn(async (_command: { type: string; payload?: unknown }) => ({ success: true, requestId: "board", data: { project, tickets: [
    { id: "a", title: "Waiting ticket", stage: "In progress", sessionIds: ["worker"] },
    { id: "b", title: "Other ticket", stage: "In progress", sessionIds: [] },
  ] } }));
  render(<ProjectBoardPanel project={project} online attentionIds={new Set(["worker"])} send={send} cacheKey="stages" sessions={[]} close={vi.fn()} />);
  const blocked = await screen.findByRole("region", { name: "Blocked" });
  const stage = within(blocked).getByRole("combobox", { name: "Stage for Waiting ticket" }) as HTMLSelectElement;
  expect(stage.value).toBe("Blocked");
  expect((screen.getByRole("combobox", { name: "Stage for Other ticket" }) as HTMLSelectElement).value).toBe("In progress");
  await act(async () => { fireEvent.change(stage, { target: { value: "Review" } }); });
  expect(JSON.stringify(send.mock.calls.map(call => call[0]))).toContain('"stage":"Review"');
});

const boardOf = (titles: string[]) => ({ success: true, requestId: "r", data: { project: { id: "p", bridgeId: "home", name: "Tooling" }, boardEnabled: true,
  tickets: titles.map(title => ({ id: title, title, stage: "Backlog", sessionIds: [] })) } });
const interrupted = { success: false, requestId: "r", error: "The connection to the computer was interrupted.", data: { code: "outcome_unknown" } };
const openBoard = (send: ReturnType<typeof vi.fn>) => render(<ProjectBoardPanel project={{ id: "p", bridgeId: "home", name: "Tooling" }} online
  attentionIds={new Set()} send={send as never} cacheKey="account" sessions={[]} close={vi.fn()} />);

it("asks for the board again soon when the connection was interrupted, ever more rarely, and stops when it is there", async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn().mockResolvedValueOnce(interrupted).mockResolvedValueOnce(interrupted).mockResolvedValue(boardOf(["Build"]));
    openBoard(send); await act(() => vi.advanceTimersByTimeAsync(0));
    expect(send).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1_000)); expect(send).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1_000)); expect(send).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1_000)); expect(send).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Build")).toBeTruthy(); expect(screen.queryByRole("alert")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10_000)); expect(send).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

type Row = { id: string; title: string; stage: string; sessionIds: string[]; parentTicketId?: string };
/** A computer with one board. `next` says what becomes of the next requests: answered, or lost before or after the computer has them. */
function home(rows: Row[] = [{ id: "build", title: "Build", stage: "Backlog", sessionIds: [] }]) {
  const comments: { id: string; text: string; author: string; createdAt: string }[] = [];
  const held: (() => void)[] = [];
  const state = { write: "ok" as "ok" | "request lost" | "answer lost" | "held" | "unsent" | "refused" | "title lost" | "pages lost", reads: "ok" as "ok" | "lost" | "refused" };
  const apply = (p: Record<string, string>) => {
    if (p.action === "create_ticket" && !rows.some(row => row.id === p.ticketId)) rows.push({ id: p.ticketId, title: p.title, stage: "Backlog", sessionIds: [], ...(p.parentTicketId && { parentTicketId: p.parentTicketId }) });
    if (p.action === "update_ticket") rows = rows.map(row => row.id === p.ticketId ? { ...row, ...(p.title && { title: p.title }), ...(p.stage && { stage: p.stage }) } : row);
    if (p.action === "add_ticket_comment") {
      const known = comments.find(comment => comment.id === p.commentId);
      if (known && known.text !== p.text) return "Comment ID is already in use";
      if (!known) comments.unshift({ id: p.commentId, text: p.text, author: "You", createdAt: "2026-01-01" });
    }
  };
  const board = () => ({ success: true, requestId: "r", data: { project: { id: "p", bridgeId: "home", name: "Tooling" }, boardEnabled: true, tickets: structuredClone(rows) } });
  const send = vi.fn(async (command: { type: string; payload: unknown }): Promise<unknown> => {
    const payload = command.payload as Record<string, string>;
    if (command.type !== "mutate_project_board") {
      if (state.reads === "lost") return interrupted;
      if (state.reads === "refused") return { success: false, requestId: "r", error: "Project has been deleted" };
      return command.type === "get_ticket_comments" ? { success: true, requestId: "r", data: { comments: [...comments] } } : board();
    }
    if (state.write === "unsent") return { success: false, requestId: "r", error: "x", data: { code: "unsent" } };
    if (state.write === "refused") return { success: false, requestId: "r", error: "Title is too long" };
    if (state.write === "held") { held.push(() => { apply(payload); }); return interrupted; }
    if (state.write === "request lost") return interrupted;
    const error = apply(payload);
    if (state.write === "answer lost" || (state.write === "title lost" && payload.action === "update_ticket")) return interrupted;
    if (state.write === "pages lost" && payload.action === "create_ticket") return { ...board(), data: { ...board().data, nextCursor: 1 } };
    return error ? { success: false, requestId: "r", error } : board();
  });
  const props = { project: { id: "p", bridgeId: "home", name: "Tooling" }, bridgeNames: new Map([["home", "attic"]]), attentionIds: new Set<string>(), send: send as never, cacheKey: "account", sessions: [], close: vi.fn() };
  const view = render(<ProjectBoardPanel {...props} online connection={1} />);
  const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
  return { state, comments, props, wait, rows: () => rows, arrive: () => { for (const late of held.splice(0)) late(); },
    connect: async (online: boolean, connection: number) => { view.rerender(<ProjectBoardPanel {...props} online={online} connection={connection} />); await wait(); },
    writes: () => send.mock.calls.filter(([command]) => command.type === "mutate_project_board").map(([command]) => command.payload as Record<string, string>),
    add: async (title: string) => { fireEvent.change(title1(), { target: { value: title } }); fireEvent.click(screen.getByText("Add ticket")); await wait(); },
    press: async (name: string) => { fireEvent.click(screen.getByRole("button", { name })); await wait(); } };
}
const title1 = () => screen.getByLabelText<HTMLInputElement>("Ticket title");
const says = (text: RegExp | string) => expect(screen.getByText(text)).toBeTruthy();

describe("a change without an answer", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("that was saved is found and called saved, and is not sent again", async () => {
    const h = home(); await h.wait();
    h.state.write = "answer lost"; await h.add("Ship");
    says("Saved."); expect(title1().value).toBe(""); expect(screen.getByRole("button", { name: "Ship" })).toBeTruthy();
    expect(h.writes()).toHaveLength(1);
  });
  it("that is not there keeps its text; Try again sends it with the same ID, and one that arrives late does not double it", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Ship");
    says("Not saved so far. Your text is still here."); expect(title1().value).toBe("Ship");
    await h.wait(60_000); expect(h.writes()).toHaveLength(1); says("Not saved so far. Your text is still here.");
    h.arrive(); h.state.write = "ok"; await h.press("Try again");
    expect(h.writes()).toHaveLength(2); expect(h.writes()[1].ticketId).toBe(h.writes()[0].ticketId);
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Ship"]); expect(title1().value).toBe(""); expect(screen.queryByRole("alert")).toBeNull();
  });
  it.each([["Add ticket", "ok"], ["Add ticket after another lost answer", "answer lost"]] as const)("whose text was changed afterwards and that arrives late ends as one ticket with the new title: %s", async (_name, write) => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Ship"); h.arrive();
    // The second one finds the first; the title that follows is answered.
    h.state.write = write; const done = h.add("Ship it"); if (write !== "ok") h.state.write = "ok"; await done;
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Ship it"]); expect(title1().value).toBe("");
  });
  it("does not overwrite a title somebody else has given the ticket meanwhile", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Ship"); h.arrive(); h.rows()[1].title = "Renamed by another";
    h.state.write = "ok"; await h.add("Ship it");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Renamed by another"]); says(/The ticket is there with the title “Renamed by another”/);
  });
  it("gets a new ID once the one before is decided", async () => {
    const h = home(); await h.wait(); await h.add("One"); await h.add("One");
    expect(new Set(h.writes().map(write => write.ticketId)).size).toBe(2);
    h.state.write = "refused"; await h.add("Two"); says("Title is too long"); h.state.write = "unsent"; await h.add("Two"); says(/^Not sent/);
    h.state.write = "ok"; await h.add("Two"); expect(new Set(h.writes().map(write => write.ticketId)).size).toBe(5);
    expect(h.rows().map(row => row.title)).toEqual(["Build", "One", "One", "Two"]);
  });
  it.each([["the new connection stays", false], ["the computer goes away right after it", true]])("is decided by the first read that succeeds: %s", async (_name, away) => {
    const h = home(); await h.wait();
    h.state.reads = "lost"; h.state.write = "answer lost"; await h.add("Ship");
    says("No answer from attic. Checking whether it was saved…"); expect(title1().disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Back to workspace" }).disabled).toBe(false);
    await h.connect(true, 2); says(/Checking whether/);
    if (away) { await h.connect(false, 2); await h.wait(60_000); says(/Checking whether/); h.state.reads = "ok"; await h.connect(true, 2); }
    else { h.state.reads = "ok"; await h.connect(true, 3); }
    says("Saved."); expect(title1().value).toBe("");
  });
  it("says that it could not check when the connected computer does not answer, and can be tried again", async () => {
    const h = home(); await h.wait();
    h.state.reads = "lost"; h.state.write = "answer lost"; await h.add("Ship"); await h.wait(20_000);
    says("Could not check whether it was saved. Your text is still here."); expect(title1().value).toBe("Ship");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Try again" })).toMatchObject({ disabled: true, title: "Waiting for attic" });
    // The next read that succeeds shows it, so there is nothing to try again.
    h.state.reads = "ok"; await h.connect(true, 2); says("Saved."); expect(title1().value).toBe(""); expect(h.writes()).toHaveLength(1);
  });
  it("can be tried again after it could not be checked", async () => {
    const h = home(); await h.wait();
    h.state.reads = "lost"; h.state.write = "request lost"; await h.add("Ship"); await h.wait(20_000); says(/^Could not check/);
    h.state.reads = "ok"; h.state.write = "ok"; await h.connect(true, 2); await h.press("Try again");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Ship"]); expect(title1().value).toBe("");
  });
  it("with a corrected title is compared again when the answer to it could not be read whole", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Ship"); h.arrive();
    h.state.write = "pages lost"; await h.add("Ship it");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Ship it"]); expect(title1().value).toBe("");
  });
  it("shows why the computer does not show the board any more", async () => {
    const h = home(); await h.wait();
    h.state.reads = "refused"; h.state.write = "answer lost"; await h.add("Ship");
    says(/Project has been deleted/); expect(screen.queryByText(/Checking/)).toBeNull(); expect(title1().value).toBe("Ship");
  });
  it("of the stage says whether the ticket was moved, and does not move it back when somebody else has", async () => {
    const h = home(); await h.wait();
    const move = async (stage: string) => { fireEvent.change(screen.getByLabelText("Stage for Build"), { target: { value: stage } }); await h.wait(); };
    h.state.write = "answer lost"; await move("Review"); says("Saved.");
    h.state.write = "request lost"; await move("Done"); says("Not saved so far."); expect(h.rows()[0].stage).toBe("Review");
    h.rows()[0].stage = "Blocked"; await move("Done"); says("Somebody else has moved this ticket to Blocked."); expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // Nobody knows where it is now, so it is looked at again and not sent.
    h.state.reads = "lost"; h.state.write = "answer lost"; await h.wait(15_000); h.state.reads = "ok"; await h.wait(15_000);
    h.state.reads = "lost"; await move("Done"); await h.wait(20_000); says("Could not check whether it was saved.");
    h.state.reads = "ok"; await h.wait(15_000); const sent = h.writes().length; await h.press("Check again");
    says("Saved."); expect(h.writes()).toHaveLength(sent);
  });
  it("that cannot be checked says so, also in the open ticket", async () => {
    const h = home(); await h.wait(); await h.press("Build");
    h.state.write = "answer lost"; fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Build Mac" } }); await h.press("Save changes");
    expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toContain("Not known whether it was saved. Look before you try again.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull(); expect(h.writes()).toHaveLength(1);
  });
  it("of a comment is found by its ID; a changed text goes as a new comment only when the first one is there", async () => {
    const h = home(); await h.wait(); await h.press("Build");
    const text = () => screen.getByLabelText<HTMLTextAreaElement>("New comment");
    const comment = async (value: string) => { fireEvent.change(text(), { target: { value } }); await h.press("Add comment"); };
    h.state.write = "answer lost"; await comment("Passed"); says("Saved."); expect(text().value).toBe("");
    h.state.write = "held"; await comment("On Linux"); says("Not saved so far. Your text is still here."); h.arrive();
    h.state.write = "ok"; await comment("On Linux and Mac"); says("Your earlier text was saved. This one is not sent yet.");
    expect(text().value).toBe("On Linux and Mac"); await h.press("Add comment");
    expect(h.comments.map(row => row.text)).toEqual(["On Linux and Mac", "On Linux", "Passed"]); expect(text().value).toBe("");
  });
  it("that arrives late and is seen on the board is settled: its text goes, and the next ticket does not replace it", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Buy milk"); says("Not saved so far. Your text is still here.");
    h.arrive(); h.state.write = "ok"; await h.wait(15_000);
    says("Saved."); expect(title1().value).toBe("");
    await h.press("OK"); await h.add("Call Bob");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Buy milk", "Call Bob"]);
  });
  it.each([["after OK", true], ["with the notice still there", false]])("that arrives late does not take a corrected text with it: %s", async (_name, ok) => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Buy milk"); if (ok) await h.press("OK");
    fireEvent.change(title1(), { target: { value: "Buy bread" } }); h.arrive(); h.state.write = "ok"; await h.wait(15_000);
    says("Your earlier text was saved. This one is not sent yet."); expect(title1().value).toBe("Buy bread");
    fireEvent.click(screen.getByText("Add ticket")); await h.wait();
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Buy milk", "Buy bread"]);
  });
  it("is another ticket once the field was emptied", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Buy milk"); await h.press("OK");
    fireEvent.change(title1(), { target: { value: "" } }); h.arrive(); h.state.write = "ok"; await h.add("Call Bob");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Buy milk", "Call Bob"]);
  });
  it("that arrives late leaves the notice of another one alone", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Buy milk"); await h.press("OK"); fireEvent.change(title1(), { target: { value: "" } });
    h.state.write = "request lost"; await h.add("Call Bob"); h.arrive(); h.state.write = "ok"; await h.wait(15_000);
    expect(screen.getByRole("button", { name: "Buy milk" })).toBeTruthy();
    says("Not saved so far. Your text is still here."); await h.press("Try again");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Buy milk", "Call Bob"]);
  });
  it("that arrives after its ticket was closed says nothing about a text that is gone", async () => {
    const h = home(); await h.wait(); await h.press("Build");
    h.state.write = "held"; fireEvent.change(screen.getByLabelText("Subtask title"), { target: { value: "Linux" } }); await h.press("Add subtask");
    fireEvent.change(screen.getByLabelText("Subtask title"), { target: { value: "Linux ARM" } });
    await h.press("Close ticket"); await h.press("Leave"); h.arrive(); await h.wait(15_000);
    expect(screen.getByRole("button", { name: "Linux" })).toBeTruthy(); expect(screen.queryByRole("alert")).toBeNull();
  });
  it.each([["shown by the answer to a move", "ok"], ["while a move waits for a decision", "request lost"]] as const)("that arrives late is not doubled: %s", async (_name, move) => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Buy milk"); h.state.write = move;
    if (move === "ok") h.arrive();
    fireEvent.change(screen.getByLabelText("Stage for Build"), { target: { value: "Review" } }); await h.wait();
    if (move !== "ok") h.arrive();
    h.state.write = "ok"; await h.wait(15_000);
    expect(title1().value).toBe(""); expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add ticket" }).disabled).toBe(true);
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Buy milk"]);
  });
  it("that arrives late does not empty the field of the same text sent as a new ticket", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Buy milk"); fireEvent.change(title1(), { target: { value: "" } });
    h.state.write = "request lost"; await h.add("Buy milk"); h.arrive(); h.state.write = "ok"; await h.wait(15_000);
    expect(title1().value).toBe("Buy milk"); says("Not saved so far. Your text is still here.");
  });
  it("is given up when its field is emptied: no Try again for another text", async () => {
    const h = home(); await h.wait(); await h.press("Build");
    for (const [label, button] of [["Subtask title", "Add subtask"], ["New comment", "Add comment"], ["Ticket title", "Add ticket"]] as const) {
      if (label === "Ticket title") await h.press("Close ticket");
      const type = (value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
      h.state.write = "held"; type("Buy milk"); await h.press(button); says("Not saved so far. Your text is still here.");
      type(""); type("Call Bob"); h.state.write = "ok"; await h.wait();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull(); expect(screen.queryByText(/Not saved so far/)).toBeNull();
      h.arrive(); await h.press(button);
    }
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Buy milk", "Call Bob", "Buy milk", "Call Bob"]);
    expect(h.comments.map(row => row.text).sort()).toEqual(["Buy milk", "Call Bob"]);
  });
  it("whose corrected title has no answer either is there all the same; the next ticket does not rename it", async () => {
    const h = home(); await h.wait();
    h.state.write = "held"; await h.add("Ship"); h.arrive();
    // The create is answered, the title after it is not.
    h.state.write = "title lost"; await h.add("Ship it");
    says("The ticket is there. Not known whether its title is “Ship it” or still “Ship”. Open it to look."); expect(title1().value).toBe("");
    await h.press("OK"); h.state.write = "ok"; await h.add("Call Bob");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Ship it", "Call Bob"]);
  });
  it("is tried again with the text that is in the field now", async () => {
    const h = home(); await h.wait();
    h.state.write = "request lost"; await h.add("Shp"); fireEvent.change(title1(), { target: { value: "Ship" } });
    h.state.write = "ok"; await h.press("Try again");
    expect(h.rows().map(row => row.title)).toEqual(["Build", "Ship"]); expect(title1().value).toBe("");
    await h.press("Build"); const text = () => screen.getByLabelText<HTMLTextAreaElement>("New comment");
    h.state.write = "request lost"; fireEvent.change(text(), { target: { value: "Pased" } }); await h.press("Add comment");
    fireEvent.change(text(), { target: { value: "Passed" } }); h.state.write = "ok"; await h.press("Try again");
    expect(h.comments.map(row => row.text)).toEqual(["Passed"]); expect(text().value).toBe("");
  });
  it("as a subtask or a comment that arrives late is settled as well", async () => {
    const h = home(); await h.wait(); await h.press("Build");
    const add = async (label: string, button: string, value: string) => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); await h.press(button); };
    h.state.write = "held"; await add("Subtask title", "Add subtask", "Linux"); h.arrive(); h.state.write = "ok"; await h.wait(15_000);
    await add("Subtask title", "Add subtask", "Mac"); expect(h.rows().map(row => row.title)).toEqual(["Build", "Linux", "Mac"]);
    h.state.write = "held"; await add("New comment", "Add comment", "One"); h.arrive(); h.state.write = "ok"; await h.connect(true, 2);
    says("Saved."); expect(screen.getByLabelText<HTMLTextAreaElement>("New comment").value).toBe("");
    await add("New comment", "Add comment", "Two"); expect(h.comments.map(row => row.text)).toEqual(["Two", "One"]);
  });
  it("no longer asks about leaving once it is decided", async () => {
    const h = home(); await h.wait();
    h.state.reads = "lost"; h.state.write = "answer lost"; await h.add("Ship"); await h.press("Back to workspace");
    says(/Not known yet whether it is saved. Leave anyway\?/); expect(h.props.close).not.toHaveBeenCalled();
    h.state.reads = "ok"; await h.connect(true, 2);
    says("Saved."); expect(screen.queryByText(/Leave anyway/)).toBeNull();
  });
  it("asks before its text is lost, and leaves without asking otherwise", async () => {
    const h = home(); await h.wait(); await h.press("Build");
    h.state.write = "request lost"; fireEvent.change(screen.getByLabelText("New comment"), { target: { value: "Passed" } }); await h.press("Add comment");
    await h.press("Close ticket"); says(/Not saved so far. Leave anyway\?/);
    await h.press("Stay"); expect(screen.getByLabelText<HTMLTextAreaElement>("New comment").value).toBe("Passed");
    await h.press("Close ticket"); await h.press("Leave"); expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.queryByRole("alert")).toBeNull();
    await h.press("Back to workspace"); expect(h.props.close).toHaveBeenCalledTimes(1);
    await h.add("Ship"); await h.press("Back to workspace"); expect(h.props.close).toHaveBeenCalledTimes(1);
    await h.press("Leave"); expect(h.props.close).toHaveBeenCalledTimes(2);
  });
  it("stops checking when the person leaves, and the board can be changed again", async () => {
    const h = home(); await h.wait();
    h.state.reads = "lost"; h.state.write = "request lost"; await h.add("Ship"); says(/Checking/);
    await h.press("Back to workspace"); h.state.reads = "ok"; await h.press("Leave"); await h.wait();
    expect(screen.queryByText(/Checking|Not saved/)).toBeNull(); expect(title1().disabled).toBe(false);
  });
  it("says after a second that it is still being saved", async () => {
    const h = home(); await h.wait();
    let answer!: (value: unknown) => void;
    const slow = vi.fn((command: { type: string }) => command.type === "get_project_board" ? Promise.resolve(boardOf(["Build"])) : new Promise(resolve => { answer = resolve; }));
    cleanup(); openBoard(slow); await h.wait();
    fireEvent.change(title1(), { target: { value: "Ship" } }); fireEvent.click(screen.getByText("Add ticket"));
    await h.wait(999); expect(screen.queryByRole("status")).toBeNull();
    await h.wait(1); says(/^Saving on/);
    answer(boardOf(["Build", "Ship"])); await h.wait(); expect(screen.queryByRole("status")).toBeNull();
  });
});

it("reads the board at once over a new connection, and what the old one was asked counts no more", async () => {
  const lost: ((response: unknown) => void)[] = [];
  let connected = 0;
  const send = vi.fn(async () => connected ? boardOf(["Build"]) : new Promise(resolve => { lost.push(resolve); }));
  const props = { project: { id: "p", bridgeId: "home", name: "Tooling" }, attentionIds: new Set<string>(), send: send as never, cacheKey: "account", sessions: [], close: vi.fn() };
  const view = render(<ProjectBoardPanel {...props} online connection={1} />);
  expect(screen.getByText("Loading board…")).toBeTruthy();
  connected = 1;
  await act(async () => { view.rerender(<ProjectBoardPanel {...props} online connection={2} />); });
  expect(screen.getByText("Build")).toBeTruthy();
  await act(async () => { for (const answer of lost) answer(interrupted); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
});

it("reads the comments of an open ticket at once over a new connection", async () => {
  let connected = false;
  const send = vi.fn(async (command: { type: string }) => command.type === "get_project_board" ? boardOf(["Build"])
    : connected ? { success: true, requestId: "r", data: { comments: [{ id: "c", text: "Passed", author: "You", createdAt: "2026-01-01" }] } } : new Promise(() => {}));
  const props = { project: { id: "p", bridgeId: "home", name: "Tooling" }, attentionIds: new Set<string>(), send: send as never, cacheKey: "account", sessions: [], close: vi.fn() };
  const view = render(<ProjectBoardPanel {...props} online connection={1} />);
  fireEvent.click(await screen.findByRole("button", { name: "Build" }));
  connected = true;
  await act(async () => { view.rerender(<ProjectBoardPanel {...props} online connection={2} />); });
  expect(screen.getByText("Passed")).toBeTruthy();
});

it("opens at a ticket, at the discussion or at a thread, and says which posts it has shown", async () => {
  const project = { id: "p", bridgeId: "home", name: "Tooling" }, onRead = vi.fn(), post = (id: string, seq: number, createdAt: string) => ({ id, threadId: "th", seq, text: id, author: { name: "User" }, createdAt }), thread = { id: "th", channelId: "general", seq: 1, title: "Build log", ticketId: null, author: { name: "User" }, createdAt: "2026-01-01" };
  const send = vi.fn(async (command: { type: string; payload: object }) => { const { action } = command.payload as { action?: string };
    return { requestId: "r", success: true, data: command.type === "get_project_board" ? { project, tickets: [{ id: "t", title: "Ship picker", stage: "Review", sessionIds: [] }] } : action === "channels" ? { channels: [{ id: "general", name: "general", archived: false }] } : action === "thread" ? { thread } : { threads: [], posts: [post("one", 1, "2026-01-01T10:00:00.000Z"), post("two", 2, "2026-01-01T11:00:00.000Z")], comments: [] } }; });
  const open = (start?: object) => { cleanup(); render(<ProjectBoardPanel project={project} send={send as never} online sessions={[]} attentionIds={new Set()} cacheKey="account" close={vi.fn()} start={start} onRead={onRead} />); };
  open(); await screen.findByText("Ship picker"); expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.getByRole("button", { name: "Tickets" }).getAttribute("aria-pressed")).toBe("true");
  open({ ticket: "t" }); expect((await screen.findAllByDisplayValue("Ship picker")).length).toBeGreaterThan(0);
  open({ thread: null }); expect(screen.getByRole("button", { name: "Discussion" }).getAttribute("aria-pressed")).toBe("true"); expect(onRead).not.toHaveBeenCalled();
  open({ thread: "th" }); await screen.findByLabelText("Your reply"); await screen.findByText("two"); expect(onRead).toHaveBeenCalledExactlyOnceWith("th", "2026-01-01T11:00:00.000Z");
});
