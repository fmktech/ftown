// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoInput, smallDemo } from "./demo";
import { Mark } from "./icons";
import { buildMapModel, STATES } from "./model";
import { Bars } from "./Bars";
import { NoStart } from "./NewAgent";
import { Note } from "./Note";
import { PhoneList } from "./PhoneList";
import { same } from "./pieces";
import { ProjectHead } from "./ProjectHead";
import { Tile } from "./Tile";
import type { MapActions, MapNote, MapTile, NoteKind } from "./types";

/** Asked once each time a tile is drawn. */
const drawn = vi.hoisted(() => vi.fn(() => "Agent"));
vi.mock("../HarnessIcon", async original => ({ ...await original<typeof import("../HarnessIcon")>(), harnessLabel: drawn }));

const actions = Object.fromEntries(["openAgent", "openPreview", "openReview", "openAgentMenu", "toggleWorkers", "newAgent", "openBoard", "openProjectMenu", "showProjects", "dismissNotes", "openComputers", "openInbox"].map(name => [name, vi.fn()])) as unknown as MapActions;
const openNote = vi.fn(), showHidden = vi.fn();
const model = (unfolded: string[] = [], change?: (demo: ReturnType<typeof smallDemo>) => void) => { const demo = smallDemo(); change?.(demo); return buildMapModel(demoInput(demo, unfolded)); };
const tileOf = (id: string, unfolded: string[] = [], change?: Parameters<typeof model>[1]) => model(unfolded, change).tiles.get(id)!;
const show = (tile: MapTile, marked = false) => render(<Tile tile={tile} detail="all" marked={marked} actions={actions} onOpenNote={openNote} />);
const note = (kind: NoteKind, number = 1): MapNote => ({ key: `${kind}${number}`, kind, sessionId: "other", name: "Helper", text: `Text ${number}`, session: tileOf("t2").session, computer: tileOf("t2").computer });
const button = (name: string | RegExp) => screen.getByRole("button", { name });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("a tile", () => {
  it("has a button for each thing it can do, none inside another", () => {
    show(tileOf("l1", ["l0"], demo => { Object.assign(demo.sessions.find(session => session.id === "l1")!, { preview: { id: "p", files: [] } }); }));
    fireEvent.click(button("Photo import, working, 3 of 5. Open")); expect(actions.openAgent).toHaveBeenLastCalledWith("l1");
    fireEvent.click(button("Pull request 212")); expect(actions.openReview).toHaveBeenLastCalledWith("l1");
    fireEvent.click(button("Look at the pages of Photo import")); expect(actions.openPreview).toHaveBeenLastCalledWith("l1");
    fireEvent.click(button("Computer Wren: connected directly")); expect(actions.openComputers).toHaveBeenCalledOnce();
    fireEvent.click(button("More about Photo import")); expect(vi.mocked(actions.openAgentMenu).mock.lastCall![0].id).toBe("l1");
    expect(actions.openAgent).toHaveBeenCalledOnce();
    expect(document.querySelector("button button")).toBeNull();
    expect(document.querySelectorAll("[data-open]")).toHaveLength(1);
  });
  it("tells a manager's folded workers, and its own sentence once they are shown", () => {
    show(tileOf("l0"));
    expect(screen.queryByText(/two parts merged/)).toBeNull(); expect(screen.getByTitle("1 with its manager").textContent).toBe("1 with manager");
    const fold = button("Show the 3 workers of Lantern lead"); expect(fold.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold); expect(actions.toggleWorkers).toHaveBeenLastCalledWith("l0"); expect(actions.openAgent).not.toHaveBeenCalled();
    cleanup(); show(tileOf("l0", ["l0"]));
    expect(document.querySelector(".m2-sum")).toBeNull(); expect(screen.getByText(/two parts merged/)).toBeTruthy();
    expect(button("Fold the 3 workers of Lantern lead").getAttribute("aria-expanded")).toBe("true");
  });
  it("says when a computer that is away was seen last", () => {
    show(tileOf("t1"));
    expect(button(/^Computer Moss: offline, last seen .*\d\d/)).toBeTruthy();
  });
  it("tells the whole state, in parts that can be left out from far away", () => {
    show(tileOf("l3", ["l0"]));
    const state = () => document.querySelector(".m2-state")!;
    expect(state().textContent).toBe("with its manager"); expect(state().querySelector(".m2-mark-handed")).toBeTruthy();
    cleanup(); show(tileOf("k2", ["k0"]));
    expect(state().className).toContain("m2-timed"); expect(state().textContent).toBe((state() as HTMLElement).title);
    expect([...state().querySelectorAll("i, em")].map(part => part.textContent)).toEqual(["stuck", expect.stringMatching(/^ until \d/)]);
  });
  it("shows text of agents as text", () => {
    const nasty = "<img src=x onerror=alert(1)>";
    show(tileOf("t2", [], demo => { const session = demo.sessions.find(item => item.id === "t2")!; session.name = nasty; session.card!.headline = `${nasty} card`; session.model = nasty; session.pullRequestUrl = "javascript:alert(1)"; }));
    expect(document.querySelector("img")).toBeNull(); expect(screen.getByText(nasty)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Pull request/ })).toBeNull();
  });
  it("is drawn again only when something on it changed", () => {
    const at = (tile: MapTile, detail: "all" | "name" = "all") => <Tile tile={tile} detail={detail} marked={false} actions={actions} onOpenNote={openNote} />;
    const view = render(at(tileOf("k0")));
    expect(drawn).toHaveBeenCalledOnce();
    view.rerender(at(tileOf("k0", [], demo => { for (const session of demo.sessions) session.updatedAt = "2026-12-28T13:21:00Z"; })));
    view.rerender(at(tileOf("k0"), "name"));
    expect(drawn).toHaveBeenCalledOnce();
    view.rerender(at(tileOf("k0", [], demo => { demo.sessions.find(session => session.id === "k0")!.card!.progress = { done: 2, total: 3 }; })));
    expect(drawn).toHaveBeenCalledTimes(2); expect(screen.getByTitle("working, 2 of 3").textContent).toBe("working, 2 of 3");
  });
  it("is drawn again for a new sentence, a new state word, and when the arrow keys come to it", () => {
    const tile = tileOf("t2"), at = (change: Partial<MapTile>, marked = false) => <Tile tile={{ ...tile, ...change }} detail="all" marked={marked} actions={actions} onOpenNote={openNote} />;
    const view = render(at({}));
    view.rerender(at({ sentence: "Reads the fourth page" })); expect(screen.getByText("Reads the fourth page")).toBeTruthy();
    const sentence = "Reads the fourth page";
    view.rerender(at({ sentence, stateText: "stuck until 14:20" })); expect(button("Website texts, stuck until 14:20. Open")).toBeTruthy();
    expect(document.querySelector(".m2-marked")).toBeNull();
    view.rerender(at({ sentence, stateText: "stuck until 14:20" }, true)); expect(document.querySelector(".m2-marked")).toBeTruthy();
  });
});

