"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import type { Command, CommandResponse } from "@/types";
import type { SkillsComputer } from "@/hooks/useSkills";
import { skillBackupsSchema, type SkillBackupsAnswer } from "../../../bridge/src/skills-protocol";
import { SKILL_BACKUP_TEXT } from "../../../bridge/src/skills-matrix";
import type { SkillAction } from "./SkillChangeDialog";

export type Send = (command: Command) => Promise<CommandResponse>;
type Version = SkillBackupsAnswer["versions"][number];
/** The same files kept on several computers are one version. */
interface Kept { version: Version; holders: Array<{ id: string; version: Version }> }
const FIRST = 5;

const when = (time: number) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const and = (names: readonly string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, "KB"] : [bytes / 1024 ** 2, "MB"];
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

/** Requests for earlier versions that one computer gets at a time: it answers a limited number of commands, and terminals use the same connection. */
const AT_ONCE = 3;
type Later = (id: string, work: () => Promise<void>) => void;
/** Runs work for a computer in turn. */
export function useTurns(): Later {
  const turns = useRef(new Map<string, { open: number; waiting: Array<() => Promise<void>> }>());
  return useCallback((id, work) => {
    const turn = turns.current.get(id) ?? { open: 0, waiting: [] };
    turns.current.set(id, turn);
    turn.waiting.push(work);
    const next = () => { while (turn.open < AT_ONCE && turn.waiting.length) { turn.open++; void turn.waiting.shift()!().finally(() => { turn.open--; next(); }); } };
    next();
  }, []);
}

/**
 * Asks each of these computers for its earlier versions, again whenever `fresh` changes. Without a name: which skills have some.
 * Only while `ask`: a computer answers a limited number of commands at a time, and reads every version for a name.
 */
export function useBackups(computers: readonly SkillsComputer[], name: string, fresh: unknown, send: Send, later: Later, ask: boolean) {
  const [answers, setAnswers] = useState<{ name: string; from: ReadonlyMap<string, SkillBackupsAnswer | "failed"> }>({ name, from: new Map() });
  const sender = useRef(send);
  useEffect(() => { sender.current = send; }, [send]);
  const ids = computers.map(computer => computer.id).sort().join("\n");
  useEffect(() => {
    if (!ask) return;
    let current = true;
    const set = (id: string, answer: SkillBackupsAnswer | "failed") => { if (current) setAnswers(before => ({ name, from: new Map(before.name === name ? before.from : []).set(id, answer) })); };
    for (const id of ids ? ids.split("\n") : []) {
      later(id, async () => { if (current) await sender.current({ type: "change_skill", requestId: crypto.randomUUID(), payload: { bridgeId: id, action: "backups", name } } as unknown as Command).then(answer => {
        const parsed = answer.success ? skillBackupsSchema.safeParse(answer.data) : null;
        set(id, parsed?.success && parsed.data.bridgeId === id && parsed.data.name === name ? parsed.data : "failed");
      }, () => set(id, "failed")); });
    }
    return () => { current = false; };
  }, [ids, name, fresh, later, ask]);
  // An answer for another skill, or of a computer that is gone now, says nothing here.
  const list = answers.name === name ? computers.flatMap(({ id }) => answers.from.has(id) ? [{ id, answer: answers.from.get(id)! }] : []) : [];
  return { known: list.flatMap(({ id, answer }) => answer === "failed" ? [] : [{ id, answer }]), failed: list.filter(({ answer }) => answer === "failed").map(({ id }) => id), waiting: list.length < computers.length };
}

type Kinds = ReturnType<typeof useBackups>;
interface Props { name: string; computers: readonly SkillsComputer[]; fresh: unknown; send: Send; later: Later; nameOf: (id: string) => string; act: (action: SkillAction) => void;
  /** How the skill is shared on a computer now. */ sharing: (id: string) => Pick<SkillAction, "shared" | "synced">; /** Whether it is on a computer now. */ here: (id: string) => boolean; /** Where it is on a computer now. */ placesOn?: (id: string) => readonly string[]; /** It is on none. */ removed?: boolean }

