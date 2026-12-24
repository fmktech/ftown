import { expect, it } from "vitest";
import type { SessionActivity } from "@/hooks/useAllSessionEvents";
import type { Session } from "@/types";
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
