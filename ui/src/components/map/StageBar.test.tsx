// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { StageBar, type StageBarProps } from "./StageBar";
import type { MapTile } from "./types";

const usual = window.innerWidth;
afterEach(() => { cleanup(); window.innerWidth = usual; });
const session = { id: "s1", bridgeId: "b1", pullRequestUrl: "https://github.com/acme/shop/pull/8", preview: { id: "p" } } as unknown as Session;
const tile: MapTile = { session, project: "Lantern", name: "Search page", state: "working", stateText: "working, 3 of 4", sentence: "Writing the tests", progress: { done: 3, total: 4 }, computer: { id: "b1", name: "Heron", path: "relay" }, children: [], below: [], unfolded: false, notes: [] };
function show(change: Partial<MapTile> = {}, props: Partial<StageBarProps> = {}) {
  const actions = { openAgentMenu: vi.fn(), openComputers: vi.fn(), openPreview: vi.fn(), openReview: vi.fn() }, onBack = vi.fn(), onSplit = vi.fn();
  const { container } = render(<StageBar tile={{ ...tile, ...change }} color={2} now={{ connection: "Encrypted relay", problem: null, tokens: "184.0K in · 21.4K out" }} actions={actions} onBack={onBack} onSplit={onSplit} {...props} />);
  return { actions, onBack, onSplit, container, press: (name: string) => fireEvent.click(screen.getByRole("button", { name })) };
}
const names = () => screen.getAllByRole("button").map(button => button.getAttribute("aria-label"));

it("shows name, state, steps and computer, and every icon has a name and a tooltip", () => {
  show(); expect(screen.getByRole("heading", { name: "Search page" })).toBeTruthy(); expect(screen.getByText("working, 3 of 4")).toBeTruthy(); expect(screen.getByRole("img", { name: "3 of 4 steps" })).toBeTruthy();
  expect(names()).toEqual(["Back to the map", "Heron, Encrypted relay", "Preview", "Pull request", "Put something beside it", "More about Search page"]);
  for (const button of screen.getAllByRole("button")) expect(button.title).toContain(button.getAttribute("aria-label")!);
  expect(screen.getByRole("button", { name: /Heron/ }).title).toContain("184.0K in");
});

it("calls what belongs to each button, with this agent", () => {
  const s = show(); for (const name of ["Back to the map", "Heron, Encrypted relay", "Preview", "Pull request", "Put something beside it", "More about Search page"]) s.press(name);
  expect(s.onBack).toHaveBeenCalledTimes(1); expect(s.onSplit).toHaveBeenCalledTimes(1); expect(s.actions.openComputers).toHaveBeenCalledTimes(1);
  expect(s.actions.openPreview).toHaveBeenCalledExactlyOnceWith("s1"); expect(s.actions.openReview).toHaveBeenCalledExactlyOnceWith("s1"); expect(s.actions.openAgentMenu).toHaveBeenCalledExactlyOnceWith(session, 0, 0, ["Heron · Encrypted relay", "184.0K in · 21.4K out"]);
});

it("offers only what there is", () => {
  show({ session: { id: "s1", bridgeId: "b1" } as Session, progress: undefined }, { onBack: undefined, onSplit: undefined });
  expect(names()).toEqual(["Heron, Encrypted relay", "More about Search page"]); expect(screen.queryByRole("img")).toBeNull();
});

it("starts an ended agent again", () => {
  const run = vi.fn(), s = show({}, { relaunch: { label: "Resume", run } });
  s.press("Resume");
  expect(run).toHaveBeenCalledTimes(1);
  cleanup(); show({}, { relaunch: { label: "Resume", run, disabled: true } });
  expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
});

it("says first that typing does not go through", () => {
  show({}, { now: { connection: "Encrypted relay", problem: "Not connected", tokens: null } });
  expect(screen.getByRole("status").textContent).toBe("Not connected"); expect(screen.queryByText("working, 3 of 4")).toBeNull();
});

it("says offline in words, not only by a mark", () => {
  show({ computer: { id: "b1", name: "Moss", path: "offline" } }, { now: { connection: null, problem: null, tokens: null } }); expect(screen.getByRole("button", { name: "Moss, Offline" })).toBeTruthy();
});