describe("notes", () => {
  it("say whose they are and what they want, in words", () => {
    const words: Record<NoteKind, [string, string]> = { question: ["Asks you", "Helper asks you"], stuck: ["Stuck", "Helper is stuck"], review: ["For your review", "Helper for review"], parent: ["Manager first", "Manager first: Helper"], finished: ["Finished", "Helper finished"] };
    for (const [kind, [own, foreign]] of Object.entries(words) as Array<[NoteKind, [string, string]]>) {
      const view = render(<><Note note={note(kind)} foreign={false} onOpen={openNote} /><Note note={note(kind)} foreign onOpen={openNote} /></>);
      expect(button(`${own}: Text 1`)).toBeTruthy(); expect(button(`${foreign}: Text 1`)).toBeTruthy();
      expect(view.container.querySelectorAll(".m2-mark")).toHaveLength(2);
      cleanup();
    }
  });
  it("hang below a tile, those of folded workers with their name, and open where they were pressed", () => {
    show(tileOf("k0"));
    const asks = button("Receipt printer asks you: Which paper width should receipts use?");
    fireEvent.click(asks);
    expect(openNote).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "k1", kind: "question" }), asks);
  });
  it("are three at most: more unfolds a folded manager, otherwise it opens the first hidden one", () => {
    const notes = [1, 2, 3, 4, 5].map(number => note("question", number));
    show({ ...tileOf("k0"), notes });
    expect(screen.queryByText("Text 4")).toBeNull();
    fireEvent.click(button("2 more notes. Show the 3 workers")); expect(actions.toggleWorkers).toHaveBeenLastCalledWith("k0"); expect(openNote).not.toHaveBeenCalled();
    for (const tile of [tileOf("k0", ["k0"]), tileOf("t2")]) {
      cleanup(); vi.clearAllMocks(); show({ ...tile, notes: notes.slice(0, 4) });
      const more = button("1 more note. Open the next one");
      fireEvent.click(more); expect(openNote).toHaveBeenLastCalledWith(notes[3], more); expect(actions.toggleWorkers).not.toHaveBeenCalled();
    }
  });
});

