"use client";

import type { Skill, SkillReach } from "../../../bridge/src/skills-protocol";
import { skillKeptText, isUnknownReach, skillGoesToLines, SKILL_SYNC_TEXT, skillComputersText, skillReachText, skillSides, type SkillComputer, type SkillRow } from "../../../bridge/src/skills-matrix";
import type { SkillsComputer } from "@/hooks/useSkills";
import type { SkillAction } from "./SkillChangeDialog";
import { harnessLabel } from "./HarnessIcon";
import type { ShellType } from "@/types";

/** Two versions that stand against each other. The choice is made on `at`. */
export interface SkillQuestion { at: string; other: string; kind: "both" | "own"; /** Which of the two removed it. */ removed?: "here" | "there"; /** All computers with the version of `at`, and with that of `other`. */ holders: [string[], string[]]; /** Whom it is for on `at` and on `other`, when that differs. */ reach?: { here: SkillReach; there: SkillReach; only: boolean } }
/** Everywhere the same words for one that is on a list and not on the page. */
export const UNSHOWN_COMPUTER = "a computer that this page does not show";
const harnessOf = (id: string) => harnessLabel(id as ShellType) ?? id;
type Sync = NonNullable<Skill["sync"]>;

const syncs = (row: SkillRow): Array<{ id: string; sync: Sync }> => row.cells.flatMap(cell => { const sync = cell.copies.find(copy => copy.sync)?.sync; return sync ? [{ id: cell.computerId, sync }] : []; });

/** Every pair of versions once, on a computer that can carry out the choice when there is one. */
export function questionsOf(row: SkillRow, usable: (id: string) => boolean = () => true): SkillQuestion[] {
  const all = syncs(row);
  /** Computers with the same files have the same version; one without the skill has removed it. */
  const versionOf = (id: string): string => {
    const cell = row.cells.find(candidate => candidate.computerId === id);
    return cell?.state === "missing" ? "removed" : (cell?.copies.find(copy => copy.sync) ?? cell?.copies[0])?.hash ?? id;
  };
  // A choice made on one computer answers the question before the others have heard of it.
  const tells = (one: string, two: string, state: Sync["states"][number]["state"]) => all.some(({ id, sync }) => [one, two].every(side => side === id || sync.states.some(item => item.id === side && item.state === state)));
  const answered = (one: string, two: string) => tells(one, two, "sending") || (versionOf(one) === versionOf(two) && tells(one, two, "same"));
  const found = new Map<string, SkillQuestion & { side: string }>();
  for (const { id, sync } of all) for (const { id: other, state, removed, reach } of sync.states) {
    // It sees both sides itself, and says more about them.
    if (state === "different" && all.find(item => item.id === other)?.sync.states.some(item => item.id === id && item.state === "conflict")) continue;
    // That one removed it, but has a new skill of this name now, and asks about it.
    if (removed === "there" && all.find(item => item.id === other)?.sync.states.some(item => item.id === id && item.state === "here")) continue;
    // `different` is known only by name here: the other computer can see both. Without a copy there, it removed the skill.
    const question = state === "conflict" ? { at: id, other, kind: "both" as const, ...(removed && { removed }), ...(reach && { reach }) } : state === "here" ? { at: id, other, kind: "own" as const }
      : state === "different" && versionOf(other) === "removed" ? { at: other, other: id, kind: "both" as const, removed: "here" as const }
      : state === "different" ? { at: other, other: id, kind: "own" as const } : undefined;
    if (!question || answered(id, other)) continue;
    // Whom a skill is for belongs to its version when the two differ in that.
    // Nothing else differs: one whose files are not known here (off, or not on the page) has those of the other side.
    const files = (computer: string) => reach?.only && !row.cells.some(cell => cell.computerId === computer && cell.copies.length) ? versionOf(computer === question.at ? question.other : question.at) : versionOf(computer);
    const side = (computer: string, whom?: SkillReach) => `${files(computer)} ${whom ? JSON.stringify([whom.computers, whom.harnesses, whom.accounts].map(list => list === "all" ? list : [...list].sort())) : ""}`;
    const at = side(question.at, reach?.here);
    const key = [at, side(question.other, reach?.there)].sort().join("\n");
    const before = found.get(key);
    const same = before && before.side === at;
    const add = (list: string[], computer: string) => list.includes(computer) ? list : [...list, computer];
    const holders: SkillQuestion["holders"] = before ? same ? [add(before.holders[0], question.at), add(before.holders[1], question.other)] : [add(before.holders[1], question.at), add(before.holders[0], question.other)] : [[question.at], [question.other]];
    found.set(key, before && (usable(before.at) || !usable(question.at)) ? { ...before, holders: same ? holders : [holders[1], holders[0]] } : { ...question, holders, side: at });
  }
  return [...found.values()].map(({ side: _side, ...question }) => question);
}
/** Whether a change of this skill is still on its way between computers that are there. `ended`: it was ended everywhere. */
export function isUnderway(row: SkillRow, reachable: (id: string) => boolean, ended: boolean): boolean {
  const active = syncs(row).filter(({ id, sync }) => sync.computers !== null && reachable(id));
  const open = questionsOf(row);
  if (ended) return active.length > 0 && !open.length;
  return active.some(({ sync }) => sync.states.some(({ id, state }) => reachable(id) && (state === "sending" || state === "receiving" || state === "waiting" || (!open.length && (state === "conflict" || state === "here" || state === "different")))));
}
export const syncedComputers = (row: SkillRow, id: string): Sync["computers"] => syncs(row).find(item => item.id === id)?.sync.computers ?? null;
export const isSynced = (row: SkillRow): boolean => syncs(row).some(({ sync }) => sync.computers !== null);

