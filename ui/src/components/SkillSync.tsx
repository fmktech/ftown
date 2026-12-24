"use client";

import type { Skill } from "../../../bridge/src/skills-protocol";
import { SKILL_SYNC_TEXT, skillComputersText, type SkillComputer, type SkillRow } from "../../../bridge/src/skills-matrix";
import type { SkillsComputer } from "@/hooks/useSkills";
import type { SkillAction } from "./SkillChangeDialog";

/** Two versions that stand against each other. The choice is made on `at`. */
export interface SkillQuestion { at: string; other: string; kind: "both" | "own"; /** Which of the two removed it. */ removed?: "here" | "there"; /** All computers with the version of `at`, and with that of `other`. */ holders: [string[], string[]]; /** Why, when the files are the same. */ text?: string }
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
  for (const { id, sync } of all) for (const { id: other, state, removed, text } of sync.states) {
    // `different` is known only by name here: the other computer can see both.
    const question = state === "conflict" ? { at: id, other, kind: "both" as const, ...(removed ? { removed } : text && { text }) } : state === "here" ? { at: id, other, kind: "own" as const }
      : state === "different" ? { at: other, other: id, kind: "own" as const } : undefined;
    if (!question || answered(id, other)) continue;
    // With the same files the two differ in whom the skill is for: then every computer stands for itself.
    const equal = versionOf(question.at) === versionOf(question.other);
    const side = (computer: string) => equal ? computer : versionOf(computer);
    const at = side(question.at);
    const key = [at, side(question.other)].sort().join("\n");
    const before = found.get(key);
    const same = before && side(before.at) === at;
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
  if (!lead && !questions.length) return null;
  const problems = all.filter(({ sync }) => sync.problem);
  return <section aria-label={`Sync of ${row.name}`}>
    <h4>Sync</h4>
    {questions.map(({ at, other, kind, removed, holders, text }) => {
      const reason = blocked(at);
      const go = (keep: "here" | "there") => act({ kind: "pick", name: row.name, computer: { id: at, name: nameOf(at) }, other: { id: other, name: nameOf(other) }, keep, removed });
      const [mine, theirs] = holders.map(ids => ids.map(nameOf).join(" and "));
      const [gone, changed] = removed === "here" ? [mine, theirs] : [theirs, mine];
      return <div key={`${at} ${other}`} className="skill-question" role="group" aria-label={`Your choice for ${row.name}`}>
        <strong>{removed ? "Keep it or remove it?" : "Choose a version"}</strong>
        <p>{removed ? `Removed on ${gone}, but changed on ${changed} meanwhile. The changed one is still there.` : kind === "own" ? `${mine} has another skill of this name than the one on ${theirs}. Nothing was replaced.`
          : text ? `Changed on ${mine} and on ${theirs} while they were apart. ${text}.`
          : `It was changed on two computers while they were apart: one version is on ${mine}, the other on ${theirs}. Nothing was replaced.`}</p>
        <div>{removed ? <><button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(removed === "here" ? "there" : "here")}>Keep it</button>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go(removed)}>Remove it everywhere</button></> : <>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => act({ kind: "diff", name: row.name, computer: { id: at, name: nameOf(at) }, other: { id: other, name: nameOf(other) } })}>Compare</button>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go("here")}>Keep the one of {nameOf(at)}</button>
          <button type="button" className="btn-ghost" disabled={!!reason} onClick={() => go("there")}>Keep the one of {nameOf(other)}</button></>}</div>
        {reason && <p className="skills-facts">{reason}</p>}
      </div>;
    })}
    {lead && <><p>Synced with {skillComputersText(lead.sync.computers!, nameOf)}.</p>
      {lead.sync.by && lead.sync.at !== undefined && <p>Last changed on {nameOf(lead.sync.by)}, <time dateTime={new Date(lead.sync.at).toISOString()}>{new Date(lead.sync.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>.</p>}
      {lead.sync.brought.length > 0 && <p className="skill-brought"><strong>New or changed scripts in this version:</strong> {lead.sync.brought.map(path => <code key={path}>{path}</code>)}{lead.sync.more > 0 && ` and ${lead.sync.more} more`}</p>}
      <ul className="skill-sync">
        {lead.sync.states.map(({ id, state, text, removed }) => <li key={id} data-state={state}><span aria-hidden="true">{MARK[state] ?? "…"}</span><strong>{nameOf(id)}</strong><span>{removed ? removed === "there" ? "removed it" : `changed it after ${nameOf(lead.id)} removed it` : (state === "sending" || state === "waiting") && !online(id) ? "gets it when it is back online" : state === "receiving" ? `has a newer version, on its way to ${nameOf(lead.id)}` : SKILL_SYNC_TEXT[state]}{text && state !== "conflict" && `: ${text}`}</span></li>)}</ul></>}
    {problems.map(({ id, sync }) => <p key={id} className="skills-facts">{nameOf(id)}: {sync.problem}</p>)}
  </section>;
}