describe("the head of a project", () => {
  const head = (name: string) => render(<ProjectHead project={model().projects.find(project => project.name === name)!} detail="all" actions={actions} />);
  it("tells what its agents do, without those that are done, and leads to board, menu and a new agent", () => {
    head("Kiosk");
    expect(within(screen.getByRole("list", { name: "Its agents" })).getAllByRole("listitem").map(item => item.title)).toEqual(["1 asks you", "1 stuck", "1 working"]);
    fireEvent.click(button("Board of Kiosk")); fireEvent.click(button("More about Kiosk")); fireEvent.click(button("New agent in Kiosk"));
    expect(actions.openBoard).toHaveBeenCalledWith("Kiosk"); expect(actions.openProjectMenu).toHaveBeenCalledWith("Kiosk", button("More about Kiosk")); expect(actions.newAgent).toHaveBeenCalledWith("Kiosk");
  });
  it("has a menu for agents without a project too, and says when nobody is there", () => {
    render(<ProjectHead project={{ name: "", color: 0, roots: [], counts: [], boards: 0 }} detail="all" actions={actions} />);
    expect(screen.getByRole("heading", { name: "No project" })).toBeTruthy(); expect(screen.getAllByRole("button").map(item => item.getAttribute("aria-label"))).toEqual(["New agent without a project", "More about No project"]); expect(screen.getByText("No agents yet")).toBeTruthy();
  });
});

