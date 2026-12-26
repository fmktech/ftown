"use client";

import type { Skill, SkillReach } from "../../../bridge/src/skills-protocol";
import { skillChoiceLines, skillGoesToLines, SKILL_SYNC_TEXT, skillComputersText, skillReachText, type SkillComputer, type SkillRow } from "../../../bridge/src/skills-matrix";
import type { SkillsComputer } from "@/hooks/useSkills";
import type { SkillAction } from "./SkillChangeDialog";
import { harnessLabel } from "./HarnessIcon";
import type { ShellType } from "@/types";

/** Two versions that stand against each other. The choice is made on `at`. */
export interface SkillQuestion { at: string; other: string; kind: "both" | "own"; /** Which of the two removed it. */ removed?: "here" | "there"; /** All computers with the version of `at`, and with that of `other`. */ holders: [string[], string[]]; /** Whom it is for on `at` and on `other`, when that differs. */ reach?: { here: SkillReach; there: SkillReach; only: boolean }; /** Two choices for some computers only. */ choices?: Sync["states"][number]["choices"] }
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
  const found = new Map<string, SkillQuestion>();
  for (const { id, sync } of all) for (const { id: other, state, removed, reach, choices } of sync.states) {
    // It sees both sides itself, and says more about them.
    if (state === "different" && all.find(item => item.id === other)?.sync.states.some(item => item.id === id && item.state === "conflict")) continue;
    // That one removed it, but has a new skill of this name now, and asks about it.
    if (removed === "there" && all.find(item => item.id === other)?.sync.states.some(item => item.id === id && item.state === "here")) continue;
    // `different` is known only by name here: the other computer can see both. Without a copy there, it removed the skill.
    const question = state === "conflict" ? { at: id, other, kind: "both" as const, ...(removed && { removed }), ...(reach && { reach }), ...(choices && { choices }) } : state === "here" ? { at: id, other, kind: "own" as const }
      : state === "different" && versionOf(other) === "removed" ? { at: other, other: id, kind: "both" as const, removed: "here" as const }
      : state === "different" ? { at: other, other: id, kind: "own" as const } : undefined;
    if (!question || answered(id, other)) continue;
    // Whom a skill is for belongs to its version when the two differ in that.
    const side = (computer: string, whom?: SkillReach) => `${versionOf(computer)} ${whom ? JSON.stringify([whom.computers, whom.harnesses, whom.accounts].map(list => list === "all" ? list : [...list].sort())) : ""}`;
    const at = side(question.at, reach?.here);
    const key = [at, side(question.other, reach?.there)].sort().join("\n");
    const before = found.get(key);
    const same = before && side(before.at, before.reach?.here) === at;
    const add = (list: string[], computer: string) => list.includes(computer) ? list : [...list, computer];
    const holders: SkillQuestion["holders"] = before ? same ? [add(before.holders[0], question.at), add(before.holders[1], question.other)] : [add(before.holders[1], question.at), add(before.holders[0], question.other)] : [[question.at], [question.other]];
    found.set(key, before && (usable(before.at) || !usable(question.at)) ? { ...before, holders: same ? holders : [holders[1], holders[0]] } : { ...question, holders });
  }
  return [...found.values()];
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

export function SkillSyncSection({ row, computers, known, blocked, act }: { row: SkillRow; computers: readonly SkillComputer[]; known: readonly SkillsComputer[];
  blocked: (id: string) => string | undefined; act: (action: SkillAction) => void }) {
  const nameOf = (id: string) => known.find(computer => computer.id === id)?.name ?? computers.find(computer => computer.id === id)?.name ?? "a computer that is not in this list";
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
  const infoOf = (id: string) => { const computer = computers.find(computer => computer.id === id); return (computer?.inventory ?? computer?.last)?.harnesses; };
  const names = { nameOf, harnessOf, infoOf };
  const problems = all.filter(({ sync }) => sync.problem);
  return <section aria-label={`Sync of ${row.name}`}>
    <h4>Sync</h4>
    {questions.map(({ at, other, kind, removed, holders, reach, choices }) => {
      const reason = blocked(at);
      const go = (keep: "here" | "there") => act({ kind: "pick", name: row.name, computer: { id: at, name: nameOf(at) }, other: { id: other, name: nameOf(other) }, keep, removed });
      const [mine, theirs] = holders.map(ids => ids.map(nameOf).join(" and "));
      const [gone, changed] = removed === "here" ? [mine, theirs] : [theirs, mine];
      return <div key={`${at} ${other}`} className="skill-question" role="group" aria-label={`Your choice for ${row.name}`}>
        <strong>{removed ? "Keep it or delete it?" : reach?.only ? "Who gets this skill?" : "Choose a version"}</strong>
        <p>{removed ? `Removed on ${gone}, but changed on ${changed} meanwhile. The changed one is still there.` : kind === "own" ? `${mine} has another skill of this name than the one on ${theirs}. Nothing was replaced.`
          : reach?.only ? "The files are the same, but your computers do not agree on who gets them. Nothing was changed. Choose what is right for all:"
          : `It was changed on two computers while they were apart: one version is on ${mine}, the other on ${theirs}. Nothing was replaced.${reach ? " They also do not agree on who gets the skill:" : ""}`}</p>
        {reach && choices?.length ? <ul className="skill-sides">{skillChoiceLines(choices, names).map(({ place, here, there }) => <li key={place}><strong>On {place}:</strong> <span>{mine} says {here}; {theirs} {holders[1].length === 1 ? "says" : "say"} {there}</span></li>)}</ul>
          : reach && <ul className="skill-sides"><li><strong>{mine}:</strong> <span>{skillReachText(reach.here, reach.there, nameOf, harnessOf)}</span></li><li><strong>{theirs}:</strong> <span>{skillReachText(reach.there, reach.here, nameOf, harnessOf)}</span></li></ul>}
        <div>{removed ? <><button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(removed === "here" ? "there" : "here")}>Keep it</button>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(removed)}>Delete it</button></> : <>
          {!reach?.only && <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => act({ kind: "diff", name: row.name, computer: { id: at, name: nameOf(at) }, other: { id: other, name: nameOf(other) } })}>Compare</button>}
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go("here")}>{keepText(at, reach)}</button>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go("there")}>{keepText(other, reach)}</button></>}</div>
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
      {sync.unknown && !blocked(id) && <button type="button" className="btn-ghost skill-choose" onClick={() => act({ kind: "share", name: row.name, computer: { id, name: nameOf(id) }, synced: sync.computers, shared: { harnesses: "all", accounts: "all", unknown: true } })}>Choose who gets it on {nameOf(id)}</button>}</div>)}
    {all.filter(({ sync }) => sync.noneHere && !sync.problem).map(({ id }) => <p key={`none ${id}`} className="skills-facts">{nameOf(id)}: nobody gets it there. It has the files, and follows every change.</p>)}
  </section>;
}
