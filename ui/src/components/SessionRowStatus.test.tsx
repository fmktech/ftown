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
