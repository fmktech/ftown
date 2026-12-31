// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BegunReplies, sweepBegun, type Question } from "./begun-replies";
import { clearAccount } from "./account-storage";
import { KEPT_MS } from "./kept-for-a-day";
import type { MessageClient } from "./message-client";
import { queueSessionReply, unconfirmedReply } from "./session-reply";

const at = { status: "ready", permissions: ["read", "control"], key: "key-1" };
const client = { securityRuntime: { identity: { endpoint: { id: "browser" } }, state: () => ({ status: at.status }), bridge: (bridgeId: string) => bridgeId === "unknown" ? undefined : ({ permissions: at.permissions, endpoint: { id: `${bridgeId}-${at.key}` } }) } } as unknown as MessageClient;
/** Each page knows what it has read and written itself. */
const page = (account = "owner") => new BegunReplies(client, account, new Map());
const birch: Question = { bridgeId: "birch", sessionId: "s", eventId: "ask" }, moss = { ...birch, bridgeId: "moss" };
const reply = (text: string) => ({ reply: text, answer: null });
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-30T10:00:00Z")); localStorage.clear(); sessionStorage.clear(); Object.assign(at, { status: "ready", permissions: ["read", "control"], key: "key-1" }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("gives a text back to the same question of the same session on the same computer, and to no other", () => {
  page().write(birch, reply("half"));
  expect(page().read(birch)).toEqual(reply("half"));
  for (const other of [moss, { ...birch, sessionId: "t" }, { ...birch, eventId: "ask-2" }]) expect(page().read(other)).toBeNull();
  expect(page("other-owner").read(birch)).toBeNull();
});

it.each([["revoked", { status: "revoked" }], ["its key changed", { status: "key_changed" }], ["it has another key", { key: "key-2" }]])("shows nothing and removes it when the computer is not the same any more: %s", (_, change) => {
  page().write(birch, reply("half")); Object.assign(at, change);
  expect(page().read(birch)).toBeNull(); expect(page().questions()).toEqual([]); expect(localStorage).toHaveLength(0);
});

it("shows nothing without the permission to read, and keeps it for its day", () => {
  page().write(birch, reply("half")); at.permissions = [];
  expect(page().read(birch)).toBeNull(); expect(page().questions()).toEqual([]); page().write(moss, reply("no")); expect(localStorage).toHaveLength(1);
  at.permissions = ["read"]; expect(page().read(birch)).toEqual(reply("half"));
});

it("keeps a text for a day, and removes what is older at every start, for all accounts", async () => {
  page().write(birch, reply("half")); page("other-owner").write(birch, reply("theirs")); localStorage.setItem("ftown:begun:v1:owner:broken", "{"); localStorage.setItem("ftown:projects:owner", "[]");
  vi.advanceTimersByTime(KEPT_MS - 1); sweepBegun(); expect(page().read(birch)).toEqual(reply("half")); expect(localStorage).toHaveLength(3);
  vi.advanceTimersByTime(1); expect(page().read(birch)).toBeNull();
  vi.resetModules(); await import("./begun-replies"); expect(Object.keys(localStorage)).toEqual(["ftown:projects:owner"]);
});

it("keeps a text when the clock of the device is set back a little", () => {
  page().write(birch, reply("half")); vi.setSystemTime(new Date("2026-12-30T09:59:59.920Z")); sweepBegun(); expect(page().read(birch)).toEqual(reply("half"));
  vi.setSystemTime(new Date("2026-12-30T09:55:00Z")); expect(page().read(birch)).toEqual(reply("half")); vi.setSystemTime(new Date("2026-12-30T09:54:59Z")); expect(page().read(birch)).toBeNull();
});

it("takes a time far in the future as old", () => {
  page().write(birch, reply("half")); vi.setSystemTime(new Date("2026-12-30T09:00:00Z")); expect(page().read(birch)).toBeNull();
});

