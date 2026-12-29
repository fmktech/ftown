/*
 * Which agents stand beside each other. Two places, left (0) and right (1): each has a terminal of its own that is never made anew while
 * something is open there. Without a second agent only one place is used, and everything is as with one terminal.
 */
export type Place = 0 | 1;
export const otherPlace = (place: Place): Place => (place === 0 ? 1 : 0);

export interface Sides {
  /** An agent stands in one place only. */
  ids: readonly [string | null, string | null];
  /** The place with the keyboard. It is always one that is seen: a hidden one never gets another agent. */
  active: Place;
  /** The other place is kept, but not shown: the map is in front, or was since, and text waits there. */
  parked: boolean;
  /** Goes up whenever the person asked for an agent or a place. Only then the keyboard may move. */
  asked: number;
}
export const NO_SIDES: Sides = { ids: [null, null], active: 0, parked: false, asked: 0 };

const put = (ids: Sides["ids"], place: Place, id: string | null): Sides["ids"] => (place === 0 ? [id, ids[1]] : [ids[0], id]);
/** Where an agent opens: where it stands already, else in the active place, or beside it. */
export function placeFor({ ids, active }: Sides, id: string, beside = false): Place {
  const at = ids.indexOf(id);
  return at >= 0 ? at as Place : beside && ids[active] ? otherPlace(active) : active;
}
export function openAt(sides: Sides, id: string, beside = false): Sides {
  const place = placeFor(sides, id, beside);
  return { ids: put(sides.ids, place, id), active: place, parked: sides.parked && place === sides.active, asked: sides.asked + 1 };
}
/** To a place where an agent stands. */
export const goTo = (sides: Sides, place: Place): Sides => (sides.ids[place] ? { ...sides, active: place, parked: sides.parked && place === sides.active, asked: sides.asked + 1 } : sides);
/** The focus went there by itself, by a click for example. */
export const focused = (sides: Sides, place: Place): Sides => (sides.active === place || !sides.ids[place] ? sides : { ...sides, active: place, parked: false });
/** Empties a place. The other one is active then, if somebody stands there. `asked` stays: who closes one says where the keyboard goes. */
export function empty(sides: Sides, place: Place): Sides {
  if (!sides.ids[place]) return sides;
  const ids = put(sides.ids, place, null), rest = otherPlace(place);
  return { ...sides, ids, parked: false, active: place !== sides.active ? sides.active : ids[rest] ? rest : 0 };
}
/** Both at once, as they were before a reload or a step in the browser's history. The second may still be missing. */
export const restore = (sides: Sides, ids: Sides["ids"], active: Place): Sides => ({ ids, active, parked: false, asked: sides.asked + 1 });
/** The missing one of the two came: it takes its place and nothing else changes. */
export const addBeside = (sides: Sides, id: string): Sides => (sides.ids.includes(id) || !sides.ids[sides.active] || sides.ids[otherPlace(sides.active)] ? sides : { ...sides, ids: put(sides.ids, otherPlace(sides.active), id), parked: false });
export const park = (sides: Sides): Sides => (sides.parked || !sides.ids[otherPlace(sides.active)] ? sides : { ...sides, parked: true });
