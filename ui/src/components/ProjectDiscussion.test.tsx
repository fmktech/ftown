// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Command } from "@/types";
import { ProjectDiscussion } from "./ProjectDiscussion";

afterEach(cleanup);
const props = {
  project: { id: "project", bridgeId: "home", name: "Release" }, boardEnabled: true, sessions: [], tickets: [],
  onThread: vi.fn(), openTicket: vi.fn(), onTicketCreated: vi.fn(),
};
const thread = { id: "thread", channelId: "builds", seq: 1, title: "Build log", ticketId: null, author: { name: "User" }, createdAt: "2026-01-01" };

it("keeps a reply draft when the current channel refreshes or its home bridge disconnects", async () => {
  let channelName = "builds";
  let paused: Promise<void> | undefined;
  const send = async (cmd: Command) => {
    const { action } = cmd.payload as { action: string };
    if (action === "channels") await paused;
    const data = action === "channels" ? { channels: [{ id: "builds", name: channelName, archived: false }] }
      : action === "thread" ? { thread } : { posts: [] };
    return { requestId: cmd.requestId, success: true, data };
  };
  const view = render(<ProjectDiscussion {...props} initialThread={thread} online send={send} />);
  const draft = await screen.findByLabelText<HTMLTextAreaElement>("Your reply");
  fireEvent.change(draft, { target: { value: "Checking the build" } });
  let finish!: () => void;
  paused = new Promise<void>(resolve => { finish = resolve; });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.getByRole("button", { name: "#builds" })).toBeTruthy();
  expect(screen.getByLabelText("Your reply")).toBe(draft);
  channelName = "releases";
  await act(async () => { finish(); });
  expect(screen.getByRole("heading", { name: "#releases" })).toBeTruthy();
  view.rerender(<ProjectDiscussion {...props} initialThread={thread} online={false} send={send} />);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Post reply" }).disabled).toBe(true);
  await act(async () => { view.rerender(<ProjectDiscussion {...props} initialThread={thread} online send={send} />); });
  expect(screen.getByLabelText<HTMLTextAreaElement>("Your reply").value).toBe("Checking the build");
});

it("keeps an empty channel and its controls steady during a slow background read", async () => {
  vi.useFakeTimers();
  try {
    let poll: Promise<void> | undefined;
    const send = async (cmd: Command) => {
      const { action } = cmd.payload as { action: string };
      if (action === "threads") await poll;
      const data = action === "threads" ? { threads: [] } : { channels: [{ id: "general", name: "general", archived: false }] };
      return { requestId: cmd.requestId, success: true, data };
    };
    await act(async () => { render(<ProjectDiscussion {...props} initialThread={null} online send={send} />); });
    const empty = screen.getByText("No threads in this channel.");
    let finish!: () => void;
    poll = new Promise<void>(resolve => { finish = resolve; });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByText("No threads in this channel.")).toBe(empty);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Refresh" }).disabled).toBe(false);
    await act(async () => { finish(); });
  } finally { vi.useRealTimers(); }
});

it.each([[null, "Build log"], [thread, "It passed"]])("reads the discussion at once over a new connection", async (initialThread, text) => {
  let connected = false;
  const send = vi.fn(async (cmd: Command) => {
    const { action } = cmd.payload as { action: string };
    if (!connected) return new Promise<never>(() => {});
    return { requestId: cmd.requestId, success: true, data: action === "channels" ? { channels: [{ id: "builds", name: "builds", archived: false }] }
      : action === "threads" ? { threads: [thread] } : { posts: [{ id: "post", threadId: "thread", text: "It passed", author: { name: "User" }, createdAt: "2026-01-01", seq: 2 }] } };
  });
  const view = render(<ProjectDiscussion {...props} initialThread={initialThread} online connection={1} send={send} />);
  connected = true;
  await act(async () => { view.rerender(<ProjectDiscussion {...props} initialThread={initialThread} online connection={2} send={send} />); });
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByRole("button", { name: "#builds" })).toBeTruthy();
});