it("a message to an agent has a store of its own, with the same rules", () => {
  const session = { bridgeId: "birch", sessionId: "s" }, message = { text: "Look at the footer", sent: { id: "id-1", mode: "uncertain" as const } };
  page().writeMessage(session, message); page().write(birch, reply("half"));
  expect(page().readMessage(session)).toEqual(message); expect(page().read(birch)).toEqual(reply("half")); expect(page().questions()).toEqual([birch]);
  for (const other of [{ ...session, bridgeId: "moss" }, { ...session, sessionId: "t" }]) expect(page().readMessage(other)).toBeNull();
  // A page that only knows replies looks at its own prefix alone.
  expect(Object.keys(localStorage).filter(key => key.startsWith("ftown:begun:v1:"))).toHaveLength(1);
  page("other-owner").writeMessage(session, message); clearAccount("owner"); expect(localStorage).toHaveLength(1); expect(page("other-owner").readMessage(session)).toEqual(message);
  page().writeMessage(session, message); at.key = "key-2"; expect(page().readMessage(session)).toBeNull(); page().questions(); expect(localStorage).toHaveLength(1);
  vi.advanceTimersByTime(KEPT_MS); sweepBegun(); expect(localStorage).toHaveLength(0);
});

it("texts of both kinds count together, the oldest goes", () => {
  page().writeMessage({ bridgeId: "birch", sessionId: "s" }, { text: "oldest", sent: null }); vi.advanceTimersByTime(1);
  for (let n = 0; n < 50; n++) { page().write({ ...birch, eventId: `ask-${n}` }, reply(`${n}`)); vi.advanceTimersByTime(1); }
  expect(localStorage).toHaveLength(50); expect(page().readMessage({ bridgeId: "birch", sessionId: "s" })).toBeNull(); expect(page().read({ ...birch, eventId: "ask-0" })).toEqual(reply("0"));
});

it("removes only what this page knows: another tab may have typed on", () => {
  const one = page(), two = page(); one.write(birch, reply("half")); two.read(birch); two.write(birch, reply("half and more"));
  one.write(birch, null); expect(page().read(birch)).toEqual(reply("half and more"));
  two.write(birch, null); expect(localStorage).toHaveLength(0);
});

it("leaves no older text behind when the newer one does not fit", () => {
  const one = page(); one.write(birch, reply("old")); vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  one.write(birch, reply("newer")); expect(localStorage).toHaveLength(0);
});

it("goes on without a storage", () => {
  for (const name of ["getItem", "setItem", "removeItem"] as const) vi.spyOn(Storage.prototype, name).mockImplementation(() => { throw new Error("blocked"); });
  const one = page(); one.write(birch, reply("a")); one.write(birch, null); one.drop(birch); expect(one.read(birch)).toBeNull(); expect(one.questions()).toEqual([]);
});

it("keeps the newest 50 texts, and not more than fit", () => {
  for (let n = 0; n < 55; n++) { page().write({ ...birch, eventId: `ask-${n}` }, reply(`${n}`)); vi.advanceTimersByTime(1); }
  expect(localStorage).toHaveLength(50); expect(page().read({ ...birch, eventId: "ask-4" })).toBeNull(); expect(page().read({ ...birch, eventId: "ask-5" })).toEqual(reply("5"));
  for (let n = 0; n < 5; n++) { page().write({ ...moss, eventId: `long-${n}` }, reply("x".repeat(65_536))); vi.advanceTimersByTime(1); }
  expect(Object.keys(localStorage).reduce((sum, key) => sum + localStorage.getItem(key)!.length, 0)).toBeLessThanOrEqual(262_144);
  expect(page().read({ ...moss, eventId: "long-4" })?.reply).toHaveLength(65_536);
});

