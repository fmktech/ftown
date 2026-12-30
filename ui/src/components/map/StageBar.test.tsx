// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Session } from "@/types";
import { StageBar, type StageBarProps } from "./StageBar";
import type { MapTile } from "./types";

afterEach(cleanup);
const session = { id: "s1", bridgeId: "b1", pullRequestUrl: "https://github.com/acme/shop/pull/8", preview: { id: "p" } } as unknown as Session;
const tile: MapTile = { session, project: "Lantern", name: "Search page", state: "working", stateText: "working, 3 of 4", sentence: "Writing the tests", progress: { done: 3, total: 4 }, computer: { id: "b1", name: "Heron", path: "relay" }, children: [], below: [], unfolded: false, notes: [] };
function show(change: Partial<MapTile> = {}, props: Partial<StageBarProps> = {}) {
  const actions = { openAgentMenu: vi.fn(), openComputers: vi.fn(), openPreview: vi.fn(), openReview: vi.fn() }, onBack = vi.fn(), onSplit = vi.fn();
  const { container } = render(<StageBar tile={{ ...tile, ...change }} color={2} look="light" now={{ connection: "Encrypted relay", problem: null, tokens: "184.0K in · 21.4K out" }} actions={actions} onBack={onBack} onSplit={onSplit} {...props} />);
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
  const bar = (count: number) => <StageBar tile={tile} color={2} look="light" now={{ connection: null, problem: null, tokens: null }} onBack={() => {}} others={{ count, onOpen: () => {} }}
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
