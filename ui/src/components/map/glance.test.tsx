// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { demoGlance, demoInput, largeDemo, smallDemo } from "./demo";
import { BoardCard, GlanceRows, TalkCard } from "./Glance";
import { ACTIVE_MS, columnsOf } from "./digest-lines";
import { BOARD, chooseArrangement, layoutMap } from "./layout";
import { Ties } from "./Lines";
import { buildMapModel } from "./model";
import type { Box, MapActions, MapGlance, MapModel } from "./types";

afterEach(cleanup);
const model = (glance?: Partial<MapGlance>, unfolded: string[] = [], demo = smallDemo()) => buildMapModel({ ...demoInput(demo, unfolded), ...(glance && { glance: demoGlance(glance) }) });
const project = (map: MapModel, name: string) => map.projects.find(item => item.name === name)!;
const NOW = demoGlance().now;

it("shows board and discussion only where something happened lately, or somebody answered", () => {
  const map = model({}), shown = map.projects.map(({ name, board, talk }) => [name, !!board, !!talk]);
  expect(shown).toEqual([["Lantern", true, true], ["Kiosk", false, false], ["Tidepool", false, true]]);
  const last = Date.parse(demoGlance().digests.get("Lantern")!.board!.changedAt!);
  expect(project(model({ now: last + ACTIVE_MS - 1 }), "Lantern").board).toBeTruthy(); expect(project(model({ now: last + ACTIVE_MS }), "Lantern").board).toBeUndefined();
  // An answer stays until it was read, however old.
  const later = NOW + 5 * ACTIVE_MS; expect(project(model({ now: later }), "Tidepool").talk!.answered).toBeTruthy(); expect(project(model({ now: later, read: new Set(["p-4"]) }), "Tidepool").talk).toBeUndefined();
  expect(project(model({ boards: false }), "Lantern").board).toBeUndefined(); expect(project(model({ talks: false }), "Tidepool").talk).toBeUndefined();
});
it("ties a ticket to the tile that stands for its agent, in this project only", () => {
  const agents = (map: MapModel) => project(map, "Lantern").board!.columns.flatMap(column => column.tickets.flatMap(ticket => ticket.agents));
  expect(agents(model({}))).toEqual(["l0", "l0", "l0"]); expect(agents(model({}, ["l0"]))).toEqual(["l1", "l2", "l3"]);
  const digests = new Map(demoGlance().digests), lantern = structuredClone(digests.get("Lantern")!); lantern.board!.tickets[0].sessionIds = ["k1", "gone", "l1", "l1"]; digests.set("Lantern", lantern);
  expect(agents(model({ digests }, ["l0"]))).toEqual(["l1", "l2", "l3"]);
  // Agents of a project that was read before this one.
  digests.set("Tidepool", { ...digests.get("Tidepool")!, board: { ...lantern.board!, tickets: [{ ...lantern.board!.tickets[1], sessionIds: ["l0", "t2"] }] } });
  expect(project(model({ digests }), "Tidepool").board!.columns.flatMap(column => column.tickets[0]?.agents ?? [])).toEqual(["t2"]);
});
it("keeps the columns with tickets when there are too many", () => {
  const digests = new Map(demoGlance().digests), lantern = structuredClone(digests.get("Lantern")!); lantern.board!.columns = Array.from({ length: 9 }, (_, index) => ({ id: `c${index}`, label: `Column ${index}`, count: 1 })); lantern.board!.moreColumns = 2;
  lantern.board!.tickets.forEach((ticket, index) => { ticket.column = `c${6 + index}`; }); digests.set("Lantern", lantern);
  const { columns, more } = project(model({ digests }), "Lantern").board!; expect(columns.map(column => column.id)).toEqual(["c0", "c1", "c2", "c6", "c7", "c8"]); expect(more).toBe(5);
  const places = columnsOf({ count: 0, columns }, 706); expect(places.at(-1)!.x + places.at(-1)!.w).toBeCloseTo(706);
});
const apart = (a: Box, b: Box) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
it.each([["folded", smallDemo, []], ["unfolded", smallDemo, ["l0", "k0"]], ["with 60 agents", largeDemo, ["m0", "m2"]]] as const)("moves no agent inside its project and covers none, %s", (_, demo, open) => {
  const day = demo(), before = model(undefined, [...open], day), after = model({}, [...open], day), plan = chooseArrangement(before, 1400, 720), was = layoutMap(before, plan), is = layoutMap(after, plan);
  for (const [id, tile] of before.tiles) { const [a, b] = [was, is].map(map => { const area = map.areas.get(tile.project)!, box = map.tiles.get(id)!; return [box.x - area.x, box.y - area.y]; }); expect(b, id).toEqual(a); }
  const extra = [...is.boards.values(), ...is.talks.values()]; expect(extra.length).toBeGreaterThan(1);
  for (const [index, box] of extra.entries()) { for (const other of [...is.tiles.values(), ...extra.slice(index + 1)]) expect(apart(box, other)).toBe(true); expect([...is.areas.values()].some(area => box.x >= area.x && box.y >= area.y && box.x + box.w <= area.x + area.w && box.y + box.h <= area.y + area.h)).toBe(true); }
});
it("draws one dashed line for each column and agent", () => {
  const map = model({}, ["l0"]); const { container } = render(<Ties model={map} layout={layoutMap(map, chooseArrangement(map, 1400, 720))} />);
  expect(container.querySelectorAll("path")).toHaveLength(3); expect(container.innerHTML).not.toContain("NaN"); expect(BOARD.width).toBe(714);
});