it("shows an agent of a computer that is away as offline, not as working", () => {
  const { container } = show({ computer: { id: "b1", name: "Moss", path: "offline" } }, { now: { connection: "Offline", problem: null, tokens: null } });
  expect(container.querySelector(".m2-mark-offline")).toBeTruthy(); expect(container.querySelector(".m2-stage-problem")!.textContent).toBe("Moss is offline"); expect(screen.queryByText("working, 3 of 4")).toBeNull(); expect(screen.queryByRole("img", { name: /steps/ })).toBeNull();
});

it("says how many other agents wait, and opens the inbox", () => {
  const onOpen = vi.fn(), s = show({}, { others: { count: 2, onOpen } }); s.press("2 other agents wait for you"); expect(onOpen).toHaveBeenCalledTimes(1); cleanup();
  show({}, { others: { count: 1, onOpen } }); expect(names()).toContain("1 other agent waits for you"); expect(names()).toContain("Back to the map. 1 other agent waits for you"); cleanup();
  show({}, { others: { count: 0, onOpen } }); expect(names().join()).not.toContain("other agent");
});

it("shows untrusted text as text", () => {
  const { container } = show({ name: "<img src=x onerror=alert(1)>", stateText: "<b>x</b>" }); expect(container.querySelector("img, b")).toBeNull(); expect(screen.getByRole("heading").textContent).toContain("<img");
});

