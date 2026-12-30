// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session, SessionCard } from "@/types";
import { SessionRowStatus, sessionRowStatus } from "./SessionRowStatus";

afterEach(cleanup);
const at = "2026-01-01T10:00:00Z";
const session = (extra: Partial<Session>): Session => ({ id: "s", name: "S", bridgeId: "b", shellType: "claude", status: "running", createdAt: at, updatedAt: at, ...extra });
const card = (extra: Partial<SessionCard>) => ({ state: "working", headline: "", updatedAt: at, ...extra }) as SessionCard;
const block = { reason: "usage_limit", detectedAt: at } as unknown as Session["block"];

const cases: [string, Session, SessionActivity["activity"] | undefined, string][] = [
  ["completed", session({ status: "completed" }), undefined, "Completed"],
  ["error", session({ status: "error" }), undefined, "Error"],
  ["pending", session({ status: "pending" }), undefined, "Pending"],
  ["idle", session({}), "idle", "Idle"],
  ["working", session({}), "thinking", "Thinking"],
  ["idle with a card", session({ card: card({ headline: "Fix the login" }) }), "idle", "Idle · Fix the login"],
  ["limit without a reset time", session({ block }), "idle", "Blocked: usage limit"],
  ["a start that failed", session({ status: "error", block: { ...block!, reason: "crashed", start: { failed: true, why: "disk_full" } } }), undefined, "Blocked: could not start: the disk is full"],
  ["disconnected with a card", session({ status: "disconnected", card: card({ state: "waiting_review", headline: "Ready for review" }) }), undefined, "Disconnected · Ready for review"],
  ["card without a headline", session({ card: card({ state: "waiting_review" }) }), "idle", "Review"],
];

describe("a row gives its state once, to a screen reader and as a tooltip", () => {
  it.each(cases)("%s", (_name, row, activity, spoken) => {
    const { container } = render(<SessionRowStatus status={sessionRowStatus(row, activity ? { activity } : undefined)} progress={row.card} />);
    const said: string[] = [];
    const walk = (node: Node) => {
      if (node instanceof Element) {
        if (node.getAttribute("aria-hidden") === "true") return;
        const label = node.getAttribute("aria-label");
        if (label) { said.push(label); return; }
      } else if (node.textContent) said.push(node.textContent);
      node.childNodes.forEach(walk);
    };
    walk(container);
    expect(said.join(" | ").toLowerCase()).toContain(spoken.toLowerCase());
    expect(said).toHaveLength(1);
    expect(container.querySelectorAll("[title]")).toHaveLength(1);
  });
});

const attention = { type: "ask_user", title: "Which database?", message: "", receivedAt: 1 } as unknown as SessionActivity["attention"];
const offline = { bridgeId: "b" } as unknown as Parameters<typeof sessionRowStatus>[2];

describe("the most urgent state wins", () => {
  it("shows an open question before a limit", () => {
    expect(sessionRowStatus(session({ block }), { activity: "idle", attention })).toMatchObject({ text: "Which database?", waits: true });
  });
  it("shows an offline computer before a limit and before a question", () => {
    const status = sessionRowStatus(session({ block }), { activity: "idle", attention }, offline);
    expect(status.text).toBe("");
    expect(status.waits).toBeFalsy();
  });
  it("shows a limit before an error", () => {
    expect(sessionRowStatus(session({ status: "error", block })).text).toBe("Usage limit");
  });
});

describe("the coloured edge marks a session that waits for the user", () => {
  const human = card({ state: "blocked", headline: "Need a decision", blockedOn: { kind: "human", text: "Which one?" } });
  it.each<[string, Session, SessionActivity["activity"] | undefined, boolean]>([
    ["error", session({ status: "error" }), undefined, true],
    ["failed card", session({ card: card({ state: "failed", headline: "Disk full" }) }), "idle", true],
    ["card blocked on a human", session({ card: human }), "idle", true],
    ["card blocked on a human, but working", session({ card: human }), "thinking", false],
    ["card blocked on something else", session({ card: card({ state: "blocked", headline: "Waiting for CI", blockedOn: { kind: "external", text: "CI" } } as Partial<SessionCard>) }), "idle", false],
    ["ready for review", session({ card: card({ state: "waiting_review" }) }), "idle", false],
  ])("%s", (_name, row, activity, waits) => {
    expect(!!sessionRowStatus(row, activity ? { activity } : undefined).waits).toBe(waits);
  });
});