const nothing = Object.fromEntries(["openBoard", "openTicket", "openTalk"].map(name => [name, vi.fn()])) as unknown as MapActions;
it("opens the board, a ticket and the thread, and tells the answer in words", () => {
  const map = model({}), lantern = project(map, "Lantern"), tidepool = project(map, "Tidepool");
  render(<><BoardCard project={lantern} now={lantern.board!} actions={nothing} /><TalkCard project={tidepool} now={tidepool.talk!} actions={nothing} /></>);
  fireEvent.click(screen.getByRole("button", { name: "Board" })); expect(nothing.openBoard).toHaveBeenCalledWith("Lantern", undefined);
  fireEvent.click(screen.getByRole("button", { name: /^Ticket Albums without a date, In progress/ })); expect(nothing.openTicket).toHaveBeenCalledWith("Lantern", "t-1", undefined);
  fireEvent.click(screen.getByRole("button", { name: "Tone of the website, answered you. Open the thread" })); expect(nothing.openTalk).toHaveBeenCalledWith("Tidepool", { channelId: "general", threadId: "th-2" }, undefined);
});
it("leads to the thread with the answer when that is another one, on the map and on the phone", () => {
  const digests = new Map(demoGlance().digests); digests.set("Tidepool", { ...digests.get("Tidepool")!, answered: { threadId: "th-9", postId: "p-9", createdAt: "" } });
  const tidepool = project(model({ digests }), "Tidepool"), { container } = render(<><TalkCard project={tidepool} now={tidepool.talk!} actions={nothing} /><GlanceRows project={tidepool} actions={nothing} /></>);
  for (const name of [/^Answered you in another thread/, /^answered you in another thread/]) { fireEvent.click(within(container).getByRole("button", { name })); expect(nothing.openTalk).toHaveBeenLastCalledWith("Tidepool", { threadId: "th-9", postId: "p-9" }, undefined); }
});
it("shows the texts of tickets and posts as text", () => {
  const bad = "<img src=x onerror=alert(1)> **bold** [a](javascript:alert(1))", digests = new Map(demoGlance().digests), lantern = structuredClone(digests.get("Lantern")!);
  lantern.board!.tickets[0].title = bad; lantern.board!.columns[1].label = bad; lantern.thread!.title = bad; lantern.thread!.posts[1].text = bad; lantern.thread!.posts[1].author.name = bad; digests.set("Lantern", lantern);
  const shown = project(model({ digests }), "Lantern"), { container } = render(<><BoardCard project={shown} now={shown.board!} actions={nothing} /><TalkCard project={shown} now={shown.talk!} actions={nothing} /><GlanceRows project={shown} actions={nothing} /></>);
  expect(container.querySelector("img, strong, a, script")).toBeNull(); expect(screen.getAllByText(bad).length).toBeGreaterThan(4);
});
