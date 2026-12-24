import { describe, expect, it } from "vitest";
import type { Session } from "@/types";
import type { ManualInputNotice } from "@/lib/hook-events";
import type { InboxEntry } from "./SessionInbox";
import {
  attentionLinkTarget,
  childSessionPrompts,
  mergeChildAttentionItems,
  parseAttentionDeepLink,
  resolveAttentionTarget,
} from "./child-attention";

const prompt = {
  channel: "mail" as const,
  questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: false, allowText: true }],
};

function session(id: string, extra: Partial<Session> = {}): Session {
  return { id, bridgeId: "bridge", name: id, status: "running", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra };
}

function notice(extra: Partial<ManualInputNotice> = {}): ManualInputNotice {
  return { type: "agent_needs_input", title: "Question", message: "Which?", receivedAt: 1_000, attentionId: "evt", attentionSequence: 1, prompt, ...extra };
}

function entry(id: string, extra: Partial<ManualInputNotice> = {}, sessionExtra: Partial<Session> = {}): InboxEntry {
  return { session: session(id, sessionExtra), notice: notice({ attentionId: `evt-${id}`, ...extra }), bridgeName: "bridge" };
}

describe("mergeChildAttentionItems", () => {
  const child = session("child", { name: "Child", parentSessionId: "boss" });
  const other = session("other", { name: "Other" });
  const boss = session("boss", { name: "Boss" });
  const sessionsById = new Map([[child.id, child], [other.id, other], [boss.id, boss]]);

  it("keeps live child items, adds other open snapshot items, and drops resolved or foreign ones", () => {
    const live = entry("child", { receivedAt: Date.parse("2026-01-02T00:00:00.000Z"), route: "parent", routedTo: "boss" }, { name: "Child", parentSessionId: "boss" });
    const items = mergeChildAttentionItems({
      childIds: new Set(["child"]),
      liveEntries: [live, entry("other", { receivedAt: 9_000 })],
      sessionsById,
      excludeIds: new Set(["gone"]),
      snapshotAttention: [
        { sessionId: "child", event: { id: live.notice.attentionId!, title: "dup", resolvedAt: undefined } },
        { sessionId: "child", event: { id: "older", title: "Older", message: "still open", createdAt: "2026-01-01T00:00:00.000Z", route: "human", type: "agent_needs_input" } },
        { sessionId: "child", event: { id: "routed", title: "Routed", createdAt: "2025-12-01T00:00:00.000Z", route: "parent", routedTo: "boss", type: "agent_needs_input" } },
        { sessionId: "child", event: { id: "done", title: "Done", resolvedAt: "2026-01-01T00:01:00.000Z" } },
        { sessionId: "child", event: { id: "gone", title: "Hidden", createdAt: "2026-01-01T00:02:00.000Z" } },
        { sessionId: "other", event: { id: "foreign", title: "Nope" } },
        { sessionId: "child", event: { id: "noise", title: "Noise", type: "status" } },
      ],
    });
    expect(items.map(item => item.eventId)).toEqual([live.notice.attentionId, "older", "routed"]);
    expect(items[0].entry).toBe(live);
    expect(items[1].entry.notice.route).toBe("human");
    expect(items[1].entry.session.name).toBe("Child");
    expect(items[2].entry.parentName).toBe("Boss");
  });
});

describe("childSessionPrompts", () => {
  const live = (extra: Partial<ManualInputNotice>): InboxEntry => entry("child", { attentionId: undefined, attentionSequence: undefined, prompt: undefined, type: "permission_prompt", title: "Allow?", ...extra });
  const prompts = (liveEntries: InboxEntry[], events: Array<Record<string, unknown>> = []) => childSessionPrompts({ childIds: new Set(["child"]), liveEntries, snapshotAttention: events.map(event => ({ sessionId: "child", event: { id: "p", title: "Allow?", ...event } })) });

  it("counts a live notice the board lists once, and never takes another kind of item for it", () => {
    expect(prompts([live({})], [{ type: "permission_prompt" }]).map(item => item.id)).toEqual(["p"]);
    expect(prompts([live({})], [{ type: "agent_needs_input" }]).map(item => item.id)).toEqual(["live:child"]);
  });

  it("drops resolved prompts, questions the pane can open, and sessions that are not children", () => {
    expect(prompts([], [{ type: "permission_prompt", resolvedAt: "2026-01-01T00:00:00.000Z" }])).toEqual([]);
    expect(prompts([live({ attentionId: "x" })], [{ type: "agent_needs_input" }])).toEqual([]);
    expect(prompts([{ ...live({}), session: session("stranger") }])).toEqual([]);
  });

  it("marks what waits with the manager, until the manager passes it on", () => {
    expect(prompts([live({ route: "parent" })])[0].withManager).toBe(true);
    expect(prompts([], [{ type: "permission_prompt", route: "parent" }])[0].withManager).toBe(true);
    expect(prompts([live({ route: "parent", escalatedAt: "2026-01-01T00:00:00.000Z" })])[0].withManager).toBe(false);
    expect(prompts([], [{ type: "permission_prompt", route: "parent", escalatedAt: "2026-01-01T00:00:00.000Z" }])[0].withManager).toBe(false);
  });
});

describe("attention deep links", () => {
  const boss = session("boss", { name: "Boss" });
  const child = session("child", { name: "Child", parentSessionId: "boss" });
  const solo = session("solo", { name: "Solo" });
  const sessions = [boss, child, solo];

  it("parses a session and attention id and rejects anything else", () => {
    expect(parseAttentionDeepLink("?session=boss&attention=evt-1")).toEqual({ sessionId: "boss", attentionId: "evt-1" });
    expect(parseAttentionDeepLink("session=ok_1&attention=ab-c")).toEqual({ sessionId: "ok_1", attentionId: "ab-c" });
    expect(parseAttentionDeepLink("?session=../x&attention=has space")).toEqual({ sessionId: null, attentionId: null });
    expect(parseAttentionDeepLink("?attention=")).toEqual({ sessionId: null, attentionId: null });
  });

  it("opens a child's item on its parent and a solo item on itself", () => {
    const childEntry = entry("child", {}, { name: "Child", parentSessionId: "boss" });
    const soloEntry = entry("solo", {}, { name: "Solo" });
    expect(resolveAttentionTarget({ attentionId: childEntry.notice.attentionId!, entries: [childEntry, soloEntry], sessions })).toEqual({
      selectSessionId: "boss", entry: childEntry, viaParent: true,
    });
    expect(resolveAttentionTarget({ attentionId: soloEntry.notice.attentionId!, entries: [childEntry, soloEntry], sessions })).toEqual({
      selectSessionId: "solo", entry: soloEntry, viaParent: false,
    });
    expect(resolveAttentionTarget({ attentionId: "missing", entries: [childEntry], sessions })).toBeNull();
  });

  it("uses the session hint when the item is not in the live inbox", () => {
    expect(attentionLinkTarget({ attentionId: "older", sessionHint: "child", entries: [], sessions })).toEqual({ selectSessionId: "boss", viaParent: true });
    expect(attentionLinkTarget({ attentionId: "older", sessionHint: "boss", entries: [], sessions })).toEqual({ selectSessionId: "boss", viaParent: true });
    expect(attentionLinkTarget({ attentionId: "older", sessionHint: "solo", entries: [], sessions })).toEqual({ selectSessionId: "solo", viaParent: false });
    expect(attentionLinkTarget({ attentionId: "older", sessionHint: null, entries: [], sessions })).toBeNull();
    expect(attentionLinkTarget({ attentionId: "older", sessionHint: "missing", entries: [], sessions })).toBeNull();
  });
});