describe("the phone's list", () => {
  const list = (unfolded: string[] = [], change?: Parameters<typeof model>[1]) => render(<PhoneList onShowHidden={showHidden} model={model(unfolded, change)} actions={actions} onOpenNote={openNote} />);
  const names = () => [...document.querySelectorAll(".m2-row-open > b")].map(item => item.textContent);
  it("begins with what waits, each once, also from folded workers", () => {
    list();
    const waiting = screen.getByRole("region", { name: "Waits for you" });
    expect(document.querySelector(".m2-phone")!.firstElementChild).toBe(waiting);
    expect(within(waiting).getAllByRole("button").filter(item => !item.classList.contains("m2-note-away")).map(item => item.getAttribute("aria-label")!.split(":")[0])).toEqual(["Receipt printer asks you", "Card reader is stuck", "Website texts for review"]);
    expect(screen.getAllByRole("button", { name: /Which paper width/ })).toHaveLength(1);
    // What waits for nobody stays quiet, at its agent.
    expect(within(screen.getByRole("region", { name: "Lantern" })).getByRole("button", { name: /^Manager first: Offline maps: / })).toBeTruthy();
  });
  it("folds the workers like the map", () => {
    list(); expect(names()).toEqual(["Lantern lead", "Kiosk lead", "Tide tables", "Website texts", "Shell"]);
    fireEvent.click(button("Show the 3 workers of Kiosk lead")); expect(actions.toggleWorkers).toHaveBeenLastCalledWith("k0");
    cleanup(); list(["k0"]); expect(names()).toEqual(["Lantern lead", "Kiosk lead", "Receipt printer", "Card reader", "Bigger buttons", "Tide tables", "Website texts", "Shell"]);
  });
  it("puts several that are done together, and opens them", () => {
    list([], demo => { for (const session of demo.sessions) if (session.id === "t2" || session.id === "t3") session.status = "completed"; });
    expect(names()).not.toContain("Shell");
    fireEvent.click(button("2 done")); expect(names()).toContain("Shell"); expect(button("2 done").getAttribute("aria-expanded")).toBe("true");
  });
  it("leaves a manager that is done in sight while a worker of it is not", () => {
    const end = (...ids: string[]) => (demo: ReturnType<typeof smallDemo>) => { for (const session of demo.sessions) if (ids.includes(session.id)) { session.status = "completed"; delete session.block; } };
    const together = (demo: ReturnType<typeof smallDemo>) => { for (const session of demo.sessions) if (["t2", "t3"].includes(session.id)) session.projectName = "Kiosk"; };
    list([], demo => { together(demo); end("k0", "t2", "t3")(demo); });
    expect(names()).toContain("Kiosk lead"); expect(button("2 done")).toBeTruthy();
    cleanup(); list([], demo => { together(demo); end("k0", "k1", "k2", "k3", "t2", "t3")(demo); demo.inbox.length = 0; });
    expect(names()).not.toContain("Kiosk lead"); expect(button("3 done")).toBeTruthy();
  });
  const row = (name: string) => [...document.querySelectorAll<HTMLElement>(".m2-row")].find(item => item.querySelector("b")!.textContent === name)!;
  it("has a menu at each row, which does not open the agent", () => {
    vi.mocked(actions.openAgent).mockClear(); list(["k0"]);
    for (const name of names()) expect(within(row(name!)).getByRole("button", { name: `More about ${name}` }).getAttribute("aria-haspopup")).toBe("menu");
    const more = button("More about Card reader"); more.getBoundingClientRect = () => ({ left: 320, right: 364, bottom: 200 }) as DOMRect; fireEvent.click(more);
    const [session, x, y] = vi.mocked(actions.openAgentMenu).mock.lastCall!; expect([session.id, x, y]).toEqual(["k2", 364, 200]); expect(actions.openAgent).not.toHaveBeenCalled();
    // One whose computer is away has it too.
    fireEvent.click(button("More about Tide tables")); expect(vi.mocked(actions.openAgentMenu).mock.lastCall![0].id).toBe("t1");
  });
  it("tells the whole name of the computer, as a part of the row and not as a button", () => {
    const long = "Workstation in the back room on the second floor"; const all = model(["k0"]), tile = all.tiles.get("k1")!;
    (all.tiles as Map<string, MapTile>).set("k1", { ...tile, computer: { ...tile.computer, name: long, path: "direct" } });
    render(<PhoneList onShowHidden={showHidden} model={all} actions={actions} onOpenNote={openNote} />);
    const line = row("Receipt printer").querySelector(".m2-row-computer")!; expect(line.textContent).toBe(long); expect(line.closest("button")).toBe(button(new RegExp(`^Receipt printer, .*, ${long}: connected directly\\. Open$`)));
    expect(screen.queryAllByRole("button", { name: /^Computer / })).toHaveLength(0);
    expect(button(/^Tide tables, offline, Agent, opus, Moss: offline, last seen .*\d\d.*\. Open$/)).toBeTruthy();
  });
  it("shows the computer of a manager too, also when it is away", () => {
    list(); expect(row("Kiosk lead").querySelector(".m2-row-computer")!.textContent).toBe("Wren"); expect(button(/^Kiosk lead, .*, 3 workers, Wren.*\. Open$/)).toBeTruthy();
    cleanup();
    const away = model(), tile = away.tiles.get("k0")!;
    (away.tiles as Map<string, MapTile>).set("k0", { ...tile, computer: { ...tile.computer, path: "offline" } });
    render(<PhoneList onShowHidden={showHidden} model={away} actions={actions} onOpenNote={openNote} />);
    expect(row("Kiosk lead").querySelector(".m2-row-computer")!.textContent).toBe("Wren"); expect(button(/^Kiosk lead, .*, 3 workers, Wren: offline\. Open$/)).toBeTruthy(); expect(button("Show the 3 workers of Kiosk lead")).toBeTruthy();
  });
  it("ends what waits with those in hidden projects, also when nobody else waits", () => {
    const input = demoInput(smallDemo()), only = (shown: string[]) => buildMapModel({ ...input, projects: input.projects.filter(({ name }) => shown.includes(name)), hidden: input.projects.filter(({ name }) => !shown.includes(name)) });
    for (const [shown, lines, words] of [[["Lantern", "Tidepool"], 2, "2 waiting agents are in a hidden project"], [["Lantern"], 1, "3 waiting agents are in hidden projects"]] as const) {
      render(<PhoneList onShowHidden={showHidden} model={only([...shown])} actions={actions} onOpenNote={openNote} />);
      const all = within(screen.getByRole("region", { name: "Waits for you" })).getAllByRole("button").filter(item => !item.classList.contains("m2-note-away")); expect(all).toHaveLength(lines);
      expect(all.at(-1)!.getAttribute("aria-label")).toBe(`${words}. Show them`);
      showHidden.mockClear(); fireEvent.click(all.at(-1)!); expect(showHidden).toHaveBeenCalledOnce(); cleanup();
    }
  });
  it("shows the computer of a manager too when its line is not sure", () => {
    const unsure = model(), tile = unsure.tiles.get("k0")!; (unsure.tiles as Map<string, MapTile>).set("k0", { ...tile, computer: { ...tile.computer, line: "reconnecting" } });
    render(<PhoneList onShowHidden={showHidden} model={unsure} actions={actions} onOpenNote={openNote} />);
    expect(row("Kiosk lead").querySelector(".m2-row-computer")!.textContent).toBe("Wren, reconnecting"); expect(button(/^Kiosk lead, .*, Wren: reconnecting\. Open$/)).toBeTruthy();
  });
  it("tells an account that is not the usual one, also of a manager", () => {
    list([], demo => { demo.sessions.find(({ id }) => id === "k0")!.account = "studio"; demo.sessions.find(({ id }) => id === "t2")!.account = "default"; });
    expect([...row("Kiosk lead").querySelectorAll(".m2-row-computer, .m2-account")].map(part => part.textContent)).toEqual(expect.arrayContaining(["Wren", "studio"])); expect(button(/^Kiosk lead, .*, account studio\. Open$/)).toBeTruthy(); expect(screen.queryByRole("button", { name: /account default/ })).toBeNull();
  });
  it("says when there is nobody", () => {
    render(<PhoneList onShowHidden={showHidden} model={{ projects: [], tiles: new Map(), seenAt: () => undefined, tileOf: () => undefined, waiting: { question: [], review: [], stuck: [] }, hidden: [], news: false }} actions={actions} onOpenNote={openNote} />);
    expect(screen.getByText("No agents yet")).toBeTruthy();
  });
});

