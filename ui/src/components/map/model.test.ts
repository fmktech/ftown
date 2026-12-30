import { describe, expect, it } from "vitest";
import { demoInput, largeDemo, smallDemo } from "./demo";
import { buildMapModel, keepColors } from "./model";

const small = (unfolded: string[] = []) => buildMapModel(demoInput(smallDemo(), unfolded));
const notes = (model: ReturnType<typeof small>, id: string) => model.tiles.get(id)!.notes.map(note => [note.kind, note.sessionId]);

describe("folded managers", () => {
  it("does not end in a circle when two agents of a hidden project name each other as manager", () => {
    const input = demoInput(smallDemo()), sessions = input.sessions.map(session => session.id === "k0" ? { ...session, parentSessionId: "k1" } : session);
    expect(buildMapModel({ ...input, sessions, projects: input.projects.filter(project => project.name !== "Kiosk") }).tileOf("k0")?.name).toBe("Kiosk lead");
  });
  it("does not take an agent of another computer with the same id for the manager", () => {
    const input = demoInput(smallDemo()), sessions = input.sessions.map(session => session.id === "k1" ? { ...session, parentBridgeId: "another-computer" } : session);
    expect(buildMapModel({ ...input, sessions }).tiles.get("k0")!.children).not.toContain("k1");
  });
  it("shows only the manager, with the notes of its workers on it", () => {
    const model = small();
    expect([...model.tiles.keys()]).toEqual(["l0", "k0", "t1", "t2", "t3"]);
    expect(notes(model, "k0")).toEqual([["question", "k1"], ["stuck", "k2"], ["finished", "k3"]]);
    expect(model.seenAt("k1")).toBe("k0");
    expect(model.tiles.get("k0")!.below).toEqual([{ state: "asks", count: 1 }, { state: "stuck", count: 1 }, { state: "done", count: 1 }]);
  });
  it("gives every worker its own notes once it is unfolded", () => {
    const model = small(["k0"]);
    expect(notes(model, "k0")).toEqual([]);
    expect(notes(model, "k1")).toEqual([["question", "k1"]]);
    expect(model.seenAt("k1")).toBe("k1");
  });
  it("knows an agent that is folded away or in a hidden project, for the bar over its terminal, and does not count it twice", () => {
    const input = demoInput(smallDemo()), hidden = buildMapModel({ ...input, projects: input.projects.filter(project => project.name !== "Kiosk") });
    expect(small().tileOf("k1")).toMatchObject({ name: "Receipt printer", state: "asks" });
    expect(hidden.tiles.has("k1")).toBe(false);
    const before = JSON.stringify(hidden.waiting);
    expect(hidden.tileOf("k1")).toMatchObject({ name: "Receipt printer", state: "asks" });
    expect(hidden.tileOf("k0")!.below).toEqual(small().tiles.get("k0")!.below);
    expect(JSON.stringify(hidden.waiting)).toBe(before);
    expect(small().tileOf("nobody")).toBeUndefined();
  });
  it("does not count differently when folded", () => {
    expect(small(["k0", "l0"]).waiting).toEqual(small().waiting);
  });
});

describe("what waits for the person", () => {
  it("says at an agent that could not start why, not that it crashed", () => {
    const demo = smallDemo(), agent = demo.sessions.find(item => item.id === "k2")!;
    agent.block = { reason: "crashed", start: { failed: true, why: "disk_full" }, screenTail: "", detectedAt: agent.updatedAt, transitionKey: "crashed||error" };
    expect(buildMapModel(demoInput(demo)).tiles.get("k0")!.notes.find(note => note.kind === "stuck")!.text).toBe("Could not start: the disk is full");
  });
  it("counts questions, reviews and stuck agents, each on its own", () => {
    expect(small().waiting).toEqual({ question: ["k1"], review: ["t2"], stuck: ["k2"] });
  });
  it("leaves out finished work, questions for the manager, and work handed to the manager", () => {
    const model = small(["l0", "k0"]);
    expect(notes(model, "l2")).toEqual([["parent", "l2"]]);
    expect(notes(model, "k3")).toEqual([["finished", "k3"]]);
    expect(model.tiles.get("l3")!.state).toBe("handed"); expect(model.tiles.get("l3")!.stateText).toBe("with its manager");
    expect(notes(model, "l3")).toEqual([]);
  });
  it("takes a card that names a person as a question, but not twice", () => {
    const demo = smallDemo(), wait = { state: "blocked" as const, headline: "Stopped", blockedOn: { kind: "human" as const, text: "Which name?" }, updatedAt: "2026-12-28T13:00:00Z" };
    demo.sessions.find(session => session.id === "l1")!.card = wait;
    demo.sessions.find(session => session.id === "k1")!.card = wait;
    const model = buildMapModel(demoInput(demo));
    expect(model.waiting.question).toEqual(["l1", "k1"]);
    expect(model.tiles.get("l0")!.notes[0]).toMatchObject({ key: "card:l1@2026-12-28T13:00:00Z", kind: "question", sessionId: "l1", name: "Photo import", text: "Which name?" });
    expect(notes(model, "k0").filter(([kind]) => kind === "question")).toHaveLength(1);
  });
});

