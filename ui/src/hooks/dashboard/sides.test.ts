import { expect, it } from "vitest";
import { addBeside, empty, focused, goTo, NO_SIDES, openAt, otherPlace, park, placeFor, restore, type Sides } from "./sides";

const two = openAt(openAt(NO_SIDES, "fig"), "plum", true);

it("one agent after the other stays in one place, as with one terminal", () => {
  const next = openAt(openAt(NO_SIDES, "fig"), "plum");
  expect(next).toMatchObject({ ids: ["plum", null], active: 0 });
});
it("opens beside the active one, and the first agent never goes beside nothing", () => {
  expect(two).toMatchObject({ ids: ["fig", "plum"], active: 1 });
  expect(openAt(NO_SIDES, "fig", true)).toMatchObject({ ids: ["fig", null], active: 0 });
});
it("goes to an agent that stands somewhere already", () => {
  expect(openAt(two, "fig")).toMatchObject({ ids: ["fig", "plum"], active: 0 });
  expect(openAt(two, "fig", true)).toMatchObject({ ids: ["fig", "plum"], active: 0 });
});
it("the one that is left is active and keeps its place", () => {
  expect(empty(two, 1)).toMatchObject({ ids: ["fig", null], active: 0 });
  const right = empty(two, 0);
  expect(right).toMatchObject({ ids: [null, "plum"], active: 1 });
  expect(openAt(right, "pear")).toMatchObject({ ids: [null, "pear"], active: 1 });
  expect(openAt(right, "pear", true)).toMatchObject({ ids: ["pear", "plum"], active: 0 });
  expect(empty(right, 1)).toMatchObject({ ids: [null, null], active: 0 });
});
it("a parked one is not active, gets no other agent, and comes back when it is asked for", () => {
  const parked = park(two);
  expect(parked).toMatchObject({ active: 1, parked: true });
  expect(openAt(parked, "pear")).toMatchObject({ ids: ["fig", "pear"], active: 1, parked: true });
  expect(openAt(parked, "fig")).toMatchObject({ ids: ["fig", "plum"], active: 0, parked: false });
});
it("only what the person asks for moves the keyboard", () => {
  expect(empty(two, 1).asked).toBe(two.asked); expect(focused(two, 0).asked).toBe(two.asked); expect(park(two).asked).toBe(two.asked);
  const alone = restore(NO_SIDES, ["fig", null], 0);
  expect(addBeside(alone, "plum")).toMatchObject({ ids: ["fig", "plum"], active: 0, asked: alone.asked });
  expect(goTo(two, 0).asked).toBe(two.asked + 1); expect(goTo(alone, 1)).toBe(alone);
});
it("whatever happens, nobody stands twice and the active place is not the empty one of two", () => {
  let sides: Sides = NO_SIDES, seed = 7;
  const pick = (count: number) => (seed = (seed * 48_271) % 2_147_483_647) % count, names = ["fig", "plum", "pear"];
  for (let step = 0; step < 20_000; step++) {
    const id = names[pick(3)], place = pick(2) as 0 | 1, before = sides;
    sides = [() => openAt(sides, id), () => openAt(sides, id, true), () => goTo(sides, place), () => focused(sides, place), () => empty(sides, place), () => park(sides), () => addBeside(sides, id)][pick(7)]();
    expect(sides.ids[0] === null || sides.ids[0] !== sides.ids[1]).toBe(true);
    if (sides.ids[0] || sides.ids[1]) expect(sides.ids[sides.active]).not.toBeNull();
    // Hidden, it is left alone: only going there, or closing it, changes it.
    if (before.parked && sides.parked) expect(sides.ids[otherPlace(sides.active)]).toBe(before.ids[otherPlace(before.active)]);
    expect(placeFor(sides, id)).toBe(sides.ids.includes(id) ? sides.ids.indexOf(id) : sides.active);
  }
});