function VersionList({ name, computers, fresh, send, later, nameOf, act, sharing, here, placesOn, removed, heading }: Props & { heading: (count: number, waiting: boolean, links: number, folders: number) => React.ReactNode }) {
  const [unfolded, setUnfolded] = useState(false);
  const { known, failed, waiting } = useBackups(computers, name, fresh, send, later, unfolded);
  const [all, setAll] = useState(false);
  /** Version → the computer the user chose for it. */
  const [chosen, setChosen] = useState<ReadonlyMap<string, string>>(new Map());
  const kept = new Map<string, Kept>();
  for (const { id, version } of known.flatMap(({ id, answer }) => answer.versions.map(version => ({ id, version }))).sort((a, b) => b.version.at - a.version.at)) {
    const same = kept.get(version.hash);
    if (!same) kept.set(version.hash, { version, holders: [{ id, version }] });
    else if (!same.holders.some(holder => holder.id === id)) same.holders.push({ id, version });
  }
  const versions = [...kept.values()], more = known.reduce((sum, { answer }) => sum + answer.more, 0);
  const links = known.flatMap(({ id, answer }) => (answer.links ?? []).map(link => ({ id, ...link }))).sort((a, b) => b.at - a.at);
  const folders = known.flatMap(({ id, answer }) => (answer.folders ?? []).map(folder => ({ id, ...folder }))).sort((a, b) => b.at - a.at);
  if (!computers.length) return null;
  return <details className="skill-earlier" onToggle={event => setUnfolded(event.currentTarget.open)}><summary>{heading(versions.length, waiting, links.length, folders.length)}</summary>
    {waiting ? <p className="skills-facts" role="status">Looking for earlier versions…</p> : !versions.length && !links.length && !folders.length && !failed.length && <p className="skills-facts">There are none any more.</p>}
    <ul>{versions.slice(0, all ? undefined : FIRST).map(({ version, holders }) => {
      const date = when(version.at);
      // Where the skill is in use now, so that it changes for everyone who has it.
      const synced = holders.find(({ id }) => sharing(id).synced);
      const at = synced ?? holders.find(({ id }) => id === chosen.get(version.hash)) ?? holders.find(({ id }) => here(id)) ?? holders[0];
      const inUse = holders.some(({ version }) => version.current);
      const go = (kind: "diff" | "share", back = false, on = at) => act({ kind, name, computer: { id: on.id, name: nameOf(on.id) }, ...sharing(on.id), backup: { id: on.version.id, date, removed, ...(back && { back }) } });
      // Deleted on one computer or in one folder, while the skill is still somewhere else.
      const lost = removed || !placesOn ? [] : holders.filter(({ id, version }) => version.places && !version.places.some(path => placesOn(id).includes(path)));
      const own = !!at.version.places;
      return <li key={version.hash}><div><strong><time dateTime={new Date(version.at).toISOString()}>{date}</time></strong>
        <span>{SKILL_BACKUP_TEXT(version.action, version.by && nameOf(version.by)).replace(/^./, first => first.toUpperCase())} · <span className="skill-size">{version.files.toLocaleString()} {version.files === 1 ? "file" : "files"}, {formatBytes(version.bytes)}</span></span>
        {own && <span>Was in {and(at.version.places!)}</span>}
        <span>Kept on {and(holders.map(({ id }) => nameOf(id)))}</span></div>
        {inUse && !lost.length ? <span className="skills-changed">Same files as now</span> : <div>
          {lost.map(holder => <button key={holder.id} type="button" className="btn-ghost" aria-label={`Bring back ${name} of ${date} on ${nameOf(holder.id)}`} onClick={() => go("share", true, holder)}>Bring back on {nameOf(holder.id)}</button>)}
          {inUse ? <span className="skills-changed">Same files as now</span> : <>
          {!synced && holders.length > 1 && <select aria-label={`Computer for the version of ${date}`} value={at.id} onChange={event => { const { value } = event.target; setChosen(before => new Map(before).set(version.hash, value)); }}>
            {holders.map(({ id }) => <option key={id} value={id}>{nameOf(id)}</option>)}</select>}
          {here(at.id) && <button type="button" className="btn-ghost" aria-label={`Compare the version of ${date} with the present one`} onClick={() => go("diff")}>Compare</button>}
          <button type="button" className="btn-ghost" aria-label={removed ? `Bring back ${name} of ${date}` : `Use the version of ${date}`} onClick={() => go("share", removed && own)}>{removed ? "Bring back" : "Use this version"}</button></>}</div>}</li>;
    })}</ul>
    {!waiting && links.map(({ id, path, link, at }) => <p key={`${id} ${path} ${at}`} className="skills-facts">Deleted link on {nameOf(id)}, {when(at)}: <code>{path}</code> led to <code>{link}</code>, which was not touched.</p>)}
    {!waiting && folders.map(({ id, path, at, bytes }) => <p key={`${id} ${path}`} className="skills-facts">A folder without a readable SKILL.md on {nameOf(id)}, {when(at)}, {formatBytes(bytes)}. ftown cannot bring it back; it is in <code>{path}</code>.</p>)}
    {!all && versions.length > FIRST && <button type="button" className="btn-ghost" onClick={() => setAll(true)}>Show all {versions.length}</button>}
    {(all || versions.length <= FIRST) && more > 0 && <p className="skills-facts">{more.toLocaleString()} older ones are in ~/.ftown/skill-backups on the computers.</p>}
    {failed.length > 0 && <p className="skills-facts">Not known for {and(failed.map(nameOf))}: it did not answer.</p>}
  </details>;
}