describe("what a tile says", () => {
  it("names state, progress, reset time and a computer that is away", () => {
    const { tiles } = small(["k0"]);
    expect(tiles.get("k0")!.stateText).toBe("working, 1 of 3");
    expect(tiles.get("k2")!.stateText).toMatch(/^stuck until \d\d:\d\d$/);
    expect(tiles.get("t1")).toMatchObject({ state: "offline", stateText: "offline" });
    expect(tiles.get("t3")).toMatchObject({ state: "idle", stateText: "running", sentence: "" });
  });
  it("keeps the full question, and one line of the sentence", () => {
    const demo = smallDemo();
    demo.sessions[0].card!.headline = "  Two\n lines ";
    const { tiles } = buildMapModel(demoInput(demo));
    expect(tiles.get("l0")!.sentence).toBe("Two lines");
    expect(tiles.get("k0")!.notes[0].text).toBe("Which paper width should receipts use?");
  });
});

describe("colours", () => {
  const eight = largeDemo().names.map(name => ({ name }));
  it("gives eight projects eight colours, and keeps them when others come, go or are renamed", () => {
    const first = keepColors(eight.slice(0, 3).map(project => ({ ...project, id: `p-${project.name}` })), {}), all = keepColors(eight, first.store);
    expect(new Set(all.colors.values()).size).toBe(8);
    for (const [name, color] of first.colors) expect(all.colors.get(name)).toBe(color);
    const renamed = keepColors([{ name: "Other", id: "p-Kiosk" }], all.store);
    expect(renamed.colors.get("Other")).toBe(first.colors.get("Kiosk"));
    expect(keepColors([{ name: "Coast" }], all.store).colors.get("Coast")).toBe(all.colors.get("Coast"));
  });
  it("shares colours evenly beyond eight, and survives damaged values", () => {
    const { colors } = keepColors([...eight, { name: "Ninth" }, { name: "Tenth" }], { "name:Lantern": 99, "name:Kiosk": "red" });
    const uses = [...colors.values()].reduce<number[]>((sum, color) => { sum[color] = (sum[color] ?? 0) + 1; return sum; }, []);
    expect(uses.filter(count => count === 2)).toHaveLength(2);
    expect(Math.max(...uses)).toBe(2);
  });
});

it("shows finished news once for each manager, and not again when it was seen", () => {
  const demo = smallDemo(), worker = demo.sessions.find(session => session.id === "l1")!;
  worker.parentSessionId = "k0";
  const news = demo.inbox.find(entry => entry.session.id === "k3")!;
  demo.inbox.push({ ...news, session: worker, notice: { ...news.notice, attentionId: "done-l1" } });
  const input = demoInput(demo), finished = (seen: string[]) => buildMapModel({ ...input, seen: new Set(seen) }).tiles.get("k0")!.notes.filter(note => note.kind === "finished");
  expect(finished([])).toHaveLength(1);
  const [{ key }] = finished([]), [other] = finished([key]);
  expect(other.key).not.toBe(key);
  expect(finished([key, other.key])).toEqual([]);
});

describe("odd data", () => {
  it("draws a project without agents, and ignores roots that are gone", () => {
    const input = demoInput(smallDemo());
    const model = buildMapModel({ ...input, projects: [{ name: "Empty", roots: ["gone"], boards: 0, color: 3 }] });
    expect(model.projects).toEqual([{ name: "Empty", color: 3, roots: [], counts: [], boards: 0 }]);
    expect(model.waiting).toEqual({ question: [], review: [], stuck: [] });
  });
  it("ends when agents name each other as manager", () => {
    const demo = smallDemo();
    demo.sessions.find(session => session.id === "l0")!.parentSessionId = "l1";
    const input = demoInput(demo);
    const model = buildMapModel({ ...input, projects: [{ name: "Lantern", roots: ["l0", "l1"], boards: 0, color: 0 }] });
    expect([...model.tiles.keys()]).toEqual(["l0", "l1"]);
  });
  it("gives each of 60 agents exactly one place", () => {
    const demo = largeDemo(), model = buildMapModel(demoInput(demo, demo.sessions.map(session => session.id)));
    expect(demo.sessions).toHaveLength(60);
    expect(model.projects).toHaveLength(8);
    expect(model.tiles.size).toBe(60);
    expect(new Set(demo.sessions.map(session => model.seenAt(session.id))).size).toBe(60);
  });
});