describe("a computer's line that is not sure", () => {
  it.each([["checking", "checking connection"], ["reconnecting", "reconnecting"]] as const)("%s: is told in words, on a tile and on the phone", (line, words) => {
    const computer = { id: "wren", name: "Wren", path: "direct" as const, line }, tile = { ...tileOf("t3"), computer };
    show(tile); expect(button(`Computer Wren: ${words}`).title).toBe(`Wren: ${words}`); cleanup();
    const all = model(); (all.tiles as Map<string, MapTile>).set("t3", tile); render(<PhoneList onShowHidden={showHidden} model={all} actions={actions} onOpenNote={openNote} />);
    expect(screen.getByText(`Wren, ${words}`)).toBeTruthy(); expect(button(`Shell, running, Agent, Wren: ${words}. Open`)).toBeTruthy();
  });
});
it("shows the account on a tile only when it is not the usual one", () => {
  const with_ = (account?: string) => { const tile = tileOf("t3"); show({ ...tile, session: { ...tile.session, account } }); };
  with_("studio"); const sign = screen.getByRole("img", { name: "Account: studio" }); expect(sign.title).toBe("Account: studio"); expect(sign.textContent).toBe("studio"); expect(sign.previousElementSibling!.className).toBe("m2-computer"); cleanup();
  for (const none of ["default", undefined]) { with_(none); expect(screen.queryByRole("img", { name: /^Account/ })).toBeNull(); cleanup(); }
});
it("compares deeply, and leaves out what no tile shows", () => {
  expect(same({ a: [1, { b: 2 }], usage: 1 }, { a: [1, { b: 2 }], usage: 2, updatedAt: "x" })).toBe(true);
  for (const [a, b] of [[{ a: 1 }, { a: 2 }], [{ a: 1 }, { b: 1 }], [{ a: undefined }, { b: undefined }], [[1], [1, 2]], [[], {}], [null, {}], [1, "1"]]) expect(same(a, b)).toBe(false);
});

