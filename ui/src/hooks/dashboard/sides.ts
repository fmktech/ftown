/*
 * Which agents stand beside each other. Up to four places: left (0), right (1), below right (2), below left (3), which is also the way round for the
 * keyboard. Each has a terminal of its own that is never made anew while something is open there. Without a second agent only one place is used, and
 * everything is as with one terminal. How many places there are is the length of `ids`.
 */
export type Place = 0 | 1 | 2 | 3;
/** With two places: the other one. */
export const otherPlace = (place: Place): Place => (place === 0 ? 1 : 0);
export const placesOf = ({ ids }: Pick<Sides, "ids">): Place[] => ids.map((_, place) => place as Place);
/** Where agents stand, without the active one. */
export const besides = (sides: Pick<Sides, "ids" | "active">): Place[] => placesOf(sides).filter(place => place !== sides.active && sides.ids[place] !== null);

export interface Sides {
  /** An agent stands in one place only. */
  ids: ReadonlyArray<string | null>;
  /** The place with the keyboard. It is always one that is seen: a hidden one never gets another agent. */
  active: Place;
  /** The other places are kept, but not shown: the map is in front, or was since, and text waits there. */
  parked: boolean;
  /** Goes up whenever the person asked for an agent or a place. Only then the keyboard may move. */
  asked: number;
}
export const noSides = (places: 2 | 4): Sides => ({ ids: Array<null>(places).fill(null), active: 0, parked: false, asked: 0 });
export const NO_SIDES: Sides = noSides(2);

const put = (ids: Sides["ids"], place: Place, id: string | null): Sides["ids"] => ids.map((old, at) => (at === place ? id : old));
/** The next free place beside the active one; none when all are taken. */
function freeBeside({ ids, active }: Pick<Sides, "ids" | "active">): Place | undefined {
  return placesOf({ ids }).find(place => place !== active && ids[place] === null);
}
/** Where an agent opens: where it stands already, else in the active place, or beside it. With all places taken: of two in the other one, of four in the active one. */
export function placeFor({ ids, active }: Sides, id: string, beside = false): Place {
  const at = ids.indexOf(id);
  if (at >= 0) return at as Place;
  return beside && ids[active] ? freeBeside({ ids, active }) ?? (ids.length === 2 ? otherPlace(active) : active) : active;
}
export function openAt(sides: Sides, id: string, beside = false): Sides {
  const place = placeFor(sides, id, beside);
  return { ids: put(sides.ids, place, id), active: place, parked: sides.parked && place === sides.active, asked: sides.asked + 1 };
}
/** To a place where an agent stands. */
export const goTo = (sides: Sides, place: Place): Sides => (sides.ids[place] ? { ...sides, active: place, parked: sides.parked && place === sides.active, asked: sides.asked + 1 } : sides);
/** The focus went there by itself, by a click for example. */
export const focused = (sides: Sides, place: Place): Sides => (sides.active === place || !sides.ids[place] ? sides : { ...sides, active: place, parked: false });
/** Who takes the room of a place: the one above or below it, else the next one round. */
const HEIR: Record<Place, readonly Place[]> = { 0: [3, 1, 2], 1: [2, 0, 3], 2: [1, 3, 0], 3: [0, 2, 1] };
/** Empties a place. The neighbour that takes its room is active then, if it was the active one. `asked` stays: who closes one says where the keyboard goes. */
export function empty(sides: Sides, place: Place): Sides {
  if (!sides.ids[place]) return sides;
  const ids = put(sides.ids, place, null), active = place !== sides.active ? sides.active : HEIR[place].find(next => ids[next]) ?? 0;
  return { ...sides, ids, active, parked: sides.parked && place !== sides.active && besides({ ids, active }).length > 0 };
}
/** The next one round, for the key; the active one itself when it is alone. */
export function nextPlace({ ids, active }: Pick<Sides, "ids" | "active">): Place {
  for (let step = 1; step < ids.length; step++) { const place = (active + step) % ids.length as Place; if (ids[place]) return place; }
  return active;
}
/** All at once, as they were before a reload or a step in the browser's history. Others may still be missing. */
export const restore = (sides: Sides, ids: Sides["ids"], active: Place): Sides => ({ ids, active, parked: false, asked: sides.asked + 1 });
/** A missing one came: it takes a free place and nothing else changes. */
export function addBeside(sides: Sides, id: string): Sides {
  const place = sides.ids.includes(id) || !sides.ids[sides.active] ? undefined : freeBeside(sides);
  return place === undefined ? sides : { ...sides, ids: put(sides.ids, place, id), parked: false };
}
export const park = (sides: Sides): Sides => (sides.parked || !besides(sides).length ? sides : { ...sides, parked: true });