const phone = (more: Partial<NonNullable<StageBarProps["phone"]>> = {}) => ({ open: "terminal" as const, typing: false, overview: false, review: false, pane: null, go: vi.fn(), ...more });
const wide = (width: number) => { window.innerWidth = width; };
const tabs = () => screen.queryAllByRole("tab").map(tab => `${tab.getAttribute("aria-label")}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`);
it("on a phone the views are tabs in the bar, and a tap on the open one does nothing", () => {
  wide(390); const go = vi.fn(), { actions } = show({}, { phone: phone({ overview: true, pane: { waits: false, more: false }, go }), previewNew: true });
  expect(tabs()).toEqual(["PR review", "Overview", "Preview, new", "Terminal*"]);
  for (const tab of screen.getAllByRole("tab")) fireEvent.click(tab);
  expect(go.mock.calls).toEqual([["overview"], ["preview"]]); expect(actions.openReview).toHaveBeenCalledExactlyOnceWith("s1"); expect(actions.openPreview).not.toHaveBeenCalled();
  go.mockClear(); const terminal = screen.getByRole("tab", { name: "Terminal" }); terminal.focus(); fireEvent.keyDown(terminal, { key: "ArrowLeft" }); expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Preview, new" })); expect(go).toHaveBeenCalledExactlyOnceWith("preview");
});
it("an agent with only a terminal has no buttons for it", () => {
  wide(390); show({ session: { id: "s1", bridgeId: "b1" } as Session }, { phone: phone() }); expect(screen.queryByRole("tablist")).toBeNull(); expect(names().at(-1)).toBe("More about Search page");
});
it("a preview the person closed opens again from its button, and from the menu while something else waits there", () => {
  wide(390); const s = show({}, { phone: phone() }); fireEvent.click(screen.getByRole("tab", { name: "Preview" })); expect(s.actions.openPreview).toHaveBeenCalledTimes(1); cleanup();
  const w = show({}, { phone: phone({ pane: { waits: true, more: true } }) }); expect(tabs()).toEqual(["PR review", "Waiting, 1", "Terminal*"]); w.press("More about Search page");
  const first = w.actions.openAgentMenu.mock.lastCall![4]; expect(first.map((entry: { label: string }) => entry.label)).toEqual(["Preview"]); first[0].run(); expect(w.actions.openPreview).toHaveBeenCalledTimes(1);
});
it("what finds no room is in the menu, with a mark on it: a diamond for what waits, a dot for a new preview", () => {
  wide(320); const run = vi.fn(), onOpen = vi.fn(), go = vi.fn(), ended = { label: "Resume", run }, all = { overview: true, review: true, go };
  const s = show({}, { relaunch: ended, phone: phone({ ...all, open: "review", pane: { waits: false, more: false } }), previewNew: true });
  expect(tabs()).toEqual(["PR review*", "Terminal"]); expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
  const more = screen.getByRole("button", { name: "More about Search page. New preview" }); expect(more.className).toContain("m2-stage-new"); fireEvent.click(more);
  const entries = s.actions.openAgentMenu.mock.lastCall![4]; expect(entries.map((entry: { label: string }) => entry.label)).toEqual(["Preview, new", "Overview"]); entries[1].run(); expect(go).toHaveBeenCalledExactlyOnceWith("overview"); cleanup();
  const q = show({}, { phone: phone({ ...all, pane: { waits: false, more: false } }), own: { count: 2, onOpen } });
  const waits = screen.getByRole("button", { name: "More about Search page. 2 waiting" }); expect(waits.className).toContain("m2-stage-waits"); fireEvent.click(waits);
  const [line] = q.actions.openAgentMenu.mock.lastCall![4]; expect(line.label).toBe("Waiting, 2"); line.run(); expect(onOpen).toHaveBeenCalledTimes(1);
});
it("the order is made anew for another agent, and when the phone is turned", () => {
  wide(430); const props = { color: 2, now: { connection: null, problem: null, tokens: null }, actions: { openAgentMenu: vi.fn(), openComputers: vi.fn(), openPreview: vi.fn(), openReview: vi.fn() } };
  const bar = (session: object, overview: boolean) => <StageBar {...props} tile={{ ...tile, session: session as Session }} phone={phone({ overview })} />, fig = { id: "fig", bridgeId: "b1" }, more = { preview: { id: "p" }, pullRequestUrl: session.pullRequestUrl };
  const { rerender } = render(bar(fig, true)); rerender(bar({ ...fig, ...more }, true)); expect(tabs()).toEqual(["PR review", "Preview", "Overview", "Terminal*"]);
  rerender(bar({ ...more, id: "plum", bridgeId: "b1" }, true)); expect(tabs()).toEqual(["PR review", "Overview", "Preview", "Terminal*"]);
  act(() => { wide(320); window.dispatchEvent(new Event("resize")); }); expect(tabs()).toEqual(["Overview", "Preview", "Terminal*"]);
});
it("a preview that arrives while somebody types marks the menu, and comes into the bar afterwards", () => {
  wide(390); const bare = { id: "s1", bridgeId: "b1" } as Session, both = { tile: { ...tile, session: { ...bare, preview: { id: "p" } } as unknown as Session }, previewNew: true }, base = { color: 2, now: { connection: null, problem: null, tokens: null }, actions: { openAgentMenu: vi.fn(), openComputers: vi.fn(), openPreview: vi.fn(), openReview: vi.fn() } };
  const { rerender } = render(<StageBar {...base} tile={{ ...tile, session: bare }} phone={phone({ typing: true })} />);
  rerender(<StageBar {...base} {...both} phone={phone({ typing: true, pane: { waits: false, more: false } })} />); expect(tabs()).toEqual([]); expect(screen.getByRole("button", { name: "More about Search page. New preview" })).toBeTruthy();
  rerender(<StageBar {...base} {...both} phone={phone({ pane: { waits: false, more: false } })} />); expect(tabs()).toEqual(["Preview, new", "Terminal*"]); expect(screen.getByRole("button", { name: "More about Search page" })).toBeTruthy();
});

