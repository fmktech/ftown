import { expect, it } from "vitest";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import { parseSessionBlock, type Session } from "@/types";
import { blockLabel, blockText } from "@/components/SessionBlockBadge";
import { sessionRowStatus } from "@/components/SessionRowStatus";
import { computerSessions } from "./computer-sessions";

const session = (id: string, extra: Partial<Session> = {}) => ({ id, bridgeId: "a", status: "running", ...extra }) as Session;
const notice = (extra = {}) => ({ activity: "idle", attention: { type: "agent_needs_input", title: "Q", message: "", receivedAt: 1, ...extra } }) as unknown as SessionActivity;

it("counts what runs on each computer and puts sessions that need the user first", () => {
  const list = computerSessions([session("quiet"), session("asks"), session("limit", { block: { reason: "usage_limit" } as Session["block"] }), session("crashed", { status: "error" }),
    session("failed", { status: "completed", card: { state: "failed", headline: "x" } as Session["card"] }), session("done", { status: "completed" }),
    session("starting", { status: "pending" }), session("lost", { status: "disconnected" }), session("elsewhere", { bridgeId: "b" })],
  new Map([["asks", notice()], ["quiet", notice({ route: "parent" })]]));
  expect(list.get("a")!.map(entry => [entry.session.id, entry.needsYou])).toEqual([["asks", true], ["limit", true], ["crashed", true], ["failed", true], ["quiet", false], ["starting", false]]);
  expect(list.get("b")).toHaveLength(1);
  expect(list.get("c")).toBeUndefined();
});

const crashed = { reason: "crashed", screenTail: "", detectedAt: "2026-01-01T00:00:00Z", transitionKey: "crashed||error" };
it.each<[string, unknown, string]>([
  ["a full disk", { failed: true, why: "disk_full" }, "could not start: the disk is full"],
  ["a missing tmux", { failed: true, why: "no_tmux" }, "could not start: tmux is missing"],
  ["no permission", { failed: true, why: "no_permission" }, "could not start: no permission"],
  ["a missing folder", { failed: true, why: "folder_missing" }, "could not start: the project folder is missing"],
  ["an unknown reason", { failed: true }, "could not start"],
  ["a reason of a newer computer", { failed: true, why: "toString" }, "could not start"],
  ["a computer that says nothing about it", undefined, "crashed"],
  ["something else in its place", "yes", "crashed"], ["nothing in its place", null, "crashed"], ["no failure", { failed: false }, "crashed"],
])("says why an agent could not start: %s", (_name, start, text) => {
  const block = parseSessionBlock({ ...crashed, start })!, short = text.split(":")[0];
  expect([blockText(block), blockLabel(block)]).toEqual([text, short]);
  expect(computerSessions([session("a", { status: "error", block })], new Map()).get("a")![0].note).toBe(text);
  expect(sessionRowStatus(session("a", { status: "error", block })).text.toLowerCase()).toBe(short);
});
