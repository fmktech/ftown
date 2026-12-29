import { expect, it } from "vitest";
import { addBeside, besides, empty, focused, goTo, nextPlace, NO_SIDES, noSides, openAt, otherPlace, park, placeFor, restore, type Sides } from "./sides";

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

/* Four places: left, right, below right, below left. */
const four = ["plum", "pear", "date"].reduce((sides, id) => openAt(sides, id, true), openAt(noSides(4), "fig"));
it("four: the third opens below the right one, the fourth below the left one, and nobody moves", () => {
  expect(four).toMatchObject({ ids: ["fig", "plum", "pear", "date"], active: 3 });
  const third = openAt(goTo(openAt(openAt(noSides(4), "fig"), "plum", true), 0), "pear", true); expect(third).toMatchObject({ ids: ["fig", "plum", "pear", null], active: 2 });
});
it("four: one more opens in the place with the keyboard, beside or not", () => {
  for (const beside of [false, true]) expect(openAt(goTo(four, 1), "lime", beside)).toMatchObject({ ids: ["fig", "lime", "pear", "date"], active: 1 });
});
it("four: who closes one is at the neighbour that takes the room, above or below first", () => {
  for (const [place, heir] of [[0, 3], [1, 2], [2, 1], [3, 0]] as const) expect(empty(goTo(four, place), place).active).toBe(heir);
  expect(empty(goTo(empty(four, 3), 0), 0)).toMatchObject({ ids: [null, "plum", "pear", null], active: 1 });
  expect(empty(goTo(four, 1), 3).active).toBe(1);
});
it("four: the key goes round over those that are there", () => {
  const round = (sides: Sides) => { const seen = [sides.active as number]; for (let now = goTo(sides, nextPlace(sides)); now.active !== seen[0]; now = goTo(now, nextPlace(now))) seen.push(now.active); return seen; };
  expect(round(goTo(four, 0))).toEqual([0, 1, 2, 3]); expect(round(goTo(empty(four, 1), 0))).toEqual([0, 2, 3]); expect(nextPlace(openAt(noSides(4), "fig"))).toBe(0);
});
it("four: behind the map each hidden one can go alone, the rest stays hidden", () => {
  const parked = park(goTo(four, 0)); expect(besides(parked)).toEqual([1, 2, 3]);
  const less = empty(parked, 2); expect(less).toMatchObject({ ids: ["fig", "plum", null, "date"], active: 0, parked: true });
  expect(empty(empty(less, 1), 3)).toMatchObject({ ids: ["fig", null, null, null], active: 0, parked: false });
});
it("four: whatever happens, nobody stands twice, and the active place is never empty beside another", () => {
  let sides = noSides(4), seed = 11;
  const pick = (count: number) => (seed = (seed * 48_271) % 2_147_483_647) % count, names = ["fig", "plum", "pear", "date", "lime"];
  for (let step = 0; step < 20_000; step++) {
    const id = names[pick(5)], place = pick(4) as 0 | 1 | 2 | 3, before = sides;
    sides = [() => openAt(sides, id), () => openAt(sides, id, true), () => goTo(sides, place), () => focused(sides, place), () => empty(sides, place), () => park(sides), () => addBeside(sides, id)][pick(7)]();
    const there = sides.ids.filter(Boolean); expect(sides.ids).toHaveLength(4); expect(new Set(there).size).toBe(there.length);
    if (there.length) expect(sides.ids[sides.active]).not.toBeNull();
    if (sides.parked) expect(besides(sides).length).toBeGreaterThan(0);
    // A hidden one keeps its agent, or is emptied. It never gets another one.
    if (before.parked && sides.parked) for (const at of besides(sides)) expect(sides.ids[at]).toBe(before.ids[at]);
  }
});