it("keeps its rules under .m2", () => {
  const css = readFileSync("src/components/map/stage.css", "utf8").replace(/\/\*[^]*?\*\//g, "").replace(/@\w+ \([^)]*\) \{/g, "");
  // `data-side` is on the page only while the map shows two terminals.
  for (const [, selectors] of css.matchAll(/([^{}]+)\{/g)) for (const one of selectors.split(",")) expect(one.trim()).toMatch(/^(\.m2[ .]|\[data-side)/);
});

it("says over a terminal what is wrong with other computers, and leads to the map", () => {
  const elsewhere = { text: "Offline: Moss", detail: "Moss is offline." }, s = show({}, { elsewhere });
  const press = screen.getByRole("button", { name: "Moss is offline. Back to the map" }); expect(press.textContent).toBe("Offline: Moss"); expect(press.title).toBe("Moss is offline. Back to the map");
  fireEvent.click(press); expect(s.onBack).toHaveBeenCalledTimes(1);
  cleanup(); show(); expect(names().join()).not.toContain("offline");
});
it("keeps the terminal's own trouble in front", () => {
  const { container } = show({}, { elsewhere: { text: "Offline: Moss", detail: "Moss is offline." }, now: { connection: null, problem: "Not connected", tokens: null } });
  expect(screen.getByRole("status").textContent).toBe("Not connected"); expect(container.querySelector(".m2-stage-problem ~ .m2-stage-elsewhere")).toBeTruthy();
});

it.each([["checking", "Checking connection"], ["reconnecting", "Reconnecting"]] as const)("says %s of the line to its computer, after what the terminal says itself, and not of one that is offline", (line, words) => {
  const computer = { id: "b1", name: "Heron", path: "relay" as const, line }, quiet = { connection: null, problem: null, tokens: null };
  show({ computer }, { now: quiet }); expect(screen.getByRole("status").textContent).toBe(words); expect(names()).toContain(`Heron, ${words}`); expect(screen.queryByText("working, 3 of 4")).toBeNull(); cleanup();
  show({ computer }, { now: { ...quiet, connection: "Encrypted relay", problem: "Not connected" } }); expect(screen.getByRole("status").textContent).toBe("Not connected"); expect(names()).toContain("Heron, Encrypted relay"); cleanup();
  show({ computer: { ...computer, path: "offline" } }, { now: quiet }); expect(screen.queryByText(words)).toBeNull(); expect(names()).toContain("Heron, Offline");
});

it("lets the inbox come and go left of the computer, and the keyboard stays where it is", () => {
  const bar = (count: number) => <StageBar tile={tile} color={2} now={{ connection: null, problem: null, tokens: null }} onBack={() => {}} others={{ count, onOpen: () => {} }}
    elsewhere={{ text: "Moss is offline", detail: "Moss is offline." }} actions={{ openAgentMenu: vi.fn(), openComputers: vi.fn(), openPreview: vi.fn(), openReview: vi.fn() }} />;
  const { rerender } = render(bar(0)), computer = screen.getByRole("button", { name: "Heron, Encrypted relay" }); computer.focus();
  const right = ["Heron, Encrypted relay", "Preview", "Pull request", "More about Search page"];
  expect(names()).toEqual(["Back to the map", "Moss is offline. Back to the map", ...right]);
  for (const [count, words] of [[9, "9 other agents wait for you"], [10, "10 other agents wait for you"]] as const) {
    rerender(bar(count)); expect(names()).toEqual([`Back to the map. ${words}`, "Moss is offline. Back to the map", words, ...right]); expect(document.activeElement).toBe(computer);
  }
  rerender(bar(0)); expect(names().slice(2)).toEqual(right); expect(document.activeElement).toBe(computer);
});

it("shows what waits of this agent, and that its preview is new", () => {
  const onOpen = vi.fn(), s = show({}, { own: { count: 2, onOpen }, previewNew: true });
  s.press("2 open questions or messages of Search page"); expect(onOpen).toHaveBeenCalledOnce(); s.press("Preview, new"); expect(s.actions.openPreview).toHaveBeenCalledExactlyOnceWith("s1");
  cleanup(); show(); expect(screen.queryByRole("button", { name: /open question/ })).toBeNull(); expect(screen.getByRole("button", { name: "Preview" })).toBeTruthy();
});

it("offers the closed Overview, with what must not be missed, and says what became of an answer", () => {
  const onOpen = vi.fn(), s = show({}, { overview: { count: 2, blocked: true, said: { message: "Answer delivered to Plum.", warn: false }, onOpen } });
  expect(screen.getByRole("status").textContent).toBe("Answer delivered to Plum."); s.press("Overview, 2 open requests, an agent is blocked"); expect(onOpen).toHaveBeenCalledOnce();
  cleanup(); show(); expect(screen.queryByRole("button", { name: /^Overview/ })).toBeNull();
});