describe("an agent that is blocked by something else than a person", () => {
  const blocked = (id: string, kind: "session" | "external" | "parent", change?: (demo: ReturnType<typeof smallDemo>) => void) => {
    const demo = smallDemo(), session = demo.sessions.find(item => item.id === id)!;
    session.card = { state: "blocked", headline: "", blockedOn: { kind, text: "Waits for the shop's test account" }, updatedAt: session.updatedAt };
    demo.activity.set(id, { activity: "idle" }); change?.(demo);
    return demo;
  };
  it("says so, with what it waits for, and is no work for the person", () => {
    for (const kind of ["session", "external", "parent"] as const) {
      const before = buildMapModel(demoInput(smallDemo())), model = buildMapModel(demoInput(blocked("t3", kind))), tile = model.tiles.get("t3")!;
      expect([tile.state, tile.stateText, tile.sentence]).toEqual(["blocked", "blocked", "Waits for the shop's test account"]);
      expect(tile.notes).toEqual([]); expect(model.waiting).toEqual(before.waiting);
    }
  });
  it("is told by a folded manager and by the project", () => {
    const model = buildMapModel(demoInput(blocked("l1", "session"))), lead = model.tiles.get("l0")!;
    expect(lead.below).toContainEqual({ state: "blocked", count: 1 }); expect(model.projects.find(project => project.name === "Lantern")!.counts).toContainEqual({ state: "blocked", count: 1 });
  });
  it("comes after what is more urgent or newer", () => {
    const state = (change: (demo: ReturnType<typeof smallDemo>) => void) => buildMapModel(demoInput(blocked("t3", "external", change))).tiles.get("t3")!.state;
    expect(state(demo => demo.activity.set("t3", { activity: "tool_use" }))).toBe("working");
    expect(state(demo => { demo.sessions.find(item => item.id === "t3")!.status = "completed"; })).toBe("done");
    expect(state(demo => { demo.sessions.find(item => item.id === "t3")!.bridgeId = "moss"; })).toBe("offline");
  });
});

describe("hidden projects", () => {
  const input = demoInput(smallDemo()), hide = (...names: string[]) => buildMapModel({ ...input, projects: input.projects.filter(({ name }) => !names.includes(name)), hidden: input.projects.filter(({ name }) => names.includes(name)) });
  it("count as before, have no place, and are known with everybody in them", () => {
    const all = small(), model = hide("Kiosk", "Tidepool");
    for (const kind of ["question", "review", "stuck"] as const) expect([...model.waiting[kind]].sort()).toEqual([...all.waiting[kind]].sort());
    expect([...model.tiles.keys()]).toEqual(["l0"]); expect(model.projects.map(({ name }) => name)).toEqual(["Lantern"]); expect(model.seenAt("k1")).toBeUndefined();
    expect(model.hidden).toEqual([{ name: "Kiosk", sessions: ["k0", "k1", "k2", "k3"] }, { name: "Tidepool", sessions: ["t1", "t2", "t3"] }]);
    expect(model.tileOf("k1")).toMatchObject({ project: "Kiosk", state: "asks" });
  });
  it("say that finished work is new, as the inbox does", () => {
    expect(hide("Kiosk").news).toBe(true);
    expect(buildMapModel({ ...input, inbox: input.inbox.filter(entry => entry.session.id !== "k3") }).news).toBe(false);
  });
});

it("tells the last activity only of who is idle or done, and not of a plain shell", () => {
  const demo = smallDemo(), input = demoInput(demo, ["k0"]); demo.activity.set("t1", { activity: "idle" }); demo.sessions.find(({ id }) => id === "t1")!.card = undefined;
  const old = new Map(demo.sessions.map(({ id }) => [id, "15 min ago"])), model = buildMapModel({ ...input, lastActive: old, computerOf: () => ({ id: "birch", name: "Birch", path: "local" }) }), text = (id: string) => model.tiles.get(id)!.stateText;
  expect([text("t1"), text("k3"), text("t3"), text("l0"), text("t2")]).toEqual(["idle, 15 min ago", "done, 15 min ago", "running", "working, 2 of 4", "to review"]);
});

it.each([["Crew", "Kiosk"], ["Kiosk", "Crew"]])("counts a worker in a project of its own only there: %s is hidden, %s is shown", (away, there) => {
  const input = demoInput(smallDemo()), crew = { name: "Crew", roots: ["k1"], boards: 0, color: 0 }, every = [...input.projects, crew];
  const model = buildMapModel({ ...input, projects: every.filter(({ name }) => name !== away), hidden: every.filter(({ name }) => name === away) }), one = away === "Crew";
  expect(model.waiting.question).toEqual(["k1"]); expect(model.projects.map(({ name }) => name)).toContain(there);
  expect(model.hidden).toEqual([{ name: away, sessions: one ? ["k1"] : ["k0", "k2", "k3"] }]);
  expect(model.seenAt("k1")).toBe(one ? undefined : "k1"); expect(model.tileOf("k0")!.children).toEqual(["k2", "k3"]); expect(model.tileOf("k1")!.project).toBe("Crew");
  expect(model.projects.flatMap(({ counts }) => counts).filter(({ state }) => state === "asks")).toEqual(one ? [] : [{ state: "asks", count: 1 }]);
});
