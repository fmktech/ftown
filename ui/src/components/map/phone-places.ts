/* What stands in the one bar of a phone, between the name and "…". Nothing moves under a finger: see each rule. */

/** From the right to the left. "relaunch" is a button, the others are views of the agent. */
const ORDER = ["terminal", "preview", "overview", "review", "relaunch"] as const;
export type PhonePlace = (typeof ORDER)[number];
export type PhoneView = Exclude<PhonePlace, "relaunch">;
/** Who gives way first where there is no room. It is a line in the menu then. */
const GIVES_WAY: readonly PhonePlace[] = ["review", "overview", "preview"];

/** `slots`: from the right. One that is no longer offered keeps its slot, as a gap. */
export interface PhoneRow { key: string; slots: readonly PhonePlace[] }

/** For how many buttons there is room: the way back, "…" and 100 px for the name and the edges are taken. Wider bars show the computer and those who wait, too. */
export const phoneRoom = (width: number) => Math.min(ORDER.length, Math.max(3, Math.floor((width - 188 - (width > 480 ? 112 : 0)) / 44)));

/** `key`: the agent, and what turns the whole row about, as the width. Only with a new one the order is made anew. */
export function phoneRow(before: PhoneRow | null, key: string, offered: ReadonlySet<PhonePlace>, open: PhoneView, room: number, typing: boolean): PhoneRow {
  const givesWay = (slots: readonly PhonePlace[]) => slots.indexOf(GIVES_WAY.find(place => place !== open && slots.includes(place))!);
  if (before?.key !== key) {
    const slots = ORDER.filter(place => offered.has(place));
    while (slots.length > room) slots.splice(givesWay(slots), 1);
    return { key, slots };
  }
  const slots = [...before.slots];
  /** Beside the name, or with a full row into a gap: so no other button moves. */
  const enter = (place: PhonePlace) => {
    const gap = slots.findIndex(other => !offered.has(other));
    if (slots.length < room) slots.push(place); else if (gap >= 0) slots[gap] = place; else return false;
    return true;
  };
  // Not while somebody types.
  if (!typing) for (const place of ORDER) if (offered.has(place) && !slots.includes(place)) enter(place);
  // The one that is open always has its button: opened from the menu it takes the very place of the one that gives way.
  if (offered.has(open) && !slots.includes(open) && !enter(open)) slots[givesWay(slots)] = open;
  return slots.length === before.slots.length && slots.every((place, at) => place === before.slots[at]) ? before : { key, slots };
}
