// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useProjectGroups } from "@/hooks/dashboard/useProjectGroups";
import { useSessions } from "@/hooks/useSessions";
import type { BridgeRpc } from "@/hooks/useBridgeRpc";
import { NO_ANSWER_IN_TIME } from "@/lib/command-failure";
import type { MessageClient } from "@/lib/message-client";
import type { Command, CommandResponse, Session } from "@/types";

const agent = (id: string, more: Partial<Session> = {}): Session => ({ id, name: id, bridgeId: "oak", command: "claude", status: "running", createdAt: "2026-01-01", updatedAt: "2026-01-01T00:00:00.000Z", projectName: "Old", ...more }) as Session;

/** The page's real list and projects. The computer carries a command out only when the test says so, in any order. */
function page(...agents: Session[]) {
  const kept = new Map(agents.map(session => [session.id, session])), way: { command: Command; answer: (response: CommandResponse) => void; lose: (error: Error) => void }[] = [], sent: string[] = [];
  let hear = (_data: unknown) => {}, clock = 1;
  const client = { getSubscription: () => null, removeSubscription: () => {}, newSubscription: () => ({ on: (event: string, listen: typeof hear) => { if (event === "publication") hear = listen; }, subscribe: () => {}, unsubscribe: () => {}, removeAllListeners: () => {} }) } as unknown as MessageClient;
  const words = ({ type, payload }: Command) => {
    const p = payload as unknown as Record<string, unknown>;
    return [type.replace(/_session.*/, "").replace("update", "under"), p.sessionId, p.name ?? p.parentSessionId ?? p.projectName ?? (type === "update_session_parent" ? "nobody" : undefined), p.detach && "detached"].filter(Boolean).join(" ");
  };
  const rpc = { publishCommand: () => {}, onResponse: () => () => {}, onSubscribed: () => () => {}, sendCommand: (command: Command) => new Promise<CommandResponse>((answer, lose) => { sent.push(words(command)); way.push({ command, answer, lose }); }) } as unknown as BridgeRpc;
  const view = renderHook(({ user }) => { const list = useSessions(client, user, rpc); return { list, groups: useProjectGroups({ sessions: list.sessions, onMoveSessionToProject: list.moveSessionToProject }) }; }, { initialProps: { user: "user" } });
  const report = (id: string, more: Partial<Session> = {}) => { const next = { ...kept.get(id)!, ...more, updatedAt: new Date(Date.UTC(2026, 0, 2, 0, 0, clock++)).toISOString() }; kept.set(id, next); return next; };
  const say = (session: Session) => act(async () => { hear({ data: { type: "session_update", session } }); });
  /** Carries out the command that has this place among those still on the way. */
  const arrive = (place = 0, how: "answer" | "unreported" | "lost" | "refused" | "unsent" | "in time" | "elsewhere" | "overtaken" = "answer") => act(async () => {
    const [{ command, answer, lose }] = way.splice(place, 1), p = command.payload as unknown as { sessionId: string; name: string; parentSessionId: string | null; projectName: string | null; detach?: boolean };
    if (how === "refused") return answer({ requestId: command.requestId, success: false, error: "Not allowed." });
    if (how === "unsent") return lose(Object.assign(new Error("x"), { code: "unsent" }));
    if (how === "in time") return lose(new Error(NO_ANSWER_IN_TIME));
    if (how === "elsewhere") p.projectName = "Elsewhere";
    const parent = kept.get(p.parentSessionId ?? ""), leaves = command.type === "update_session_parent" ? parent?.id : p.detach ? undefined : kept.get(p.sessionId)!.parentSessionId;
    // As the real computer: an agent that has agents keeps its place, and nobody stands under an agent that has a manager.
    if (leaves !== kept.get(p.sessionId)!.parentSessionId && ([...kept.values()].some(row => row.parentSessionId === p.sessionId) || parent?.parentSessionId)) return answer({ requestId: command.requestId, success: false, error: "Not possible." });
    const next = report(p.sessionId, command.type === "rename_session" ? { name: p.name } : command.type === "stop_session" ? { status: "completed" } : command.type === "retry_session" ? { status: "running" }
      : command.type === "update_session_parent" ? { parentSessionId: parent?.id, parentBridgeId: parent?.bridgeId, ...(parent && { projectName: parent.projectName }) }
        : { projectName: p.projectName ?? undefined, ...(p.detach && { parentSessionId: undefined, parentBridgeId: undefined }) });
    if (how === "overtaken") hear({ data: { type: "session_update", session: report(p.sessionId, { status: "error" }) } });
    else if (how !== "unreported") hear({ data: { type: "session_update", session: next } });
    if (how === "lost") lose(Object.assign(new Error("x"), { code: "outcome_unknown" })); else answer({ requestId: command.requestId, success: true, data: { session: next } });
  });
  const errors: string[] = [], shown = (id: string) => view.result.current.list.sessions.find(session => session.id === id)!;
  const run = (work: () => unknown) => act(async () => { void Promise.resolve(work()).catch((error: Error) => { errors.push(error.message); }); });
  return { sent, way, arrive, say, report, errors, shown, view, computer: (id: string) => kept.get(id)!, words: () => view.result.current.list.actionError, waits: (id: string) => view.result.current.list.waitsForStop.has(id),
    add: (session: Session) => { kept.set(session.id, session); return say(session); },
    rename: (id: string, name: string) => run(() => view.result.current.list.renameSession(id, name)), stop: (id: string) => run(() => view.result.current.list.stopSession(id)), rerun: (id: string) => run(() => view.result.current.list.retrySession(id)),
    under: (id: string, manager: string | null) => run(() => view.result.current.list.setSessionParent(id, manager)), to: (id: string, project: string) => run(() => view.result.current.groups.moveToProject(shown(id), project)),
    remove: (id: string) => run(() => view.result.current.list.removeSession(id)), projects: (...names: string[]) => act(async () => { for (const name of names) await view.result.current.groups.createProject(name, "", false); }),
    ready: async () => { for (const session of agents.toReversed()) await say(session); /* The newest stands first. */ } };
}
/** Everything that is on the way arrives, the newest first: as wrong as it can be. */
const settle = async ({ way, arrive }: ReturnType<typeof page>) => { while (way.length) await arrive(way.length - 1); };
const start = async (...agents: Session[]) => { const p = page(...agents); await p.ready(); await p.projects("A", "B"); return p; };
const tree = () => [agent("M"), ...["w1", "w2", "w3"].map(id => agent(id, { parentSessionId: "M", parentBridgeId: "oak" }))];

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("renamed three times quickly: one command on the way, then only the last name", async () => {
  const p = await start(agent("Fig"));
  await p.rename("Fig", "one"); await p.rename("Fig", "two"); await p.rename("Fig", "three");
  expect(p.sent).toEqual(["rename Fig one"]); expect(p.shown("Fig").name).toBe("three");
  await p.arrive(); expect(p.sent).toEqual(["rename Fig one", "rename Fig three"]); expect(p.shown("Fig").name).toBe("three");
  // A report about something else in between changes the rest of the row, but not the name.
  await p.say(p.report("Fig", { status: "completed" })); expect(p.shown("Fig")).toMatchObject({ name: "three", status: "completed" });
  await p.arrive(0, "unreported"); expect(p.computer("Fig").name).toBe("three"); expect(p.shown("Fig").name).toBe("three"); expect(p.way).toEqual([]); expect(p.words()).toBe("");
});
it("a name that is refused, not sent or not answered: the page shows what the computer has, with words", async () => {
  const p = await start(agent("Fig"));
  await p.rename("Fig", "new"); await p.arrive(0, "refused"); expect(p.shown("Fig").name).toBe("Fig"); expect(p.words()).toBe("“Fig” could not be renamed. Not allowed.");
  await p.rename("Fig", "new"); expect(p.words()).toBe(""); await p.arrive(0, "unsent"); expect(p.words()).toBe("“Fig” could not be renamed. Not sent: this computer is not connected. Try again when it is.");
  // Without an answer the last wish is sent, even if it is the same as before.
  await p.rename("Fig", "new"); await p.rename("Fig", "other"); await p.rename("Fig", "new"); await p.arrive(0, "lost"); expect(p.sent.slice(-2)).toEqual(["rename Fig new", "rename Fig new"]); expect(p.words()).toBe("");
  await p.arrive(0, "lost"); expect(p.way).toEqual([]); expect(p.shown("Fig").name).toBe("new"); expect(p.words()).toContain("could not be renamed");
  await act(async () => p.view.result.current.list.clearActionError()); expect(p.words()).toBe("");
});
it("Stop goes at once, whatever else is not answered, and a second one is not sent", async () => {
  const p = await start(...tree()); await p.rename("M", "new"); await p.to("M", "A");
  await p.stop("M"); await p.stop("w3"); expect(p.sent).toEqual(["rename M new", "move w1 A", "stop M", "stop w3"]);
  await p.stop("M"); expect(p.sent).toHaveLength(4);
  await p.arrive(2, "refused"); expect(p.words()).toBe("“new” could not be stopped. Not allowed."); await p.stop("M"); expect(p.sent.at(-1)).toBe("stop M"); expect(p.sent).toHaveLength(5);
});
it("Rerun waits for an unanswered Stop, says so, and is not sent twice", async () => {
  const p = await start(agent("Fig")); await p.stop("Fig"); await p.say(p.report("Fig", { status: "completed" }));
  expect(p.waits("Fig")).toBe(false); await p.rerun("Fig"); await p.rerun("Fig"); expect(p.sent).toEqual(["stop Fig"]); expect(p.waits("Fig")).toBe(true);
  await p.arrive(); expect(p.sent).toEqual(["stop Fig", "retry Fig"]); expect(p.waits("Fig")).toBe(false); await p.rerun("Fig"); expect(p.sent).toHaveLength(2);
  await p.arrive(0, "refused"); expect(p.words()).toBe("“Fig” could not be started again. Not allowed.");
  // Also after a Stop that nobody answered.
  await p.stop("Fig"); await p.rerun("Fig"); await p.arrive(0, "lost"); expect(p.sent.at(-1)).toBe("retry Fig");
});
it("under one manager, then under another: the last one counts and is shown at once", async () => {
  const p = await start(agent("Fig"), agent("X"), agent("Y", { projectName: "Other" }));
  await p.under("Fig", "X"); expect(p.shown("Fig").parentSessionId).toBe("X"); await p.under("Fig", "Y"); expect(p.shown("Fig")).toMatchObject({ parentSessionId: "Y", projectName: "Other" }); expect(p.sent).toEqual(["under Fig X"]);
  await p.arrive(); expect(p.shown("Fig").parentSessionId).toBe("Y"); await p.arrive(0, "unreported"); expect(p.computer("Fig").parentSessionId).toBe("Y"); expect(p.shown("Fig").parentSessionId).toBe("Y");
  await p.under("Fig", null); expect(p.shown("Fig").parentSessionId).toBeUndefined(); await p.arrive(0, "refused"); expect(p.shown("Fig").parentSessionId).toBe("Y"); expect(p.errors).toEqual(["Not allowed."]);
});
for (const first of ["answer", "refused", "lost"] as const) it(`under a manager and then to a project, and the other way round, when the first is: ${first}`, async () => {
  const p = await start(agent("Fig"), agent("X"));
  await p.under("Fig", "X"); await p.to("Fig", "A"); expect(p.shown("Fig")).toMatchObject({ projectName: "A" }); expect(p.shown("Fig").parentSessionId).toBeUndefined();
  await p.arrive(0, first); expect(p.sent).toEqual(["under Fig X", "move Fig A detached"]); await settle(p); expect(p.computer("Fig")).toMatchObject({ projectName: "A", parentSessionId: undefined });
  await p.to("Fig", "B"); await p.under("Fig", "X"); expect(p.shown("Fig")).toMatchObject({ projectName: "Old", parentSessionId: "X" }); await p.arrive(0, first); await settle(p);
  expect(p.computer("Fig")).toMatchObject({ projectName: "Old", parentSessionId: "X" }); expect(p.shown("Fig")).toMatchObject({ projectName: "Old", parentSessionId: "X" }); expect(p.errors).toEqual([]);
});
it("a manager with its agents to one project and at once to another: all of them end in the last one", async () => {
  const p = await start(...tree()); await p.to("M", "A"); await p.arrive(); expect(p.sent).toEqual(["move w1 A", "move w2 A"]);
  await p.to("M", "B"); for (const id of ["M", "w1", "w2", "w3"]) expect(p.shown(id).projectName).toBe("B"); expect(p.way).toHaveLength(1);
  // One more joins while they move.
  await p.add(agent("w4", { parentSessionId: "M", parentBridgeId: "oak" })); while (p.way.length) { expect(p.way).toHaveLength(1); await p.arrive(); }
  expect(p.sent.slice(2)).toEqual(["move w4 B", "move w1 B", "move w2 B", "move w3 B", "move M B"]); expect(["M", "w1", "w2", "w3", "w4"].map(id => p.computer(id).projectName)).toEqual(Array(5).fill("B")); expect(p.errors).toEqual([]);
});
it("back to where they came from: also the one whose answer got lost is moved back", async () => {
  const p = await start(...tree()); await p.to("M", "A"); await p.arrive(0, "answer"); await p.to("M", "Old"); const { command } = p.way[0]; expect(command.payload).toMatchObject({ sessionId: "w2", projectName: "A" });
  // The computer has moved it, but neither its answer nor its report came.
  await act(async () => { p.report("w2", { projectName: "A" }); p.way.splice(0, 1)[0].lose(Object.assign(new Error("x"), { code: "outcome_unknown" })); });
  await settle(p); expect(["M", "w1", "w2", "w3"].map(id => p.computer(id).projectName)).toEqual(Array(4).fill("Old"));
});
it("one of a tree is refused: the rest stays, with words that say how many have moved", async () => {
  const p = await start(...tree()); await p.to("M", "A"); await p.arrive(); await p.arrive(); await p.arrive(0, "refused");
  expect(p.way).toEqual([]); expect(p.errors).toEqual(["2 of 4 agents were moved to A. Not allowed."]); expect(["M", "w1", "w2", "w3"].map(id => p.shown(id).projectName)).toEqual(["Old", "A", "A", "Old"]);
});
it("trees overlap, so one move at a time on the whole page; other agents' names and Stop do not wait", async () => {
  const p = await start(...tree(), agent("Y", { projectName: "Other" })); await p.to("M", "A"); await p.under("w2", "Y"); await p.rename("Y", "new"); await p.rename("w2", "too");
  expect(p.sent).toEqual(["move w1 A", "rename Y new", "rename w2 too"]); expect(p.shown("w2")).toMatchObject({ parentSessionId: "Y", projectName: "Other" });
  await p.arrive(1); await p.arrive(1); while (p.way.length) { expect(p.way).toHaveLength(1); await p.arrive(); }
  expect(p.sent.slice(3)).toEqual(["move w2 A", "move w3 A", "move M A", "under w2 Y"]); expect(p.computer("w2")).toMatchObject({ parentSessionId: "Y", projectName: "Other" });
});
it("both wishes are refused: only the last press says so, and the next agent's turn still comes", async () => {
  const p = await start(agent("Fig"), agent("Plum"), agent("X"), agent("Y")); await p.under("Fig", "X"); await p.under("Fig", "Y"); await p.under("Plum", "X");
  await p.arrive(0, "refused"); expect(p.errors).toEqual([]); await p.arrive(0, "refused"); expect(p.errors).toEqual(["Not allowed."]);
  expect(p.sent.at(-1)).toBe("under Plum X"); await p.arrive(); expect(p.computer("Plum").parentSessionId).toBe("X");
});
it("an agent that joins the tree while it moves goes along, one that has left it does not", async () => {
  const p = await start(...tree()); await p.to("M", "A"); await p.add(agent("w4", { parentSessionId: "M", parentBridgeId: "oak" })); await p.say(p.report("w3", { parentSessionId: undefined, parentBridgeId: undefined }));
  while (p.way.length) await p.arrive(); expect(["M", "w1", "w2", "w3", "w4"].map(id => p.computer(id).projectName)).toEqual(["A", "A", "A", "Old", "A"]);
});
const led = () => [agent("Boss"), agent("Fig", { parentSessionId: "Boss", parentBridgeId: "oak" }), agent("Z")];
for (const first of ["answer", "refused", "lost"] as const) it(`out from under the manager to one project and at once to another, the first is: ${first}`, async () => {
  const p = await start(...led()); await p.to("Fig", "A"); await p.to("Fig", "B"); expect(p.shown("Fig").parentSessionId).toBeUndefined(); await p.arrive(0, first); expect(p.shown("Fig")).toMatchObject({ projectName: "B", parentSessionId: undefined });
  await settle(p); expect(p.computer("Fig")).toMatchObject({ projectName: "B", parentSessionId: undefined }); expect(p.sent).toEqual(["move Fig A detached", "move Fig B detached"]);
});
for (const way of ["dropped", "nobody"] as const) it(`out from under the manager while another move is on the way, then to a project: ${way}`, async () => {
  const p = await start(...led()); await p.to("Z", "A"); await (way === "nobody" ? p.under("Fig", null) : p.to("Fig", "A")); await p.to("Fig", "B"); expect(p.shown("Fig").parentSessionId).toBeUndefined();
  await settle(p); expect(p.sent).toEqual(["move Z A", "move Fig B detached"]); expect(p.computer("Fig")).toMatchObject({ projectName: "B", parentSessionId: undefined });
});
it("a project of the same name with another id is another project", async () => {
  const p = await start(...tree().map(row => ({ ...row, projectId: "old" }))); await act(async () => { void p.view.result.current.list.moveSessionToProject(p.shown("w1"), "Old", false, "new").catch(() => {}); });
  expect(p.way.map(({ command }) => command.payload)).toEqual([expect.objectContaining({ sessionId: "w1", projectId: "new" })]);
});
it("a second Stop or Rerun without an answer to the first says that the computer has not answered yet", async () => {
  const p = await start(agent("Fig")); await p.stop("Fig"); expect(p.words()).toBe(""); await p.stop("Fig"); expect(p.words()).toBe("“Fig” was told to stop. Its computer has not answered yet."); await p.arrive(); expect(p.words()).toBe("");
  await p.rerun("Fig"); await p.rerun("Fig"); expect(p.words()).toBe("“Fig” was told to start again. Its computer has not answered yet."); await p.arrive(); expect(p.words()).toBe(""); expect(p.sent).toHaveLength(2);
});
it("a manager on another computer is named with its computer", async () => {
  const p = await start(agent("Fig"), agent("Boss", { bridgeId: "elm" })); await p.under("Fig", "Boss"); expect(p.shown("Fig")).toMatchObject({ parentSessionId: "Boss", parentBridgeId: "elm" });
  expect(p.way[0].command.payload).toEqual({ sessionId: "Fig", bridgeId: "oak", parentSessionId: "Boss", parentBridgeId: "elm" }); await p.arrive(); expect(p.computer("Fig")).toMatchObject({ parentSessionId: "Boss", parentBridgeId: "elm" });
});
it("a Rerun that waits for Stop is not sent for the next account, and its words and sign are gone", async () => {
  const p = await start(agent("Fig")); await p.stop("Fig"); await p.rerun("Fig"); await p.rerun("Fig"); expect(p.waits("Fig")).toBe(true); expect(p.words()).not.toBe("");
  await act(async () => p.view.rerender({ user: "other" })); await p.add(agent("Fig")); expect(p.shown("Fig")).toBeDefined(); expect(p.waits("Fig")).toBe(false); expect(p.words()).toBe("");
  await p.arrive(); expect(p.sent).toHaveLength(1); expect(p.way).toEqual([]); expect(p.waits("Fig")).toBe(false); expect(p.words()).toBe("");
});
it("a computer that answers with another project than the wanted one has not done it", async () => {
  const p = await start(agent("Fig")); await p.to("Fig", "A"); await p.arrive(0, "elsewhere"); expect(p.errors).toEqual(["Computer returned an invalid project assignment"]); expect(p.shown("Fig").projectName).toBe("Elsewhere");
});
it("an answer that is older than the last report does not bring the old row back", async () => {
  const p = await start(agent("Fig")); await p.rename("Fig", "new"); await p.arrive(0, "overtaken"); expect(p.shown("Fig")).toMatchObject({ name: "new", status: "error" });
});
it("no answer in time says so", async () => {
  const p = await start(agent("Fig")); await p.stop("Fig"); await p.arrive(0, "in time"); expect(p.words()).toBe(`“Fig” could not be stopped. ${NO_ANSWER_IN_TIME}`);
});
it("what waits for an agent that is removed is not sent, and holds nobody up", async () => {
  const p = await start(agent("Fig"), agent("X"), agent("Plum")); await p.rename("Fig", "one"); await p.rename("Fig", "two"); await p.under("Plum", "X"); await p.to("Fig", "A"); await p.rename("X", "new");
  await p.remove("Fig"); expect(p.sent.at(-1)).toBe("remove Fig"); await p.arrive(); await p.arrive(); expect(p.sent).toEqual(["rename Fig one", "under Plum X", "rename X new", "remove Fig"]);
  await p.to("Plum", "B"); expect(p.sent.at(-1)).toBe("move Plum B detached"); expect(p.words()).toBe("");
});