it("shows a blocked agent with a word and a sign of its own, also in a folded manager", () => {
  const demo = smallDemo(), change = (id: string) => { demo.sessions.find(item => item.id === id)!.card = { state: "blocked", headline: "Waits for the build", blockedOn: { kind: "external", text: "build" }, updatedAt: "2026-12-28T13:00:00Z" }; demo.activity.set(id, { activity: "idle" }); };
  change("t3"); change("l1");
  const model = buildMapModel(demoInput(demo)), draw = (id: string) => render(<Tile tile={model.tiles.get(id)!} detail="all" marked={false} actions={actions} onOpenNote={openNote} />).container;
  const own = draw("t3"); expect(button("Shell, blocked. Open")).toBeTruthy(); expect(own.querySelector(".m2-state .m2-mark-blocked")).toBeTruthy();
  cleanup(); const lead = draw("l0"); expect(lead.querySelector(".m2-sum")!.textContent).toContain("1 blocked"); expect(lead.querySelector(".m2-sum .m2-mark-blocked")).toBeTruthy();
});
it("draws a sign for every state, each another one", () => {
  const signs = STATES.map(state => { const { container } = render(<Mark state={state} />); return container.querySelector("svg")!.innerHTML; });
  expect(new Set(signs).size).toBe(STATES.length); for (const sign of signs) expect(sign).toMatch(/<circle|d="M/);
});
it("shows it in a row of the phone too, and says it to who cannot see it", () => {
  render(<PhoneList onShowHidden={showHidden} model={model()} actions={actions} onOpenNote={openNote} />);
  const row = button(/^Website texts, to review/).closest(".m2-row")!; expect(row.querySelector(".m2-row-state .m2-sign svg path")).toBeTruthy(); expect(row.querySelector(".m2-row-open")!.getAttribute("aria-label")).toMatch(/^Website texts, to review, Agent, opus,/);
});
it("shows the symbol of every agent program, with its name and model for who cannot see it", () => {
  const demo = smallDemo(), one = demo.sessions.find(item => item.id === "t3")!, drawnAs = new Map<string, string>();
  for (const shellType of ["claude", "cursor", "codex", "zai", "kimi", "opencode", "deepseek", "fireworks", "grok", "pi", "omp", "muse", "antigravity"] as const) {
    Object.assign(one, { shellType, model: "large-2" }); const { container } = render(<Tile tile={buildMapModel(demoInput(demo)).tiles.get("t3")!} detail="all" marked={false} actions={actions} onOpenNote={openNote} />);
    const sign = container.querySelector(".m2-sign")!; expect(sign.getAttribute("aria-label")).toBe("Agent, large-2"); expect(sign.getAttribute("title")).toBe("Agent, large-2");
    expect(sign.textContent).toBe(""); drawnAs.set(shellType, sign.querySelector("svg path")!.getAttribute("d")!); cleanup();
  }
  expect(new Set(drawnAs.values()).size).toBe(drawnAs.size);
});
describe("the ring of an agent that works", () => {
  const less = (reduce: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query.includes("reduced-motion") }));
  // One for the whole page, made with the first ring, so it stays the same for all these tests.
  let tell: (rows: Array<{ target: Element; isIntersecting: boolean }>) => void = () => {}, inSight = true;
  vi.stubGlobal("IntersectionObserver", class { constructor(call: typeof tell) { tell = call; } observe(target: Element) { tell([{ target, isIntersecting: inSight }]); } unobserve() {} });
  beforeEach(() => { vi.useFakeTimers(); less(false); inSight = true; });
  afterEach(() => { cleanup(); expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); vi.stubGlobal("matchMedia", undefined); });
  afterAll(() => vi.unstubAllGlobals());
  const demo = smallDemo(), model = buildMapModel(demoInput(demo)), tile = [...model.tiles.values()].find(item => item.state === "working")!;
  const draw = (change: Partial<MapTile>) => <Tile tile={{ ...tile, below: [], ...change }} detail="all" marked={false} actions={actions} onOpenNote={openNote} />;
  const ring = () => document.querySelector<SVGSVGElement>(".m2-state .m2-mark")!.style.transform;
  it("goes round in eight steps, all of them in step", () => {
    render(draw({})); const angles = new Set<string>();
    for (let n = 0; n < 8; n++) { vi.advanceTimersByTime(225); angles.add(ring()); }
    expect(angles.size).toBe(8); for (const angle of angles) expect(angle).toMatch(/^rotate\((0|45|90|135|180|225|270|315)deg\)$/);
    render(<Mark state="working" />); vi.advanceTimersByTime(225);
    const all = [...document.querySelectorAll<SVGSVGElement>(".m2-mark-working")].map(mark => mark.style.transform); expect(all).toEqual([ring(), ring()]);
  });
  it("stands still in every other state, and while the connection to its computer is checked", () => {
    const { rerender } = render(draw({})); vi.advanceTimersByTime(225); expect(ring()).not.toBe("");
    for (const change of [{ computer: { ...tile.computer, line: "checking" as const } }, { computer: { ...tile.computer, line: "reconnecting" as const } }, ...STATES.filter(state => state !== "working").map(state => ({ state }))]) {
      rerender(draw(change)); vi.advanceTimersByTime(450); expect(ring(), JSON.stringify(change)).toBe(""); expect(vi.getTimerCount()).toBe(0);
    }
  });
  it("stands still for who wants less motion, and in a page nobody sees", () => {
    less(true); render(draw({})); vi.advanceTimersByTime(450); expect(ring()).toBe("");
    less(false); vi.advanceTimersByTime(225); const angle = ring(); expect(angle).not.toBe("");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true); vi.advanceTimersByTime(675); expect(ring()).toBe(angle);
    hidden.mockRestore(); vi.advanceTimersByTime(225); expect(ring()).not.toBe(angle);
  });
  it("has no clock while none is in sight, and turns again when one is", () => {
    inSight = false; render(draw({})); vi.advanceTimersByTime(450); expect(ring()).toBe(""); expect(vi.getTimerCount()).toBe(0);
    const target = document.querySelector(".m2-state .m2-mark")!; tell([{ target, isIntersecting: true }]); vi.advanceTimersByTime(225); expect(ring()).not.toBe("");
    tell([{ target, isIntersecting: false }]); expect(vi.getTimerCount()).toBe(0);
  });
  it("does not turn by a report that was on its way when the agent stopped working", () => {
    const { rerender } = render(draw({})); vi.advanceTimersByTime(225); const target = document.querySelector(".m2-state .m2-mark")!;
    rerender(draw({ state: "stuck" })); expect(document.querySelector(".m2-state .m2-mark")).toBe(target);
    tell([{ target, isIntersecting: true }]); vi.advanceTimersByTime(675); expect(ring()).toBe(""); expect(vi.getTimerCount()).toBe(0);
  });
  it("stands still in a count when not one of the counted is sure to work", () => {
    const input = demoInput(demo), checked = (which: (id: string) => boolean) => buildMapModel({ ...input, computerOf: session => ({ ...input.computerOf(session), ...(which(session.id) && { line: "checking" as const }) }) });
    const working = (from: ReturnType<typeof buildMapModel>) => from.projects.flatMap(project => project.counts).filter(({ state }) => state === "working").map(({ still }) => !!still);
    const first = [...model.tiles.values()].find(item => item.state === "working")!.session.id;
    expect(working(checked(() => false))).not.toContain(true); expect(working(checked(() => true))).not.toContain(false); expect(working(checked(() => true)).length).toBeGreaterThan(0);
    expect(working(checked(id => id === first))[0]).toBe(false);
  });
});
describe("without a computer to start on", () => {
  const WHY = "No computer is connected. Start ftown on one first.";
  const without = (part: React.ReactNode) => render(<div className="m2"><NoStart.Provider value={WHY}>{part}</NoStart.Provider></div>);
  const model = buildMapModel(demoInput(smallDemo())), project = model.projects[0];
  const bars = <Bars waiting={model.waiting} news={false} hidden={{ projects: [], sessions: [] }} onShowHidden={showHidden} online={0} computers={2} actions={actions} onNext={vi.fn()} onFit={vi.fn()} onZoom={vi.fn()} onSearch={vi.fn()} onMenu={vi.fn()} />;
  it.each([["the bar", bars, "New agent"], ["the head of a project", <ProjectHead key="h" project={project} detail="all" actions={actions} />, "New agent in Lantern"],
    ["the phone's list", <PhoneList onShowHidden={showHidden} key="p" model={model} actions={actions} onOpenNote={openNote} />, "New agent in Lantern"]])("a new agent is off in %s, and a press says why", (_, part, name) => {
    without(part); const press = button(`${name}. ${WHY}`);
    expect(press.getAttribute("aria-disabled")).toBe("true"); expect(press.title).toBe(WHY); expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(press); expect(actions.newAgent).not.toHaveBeenCalled(); expect(screen.getByRole("status").textContent).toBe(WHY);
  });
  it("is on again, and the words are gone, as soon as a computer is there", () => {
    const at = (why: string | null) => <div className="m2"><NoStart.Provider value={why}><ProjectHead project={project} detail="all" actions={actions} /></NoStart.Provider></div>, view = render(at(WHY));
    fireEvent.click(button(`New agent in Lantern. ${WHY}`)); view.rerender(at(null)); expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(button("New agent in Lantern")); expect(actions.newAgent).toHaveBeenCalledWith("Lantern");
  });
});
describe("putting a review away", () => {
  it("has a button on its note only, and one for all on the phone when there are more", () => {
    const all = model(); render(<PhoneList onShowHidden={showHidden} model={all} actions={actions} onOpenNote={openNote} />);
    const away = screen.getAllByRole("button", { name: /^Dismiss the review of / }); expect(away).toHaveLength(all.waiting.review.length);
    vi.mocked(actions.dismissNotes).mockClear(); fireEvent.click(away[0]); expect(actions.dismissNotes).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ kind: "review", sessionId: all.waiting.review[0] })]); expect(screen.queryByRole("button", { name: /^Dismiss all/ })).toBeNull(); cleanup();
    const input = demoInput(smallDemo()), two = buildMapModel({ ...input, sessions: input.sessions.map(session => session.id === "t3" ? { ...session, card: { state: "waiting_review" as const, headline: "Look", updatedAt: "2026-01-01T00:00:00Z" } } : session) });
    render(<PhoneList onShowHidden={showHidden} model={two} actions={actions} onOpenNote={openNote} />); fireEvent.click(button("Dismiss all 2 reviews")); expect(vi.mocked(actions.dismissNotes).mock.lastCall![0]).toHaveLength(2);
  });
  it("has the same button on a question from a card and on a warning, not on a question that was sent, nor on news", () => {
    const names = (kind: NoteKind, more: Partial<MapNote> = {}) => { const one = { ...note(kind), ...more }; render(<Note note={one} foreign onOpen={openNote} onDismiss={actions.dismissNotes} />); const away = screen.queryByRole("button", { name: /^Dismiss/ }), name = away?.getAttribute("aria-label"); if (away) { fireEvent.click(away); expect(actions.dismissNotes).toHaveBeenLastCalledWith([one]); } cleanup(); return name; };
    expect(names("question")).toBe("Dismiss the question of Helper"); expect(names("stuck")).toBe("Dismiss the warning of Helper");
    expect(names("question", { entry: {} as MapNote["entry"] })).toBeUndefined(); expect(names("finished")).toBeUndefined(); expect(names("parent")).toBeUndefined();
  });
});