/** A computer with a discussion that loses its answers while `lost` is true. */
function computer(initialThread: typeof thread | null) {
  const state = { lost: false }; const channels = [{ id: "builds", name: "builds", archived: false }]; const posts: { id: string; text: string }[] = []; let ticket: string | undefined;
  const send = vi.fn(async (cmd: Command) => {
    const p = cmd.payload as Record<string, string>;
    let error: string | undefined;
    if (p.action === "create_channel" && !channels.some(c => c.id === p.channelId)) channels.push({ id: p.channelId, name: p.name, archived: false });
    if (p.action === "rename_channel") channels.find(c => c.id === p.channelId)!.name = p.name;
    if (p.action === "reply") posts.push({ id: p.postId, text: p.text });
    if (p.action === "create_ticket") { if (ticket && ticket !== p.ticketId) error = "Thread already links another ticket"; else ticket = p.ticketId; }
    if (cmd.type === "mutate_project_discussion" && state.lost) return { requestId: cmd.requestId, success: false, error: "The connection to the computer was interrupted.", data: { code: "outcome_unknown" } };
    if (error) return { requestId: cmd.requestId, success: false, error };
    return { requestId: cmd.requestId, success: true, data: p.action === "channels" ? { channels: structuredClone(channels) } : p.action === "threads" ? { threads: [thread] }
      : p.action === "posts" ? { posts: posts.map((post, i) => ({ ...post, threadId: "thread", author: { name: "User" }, createdAt: "2026-01-01", seq: i + 2 })).filter(post => post.seq > Number(p.after ?? 0)) } : { id: "x" } };
  });
  render(<ProjectDiscussion {...props} initialThread={initialThread} online send={send} />);
  return { state, channels, posts, writes: () => send.mock.calls.filter(([cmd]) => cmd.type === "mutate_project_discussion").map(([cmd]) => cmd.payload as Record<string, string>) };
}
const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole("button", { name })); }); };

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
it("a channel whose name was changed after a lost answer gets the new name, not a quiet success for the old one", async () => {
  const h = computer(null); await screen.findByRole("button", { name: "#builds" });
  fireEvent.click(screen.getByRole("button", { name: "Create channel" }));
  const dialog = within(screen.getByRole("dialog")); const submit = () => act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Create channel" })); });
  h.state.lost = true; fireEvent.change(dialog.getByLabelText("Channel name"), { target: { value: "relases" } }); await submit();
  expect(dialog.getByRole("alert").textContent).toBe("Not known whether it was saved. Look before you try again.");
  h.state.lost = false; fireEvent.change(dialog.getByLabelText("Channel name"), { target: { value: "releases" } }); await submit();
  expect(h.channels.map(c => c.name)).toEqual(["builds", "releases"]); expect(screen.queryByRole("dialog")).toBeNull();
});
it("a ticket from a thread whose title was changed after a lost answer is not called saved with the old title", async () => {
  const h = computer(thread); await screen.findByRole("button", { name: "Create ticket from thread" }); await press("Create ticket from thread");
  const dialog = within(screen.getByRole("dialog"));
  h.state.lost = true; await press("Create ticket"); expect(dialog.getByRole("alert").textContent).toContain("Not known whether");
  h.state.lost = false; fireEvent.change(dialog.getByLabelText("Ticket title"), { target: { value: "Fix the build" } }); await press("Create ticket");
  expect(dialog.getByRole("alert").textContent).toBe("Thread already links another ticket");
});
it("a reply without an answer keeps its text, shows what the computer has, and is not posted again by itself", async () => {
  const h = computer(thread); const draft = await screen.findByLabelText<HTMLTextAreaElement>("Your reply");
  fireEvent.change(draft, { target: { value: "It passed" } }); h.state.lost = true; await press("Post reply");
  expect(screen.getByRole("alert").textContent).toContain("Not known whether it was saved"); expect(draft.value).toBe("It passed");
  expect(screen.getByText("It passed", { selector: "p" })).toBeTruthy(); expect(h.writes()).toHaveLength(1);
});

it("opens a given thread as soon as the computer can be asked, with its own channel, and once", async () => {
  const onThread = vi.fn(), asked: string[] = [];
  const send = async (cmd: Command) => {
    const { action } = cmd.payload as { action: string }; asked.push(action);
    return { requestId: cmd.requestId, success: true, data: action === "channels" ? { channels: [{ id: "general", name: "general", archived: false }, { id: "builds", name: "builds", archived: false }] } : action === "thread" ? { thread } : action === "threads" ? { threads: [] } : { posts: [] } };
  };
  const at = { ...props, send, onThread, startThread: "thread", connection: 1 }, view = render(<ProjectDiscussion {...at} initialThread={null} online={false} />);
  expect(asked).toEqual([]);
  await act(async () => view.rerender(<ProjectDiscussion {...at} initialThread={null} online />));
  expect(onThread).toHaveBeenCalledExactlyOnceWith(thread);
  await act(async () => view.rerender(<ProjectDiscussion {...at} initialThread={thread} online />));
  expect(screen.getByRole("heading", { name: "#builds" })).toBeTruthy(); expect(screen.getByLabelText("Your reply")).toBeTruthy();
  await act(async () => view.rerender(<ProjectDiscussion {...at} initialThread={null} online connection={2} />)); expect(asked.filter(action => action === "thread")).toHaveLength(1);
});
