import type { MapModel } from "./types";

type Waiting = MapModel["waiting"];
/** A project that is not shown, with everybody in it. */
export interface HiddenProject { name: string; sessions: readonly string[] }
export interface HiddenWaiting { /** Those in which somebody waits, in the order of the list. */ projects: string[]; /** Each agent once, also when it waits for two reasons. */ sessions: string[] }

/** Who waits for the person in a project that is not shown. */
export function hiddenWaiting(waiting: Waiting, hidden: readonly HiddenProject[], kind?: keyof Waiting): HiddenWaiting {
  const ids = new Set(kind ? waiting[kind] : [...waiting.question, ...waiting.review, ...waiting.stuck]);
  const found = hidden.map(({ name, sessions }) => ({ name, sessions: sessions.filter(id => ids.has(id)) })).filter(({ sessions }) => sessions.length > 0);
  return { projects: found.map(({ name }) => name), sessions: found.flatMap(({ sessions }) => sessions) };
}

export const hiddenWords = ({ projects, sessions }: HiddenWaiting) =>
  `${sessions.length} waiting ${sessions.length === 1 ? "agent is" : "agents are"} in ${projects.length === 1 ? "a hidden project" : "hidden projects"}`;
