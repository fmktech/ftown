import { expect, it } from "vitest";
import { phoneRoom, phoneRow, type PhonePlace, type PhoneRow, type PhoneView } from "./phone-places";

const of = (...places: PhonePlace[]) => new Set<PhonePlace>(["terminal", ...places]);
const ALL = of("preview", "overview", "review"), row = (offered: ReadonlySet<PhonePlace>, open: PhoneView, room: number, before: PhoneRow | null = null, typing = false) => phoneRow(before, "fig", offered, open, room, typing);

it("has room for three buttons at 320 px, four at 375 and 390, five at 430", () => expect([320, 375, 390, 430, 700].map(phoneRoom)).toEqual([3, 4, 4, 5, 5]));

it("lets the review give way first, then the Overview, never the open one and never the terminal", () => {
  expect(row(ALL, "terminal", 4).slots).toEqual(["terminal", "preview", "overview", "review"]);
  expect(row(ALL, "terminal", 3).slots).toEqual(["terminal", "preview", "overview"]);
  expect(row(ALL, "review", 3).slots).toEqual(["terminal", "preview", "review"]);
  expect(row(ALL, "overview", 3).slots).toEqual(["terminal", "preview", "overview"]);
  expect(row(new Set([...ALL, "relaunch" as const]), "review", 3).slots).toEqual(["terminal", "review", "relaunch"]);
});

it("moves no button when others come and go, in whatever order", () => {
  let now = row(of("review"), "terminal", 4); expect(now.slots).toEqual(["terminal", "review"]);
  const at = (place: PhonePlace) => now.slots.indexOf(place);
  for (const offered of [of("review", "preview"), of("review"), of("review", "overview"), ALL, of("overview"), ALL]) {
    const before = now; now = row(offered, "terminal", 4, before);
    for (const place of before.slots) expect(at(place)).toBe(before.slots.indexOf(place));
  }
  expect(now.slots).toEqual(["terminal", "review", "preview", "overview"]);
  // Another agent: the order is made anew.
  expect(phoneRow(now, "plum", ALL, "terminal", 4, false).slots).toEqual(["terminal", "preview", "overview", "review"]);
});

it("puts a newcomer into a gap when the row is full", () => {
  const ended = row(new Set([...of("preview"), "relaunch" as const]), "terminal", 3); expect(ended.slots).toEqual(["terminal", "preview", "relaunch"]);
  expect(row(of("preview", "overview"), "terminal", 3, ended).slots).toEqual(["terminal", "preview", "overview"]);
});

it("lets nothing in while somebody types, and nothing where there is no room", () => {
  const start = row(of(), "terminal", 3); expect(row(of("preview"), "terminal", 3, start, true)).toBe(start);
  const full = row(of("preview", "review"), "terminal", 3); expect(row(ALL, "terminal", 3, full)).toBe(full);
});

it("gives one that is opened from the menu the very place of the one that gives way, or a gap", () => {
  const full = row(ALL, "terminal", 3);
  expect(row(ALL, "review", 3, full).slots).toEqual(["terminal", "preview", "review"]);
  expect(row(of("overview", "review"), "review", 3, full).slots).toEqual(["terminal", "review", "overview"]);
});