const MARK: Partial<Record<Sync["states"][number]["state"], string>> = { same: "✓", conflict: "≠", different: "≠", here: "≠", refused: "!", outdated: "!", left: "–" };

/** Computers for which it does not matter which of two choices counts. */
function SameInBoth({ places }: { places: ReadonlyArray<{ ids: string[]; name: string }> }) {
  const hidden = places.filter(({ name }) => name === UNSHOWN_COMPUTER).length, computers = places.filter(({ ids }) => ids.length).length;
  const names = [...places.filter(({ ids, name }) => ids.length && name !== UNSHOWN_COMPUTER).map(({ name }) => name), ...hidden ? [hidden === 1 ? UNSHOWN_COMPUTER : `${hidden} computers that this page does not show`] : [], ...places.some(({ ids }) => !ids.length) ? ["Computers added later"] : []];
  if (places.length <= 3) return <p className="skill-equal">The same in both: {names.join(", ").replace(/, Computers added later$/, ", computers added later")}</p>;
  return <details className="skill-equal"><summary>The same in both: {computers} computers{computers < places.length && " and those added later"}</summary><ul>{names.map(name => <li key={name}>{name}</li>)}</ul></details>;
}

export function SkillSyncSection({ row, computers, known, blocked, act }: { row: SkillRow; computers: readonly SkillComputer[]; known: readonly SkillsComputer[];
  blocked: (id: string) => string | undefined; act: (action: SkillAction) => void }) {
  const nameOf = (id: string) => known.find(computer => computer.id === id)?.name ?? computers.find(computer => computer.id === id)?.name ?? UNSHOWN_COMPUTER;
  const all = syncs(row);
  const questions = questionsOf(row, id => !blocked(id));
  const active = all.filter(({ sync }) => sync.computers !== null);
  // What an online computer says is newer than what an earlier list says, and who has the newest version knows best who lacks it.
  const online = (id: string) => known.find(computer => computer.id === id)?.ready ?? true;
  const newest = (list: typeof active) => list.reduce<typeof active[number] | undefined>((best, item) => !best || (item.sync.at ?? 0) > (best.sync.at ?? 0) ? item : best, undefined);
  const lead = newest(active.filter(({ id }) => computers.find(computer => computer.id === id)?.status === "ready")) ?? active[0];
  const off = all.filter(({ sync }) => sync.computers === null && sync.off);
  if (!lead && !questions.length && !off.length) return null;
  const keepText = (id: string, reach: SkillQuestion["reach"]) => `${reach?.only ? "Use the choice of" : "Keep the one of"} ${nameOf(id)}`;
  /** Both sides are in the question then. */
  const disputed = questions.some(question => question.reach);
  /** The question asks about it already: said for that computer alone, it would be refused or leave the question. */
  const isAsked = (id: string) => questions.some(({ reach, holders }) => reach && [reach.here, reach.there].some((side, index) => isUnknownReach(side) && holders[index].includes(id)));
  const infoOf = (id: string) => { const computer = computers.find(computer => computer.id === id); return (computer?.inventory ?? computer?.last)?.harnesses; };
  const names = { nameOf, harnessOf, infoOf };
  const problems = all.filter(({ sync }) => sync.problem);
  return <section aria-label={`Sync of ${row.name}`}>
    <h4>Sync</h4>
    {questions.map(({ at, other, kind, removed, holders, reach }) => {
      const reason = blocked(at);
      const go = (keep: "here" | "there") => act({ kind: "pick", name: row.name, computer: { id: at, name: nameOf(at) }, other: { id: other, name: nameOf(other) }, keep, removed });
      // The one on the button comes first; from three on the others are a number.
      const [mine, theirs] = holders.map((ids, index) => { const first = index ? other : at; return ids.length > 2 ? `${nameOf(first)} and ${ids.length - 1} more computers` : [first, ...ids.filter(id => id !== first)].map(nameOf).join(" and "); });
      const [gone, changed] = removed === "here" ? [mine, theirs] : [theirs, mine];
      const sides = reach && skillSides(reach, names, holders.flat());
      // Only what differs stands in both choices. Without a visible difference all of it does.
      const unknown = reach ? [isUnknownReach(reach.here), isUnknownReach(reach.there)] : [], neither = !removed && unknown[0] && unknown[1];
      const anew = (id: string, over: string, text: string) => <button type="button" className="btn-ghost" disabled={!!blocked(id)} title={blocked(id) || undefined} onClick={() => act({ kind: "share", name: row.name, computer: { id, name: nameOf(id) }, other: { id: over, name: nameOf(over) }, anew: true })}>{text}</button>;
      const equal = sides?.some(place => place.differs) ? sides.filter(place => !place.differs) : [];
      const use = (keep: "here" | "there") => <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(keep)}>{keepText(keep === "here" ? at : other, reach)}</button>;
      return <div key={`${at} ${other}`} className="skill-question" role="group" aria-label={`Your choice for ${row.name}`}>
        <strong>{removed ? "Keep it or delete it?" : reach?.only ? "Who gets this skill?" : "Choose a version"}</strong>
        <p>{removed ? `Removed on ${gone}, but changed on ${changed} meanwhile. The changed one is still there.` : kind === "own" ? `${mine} has another skill of this name than the one on ${theirs}. Nothing was replaced.`
          : reach?.only ? "The files are the same, but your computers do not agree on who gets them. Nothing was changed. Choose what is right for all."
          : `It was changed on two computers while they were apart: one version is on ${mine}, the other on ${theirs}. Nothing was replaced.${reach ? " They also do not agree on who gets the skill." : ""}`}</p>
        {sides ? <div className="skill-choices">{(["here", "there"] as const).map((side, index) => <section key={side} aria-label={`The choice of ${index ? theirs : mine}`}>
          <h5>The choice of {index ? theirs : mine}</h5>
          <ul>{sides.filter(place => !equal.includes(place)).map(({ ids, name, differs, ...both }) => { const { text, gets, loses } = both[side], changes = !ids.some(id => holders[index].includes(id)) || !ids.length; return <li key={ids.join() || "later"} data-differs={differs || undefined}><strong>{name}</strong><span>{text}</span>
            {/* What a computer has now is the choice it holds: only the other one changes something there. */}
            {changes && gets.length > 0 && <span data-change="gets"><span aria-hidden="true">+</span><span>{gets.join(", ")} {gets.length === 1 ? "gets" : "get"} it</span></span>}
            {changes && loses.length > 0 && <span data-change="loses"><span aria-hidden="true">−</span><span>{loses.join(", ")} {loses.length === 1 ? "loses" : "lose"} it</span></span>}</li>; })}</ul>{!removed && use(side)}</section>)}</div>
          : reach && <ul className="skill-sides"><li><strong>{mine}:</strong> <span>{skillReachText(reach.here, reach.there, nameOf, harnessOf)}</span></li><li><strong>{theirs}:</strong> <span>{skillReachText(reach.there, reach.here, nameOf, harnessOf)}</span></li></ul>}
        {equal.length > 0 && <SameInBoth places={equal} />}
        <div>{removed ? <><button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(removed === "here" ? "there" : "here")}>Keep it</button>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(removed)}>Delete it</button></> : <>
          {!reach?.only && <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => act({ kind: "diff", name: row.name, computer: { id: at, name: nameOf(at) }, other: { id: other, name: nameOf(other) } })}>Compare</button>}
          {!sides && !neither && <>{!(reach?.only && unknown[0]) && use("here")}{!(reach?.only && unknown[1]) && use("there")}</>}
          {reach?.only && (sides || unknown[0] || unknown[1]) && anew(at, other, "Choose anew")}
          {/* The new choice goes with the files of one of them: a person says which. */}
          {neither && !reach?.only && <>{anew(at, other, `Keep the files of ${nameOf(at)} and choose anew`)}{anew(other, at, `Keep the files of ${nameOf(other)} and choose anew`)}</>}</>}</div>
        {reach && <p className="skills-facts">Until you choose, everybody keeps what they have, and changes of its files wait between these computers, too.</p>}
        {reason && <p className="skills-facts">{reason}</p>}
      </div>;
    })}
    {lead && <>{!disputed && <p>Synced with {skillComputersText(lead.sync.computers!, nameOf, computers.find(({ id }) => id === lead.id)?.inventory?.computers?.flatMap(({ home }) => home ? [home] : []), lead.sync.perComputer)}.</p>}
      {!disputed && lead.sync.perComputer && <ul className="skill-gets" aria-label="Who gets it">{skillGoesToLines({ bridgeId: lead.id, goesTo: lead.sync.perComputer, sync: { computers: lead.sync.computers, before: null, everywhere: false } }, names, known.map(({ id }) => id)).map(({ name, text }) => <li key={name}><strong>{name}</strong><span>{text.replace(/^nobody/, "Nobody")}</span></li>)}</ul>}
      {lead.sync.by && lead.sync.at !== undefined && <p>Last changed on {nameOf(lead.sync.by)}, <time dateTime={new Date(lead.sync.at).toISOString()}>{new Date(lead.sync.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>.</p>}
      {lead.sync.brought.length > 0 && <p className="skill-brought"><strong>New or changed scripts in this version:</strong> {lead.sync.brought.map(path => <code key={path}>{path}</code>)}{lead.sync.more > 0 && ` and ${lead.sync.more} more`}</p>}
      <ul className="skill-sync">
        {lead.sync.states.map(({ id, state, text, removed, reach }) => <li key={id} data-state={state}><span aria-hidden="true">{MARK[state] ?? "…"}</span><strong>{nameOf(id)}</strong><span>{reach?.only ? "has another choice of who gets it" : removed ? removed === "there" ? "removed it" : `changed it after ${nameOf(lead.id)} removed it` : (state === "sending" || state === "waiting") && !online(id) ? "gets it when it is back online" : state === "receiving" ? `has a newer version, on its way to ${nameOf(lead.id)}` : SKILL_SYNC_TEXT[state]}{text && state !== "conflict" && `: ${text}`}</span></li>)}</ul></>}
    {off.map(({ id, sync }) => <p key={`off ${id}`} className="skills-facts">{nameOf(id)}: no longer synced since <time dateTime={new Date(sync.off!.at).toISOString()}>{new Date(sync.off!.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>. It was taken off the list; its copy stays.</p>)}
    {problems.map(({ id, sync }) => <div key={id}><p className="skills-facts">{nameOf(id)}: {sync.problem}</p>
      {sync.unknown && !isAsked(id) && !blocked(id) && <button type="button" className="btn-ghost skill-choose" onClick={() => act({ kind: "share", name: row.name, computer: { id, name: nameOf(id) }, synced: sync.computers, shared: { harnesses: "all", accounts: "all", unknown: true } })}>Choose who gets it on {nameOf(id)}</button>}</div>)}
    {all.filter(({ sync }) => sync.kept?.length).map(({ id, sync }) => <div key={`kept ${id}`}><p className="skills-facts">{nameOf(id)}: {skillKeptText(sync.kept!)}.</p>
      {!disputed && !blocked(id) && <button type="button" className="btn-ghost skill-choose" onClick={() => act({ kind: "share", name: row.name, computer: { id, name: nameOf(id) }, synced: sync.computers, again: true })}>Take it away from {sync.kept!.length === 1 ? sync.kept![0] : "them"}</button>}</div>)}
    {all.filter(({ sync }) => sync.noneHere && !sync.problem).map(({ id }) => <p key={`none ${id}`} className="skills-facts">{nameOf(id)}: nobody gets it there. It has the files, and follows every change.</p>)}
  </section>;
}