const entry = { session: { bridgeId: "birch", id: "s" }, notice: { attentionId: "ask", receivedAt: 1 } };
it("a reply whose answer never came keeps its id over the end of the app, for exactly this text and for a day", async () => {
  const ids: unknown[] = [], silent = async (command: { payload?: unknown }) => { ids.push((command.payload as { replyId?: string }).replyId); return { requestId: "r", success: false }; };
  await expect(queueSessionReply(silent as never, "owner", entry, "yes")).rejects.toThrow("could not confirm");
  // The app is ended: nothing is left in memory nor in sessionStorage.
  sessionStorage.clear(); vi.resetModules(); const later = await import("./session-reply");
  expect(later.unconfirmedReply("owner", entry, "yes")).toBe("same id"); expect(later.unconfirmedReply("owner", entry, "yes!")).toBeNull(); expect(later.unconfirmedReply("owner", entry, "")).toBeNull();
  const again = async (text: string) => { await later.queueSessionReply(silent as never, "owner", entry, text).catch(() => {}); return ids.at(-1); }, first = ids[0];
  expect(first).toBeTruthy(); expect(await again("yes!")).not.toBe(first); expect(await again("yes")).toBe(first);
  sessionStorage.clear(); vi.advanceTimersByTime(KEPT_MS); vi.resetModules(); await import("./begun-replies"); expect(localStorage).toHaveLength(0);
});

it("keeps the reply's id in this tab when the lasting storage is full", async () => {
  const set = Storage.prototype.setItem; vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) { if (this === localStorage) throw new DOMException("full", "QuotaExceededError"); set.call(this, key, value); });
  await queueSessionReply(async () => ({ requestId: "r", success: false }), "owner", entry, "still here").catch(() => {});
  vi.resetModules(); expect((await import("./session-reply")).unconfirmedReply("owner", entry, "still here")).toBe("same id");
});

it("a reply that arrived leaves nothing behind", async () => {
  await queueSessionReply(async command => ({ requestId: command.requestId, success: true, data: { sessionId: "s", status: "queued", messageId: "m", replyId: (command.payload as { replyId: string }).replyId } }), "owner", entry, "yes, go on");
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]); expect(unconfirmedReply("owner", entry, "yes, go on")).toBeNull();
});

it("a text whose question was closed is marked in its place: same age, same end, and it is not asked for again", async () => {
  page().write(birch, reply("half")); vi.advanceTimersByTime(60_000); page().close(birch, "unsent");
  for (let start = 0; start < 2; start++) { sweepBegun(); expect(page().questions()).toEqual([]); expect(page().closed(birch)).toEqual([{ question: birch, how: "unsent", text: "half" }]); }
  expect(localStorage).toHaveLength(1); expect(page().closed({ ...birch, sessionId: "t" })).toEqual([]); expect(page().closed(moss)).toEqual([]); expect(page("other-owner").closed(birch)).toEqual([]);
  vi.advanceTimersByTime(KEPT_MS - 60_001); expect(page().closed(birch)).toHaveLength(1); vi.advanceTimersByTime(1); expect(page().closed(birch)).toEqual([]);
});

it("typing on keeps the mark, an open question takes it away, and the page that wrote the text may still remove it", () => {
  const here = page(); here.write(birch, reply("half")); here.close(birch, "maybe"); here.write(birch, reply("half and more"));
  expect(page().closed(birch)).toEqual([{ question: birch, how: "maybe", text: "half and more" }]);
  here.open(birch); expect(page().closed(birch)).toEqual([]); expect(page().read(birch)).toEqual(reply("half and more")); expect(page().questions()).toEqual([birch]);
  here.close(birch, "unsent"); here.write(birch, null); expect(localStorage).toHaveLength(0);
});

it("a choice without a word is nothing to give back", () => {
  page().write(birch, { reply: " ", answer: { question: "q", entries: [{ selected: [1] }] } }); page().close(birch, "unsent"); expect(localStorage).toHaveLength(0);
  page().close(birch, "unsent"); expect(localStorage).toHaveLength(0);
});

it("a marked text goes with the account, the computer and its key", () => {
  const marked = () => { page().write(birch, reply("half")); page().close(birch, "unsent"); };
  marked(); clearAccount("owner"); expect(localStorage).toHaveLength(0);
  marked(); at.key = "key-2"; expect(page().closed(birch)).toEqual([]); page().questions(); expect(localStorage).toHaveLength(0);
  at.permissions = []; expect(page().closed(birch)).toEqual([]);
});