/** `kept`: which computers have some. */
export function EarlierVersions({ kept, ...props }: Props & { kept: Kinds }) {
  const computers = props.computers.filter(({ id }) => kept.failed.includes(id) || kept.known.some(item => item.id === id && item.answer.skills.some(skill => skill.name === props.name)));
  return <VersionList {...props} computers={computers} heading={(count, waiting) => <h4>Earlier versions{!waiting && ` (${count})`}</h4>} />;
}

/** Skills that only a backup still has, and how much room all of them take. */
export function RemovedSkills({ present, kept, clean, ...props }: Omit<Props, "name" | "sharing" | "here" | "removed"> & { kept: Kinds; /** Opens the clean-up. */ clean: () => void; /** Names in the list above. */ present: ReadonlySet<string> }) {
  const { computers, nameOf } = props, { known } = kept;
  const names = [...new Set(known.flatMap(({ answer }) => answer.skills.map(skill => skill.name)))].filter(name => !present.has(name) && !known.some(({ answer }) => answer.skills.some(skill => skill.name === name && skill.here))).sort((a, b) => a.localeCompare(b));
  const sizes = known.filter(({ answer }) => answer.bytes > 0);
  return <>
    {names.length > 0 && <details className="skills-removed"><summary>Deleted skills ({names.length})</summary>
      <ul>{names.map(name => <li key={name}><VersionList {...props} name={name} computers={computers.filter(({ id }) => known.some(item => item.id === id && item.answer.skills.some(skill => skill.name === name)))}
        removed sharing={() => ({})} here={() => false} heading={(count, waiting, links, folders) => <><span className="skills-name">{name}</span>{!waiting && <span className="skills-changed"> · {!count && folders ? folders === 1 ? "a folder without SKILL.md" : `${folders} folders without SKILL.md` : !count && links ? links === 1 ? "a link" : `${links} links` : `${count} ${count === 1 ? "version" : "versions"}`}</span>}</>} /></li>)}</ul></details>}
    {sizes.length > 0 && <p className="skills-note">Earlier versions take {and(sizes.map(({ id, answer }) => `${formatBytes(answer.bytes)} on ${nameOf(id)}`))}. ftown deletes none of them by itself. <button type="button" className="btn-ghost skills-clean" onClick={clean}>Clean up…</button></p>}
  </>;
}
