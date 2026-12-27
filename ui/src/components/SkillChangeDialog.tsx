"use client";

import { nameComputer } from "@/lib/computer-name";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Command, CommandResponse, ShellType } from "@/types";
import { skillChangeSchema, skillDiffSchema, SKILLS_BACKUPS_SINCE, SKILLS_CHANGE_SINCE, SKILLS_DELETE_SINCE, SKILL_CHANGED, SKILL_CHOOSE_SINGLE, SKILLS_PER_COMPUTER_SINCE, type Skill, type SkillAllowed, type SkillChange, type SkillChangeAnswer, type SkillChoice, type SkillDiffAnswer, type SkillHarnessInfo, type SkillPerComputer } from "../../../bridge/src/skills-protocol";
import { SKILLS_COMPARE_SINCE, SKILLS_SYNC_SINCE } from "../../../bridge/src/skill-sync-protocol";
import { skillAllowedOn, skillSyncPlanText, skillUnshownText, newestCopy, SKILL_UNFINISHED_TEXT, skillDoneText, skillRecoveredText, skillStepText } from "../../../bridge/src/skills-matrix";
import { AccountPlan, countChanges, EVERYBODY, isEverybody, NOBODY, SkillAccountsField, type AccountPlace } from "./SkillAccounts";
import { HarnessIcon, harnessLabel } from "./HarnessIcon";
import { UNSHOWN_COMPUTER } from "./SkillSync";

export interface SkillAction { kind: SkillChange | "diff" | "pick"; name: string; computer: { id: string; name: string };
  /** Of what the list of that computer said of this skill, and for a pick of the other version: the change goes only to exactly that. */ mark?: string | null; otherMark?: string;
  /** Computers that sync it now; null or absent: this one alone. */ synced?: "all" | readonly string[] | null;
  /** Computers that have their own one of this name, which this does not touch. */ keeps?: readonly string[];
  /** For a choice between two computers: the other one, and whose version stays. */ other?: { id: string; name: string }; keep?: "here" | "there"; /** Neither of the two choices, but a new one over both. */ anew?: boolean; /** The same choice once more: then links that an earlier ftown left to others go. */ again?: boolean; /** The other one, or this one, removed it. */ removed?: "here" | "there";
  /** An earlier version, to compare with or to use again. */ backup?: { id: string; date: string; /** The skill is on no computer now. */ removed?: boolean; /** Put it back where it was deleted, not shared. */ back?: boolean };
  /** Whom a shared skill is for now. */ shared?: { harnesses: SkillChoice; accounts: SkillChoice; /** The exact choice, when the two lists cannot say it. */ allowed?: SkillAllowed; /** On each computer. */ perComputer?: SkillPerComputer; /** That choice got lost on the way. */ unknown?: boolean } }
interface Props {
  action: SkillAction;
  send: (command: Command) => Promise<CommandResponse>;
  /** Harnesses of that computer, with their accounts. */ harnesses?: readonly SkillHarnessInfo[];
  /** The user's other computers, and what keeps one from syncing now. */ others?: ReadonlyArray<{ id: string; name: string; note?: string; /** The harnesses and accounts it had when it was last heard. */ info?: readonly SkillHarnessInfo[]; /** Its ftown does not know a choice for each computer. */ older?: boolean; /** This page knows its version. */ versionKnown?: boolean; copies?: readonly Skill[] }>;
  /** Whether that computer can choose for each one; without it the choice is one for all. */ perComputer?: boolean;
  /** The copies of the skill on that computer. */ copies?: readonly Skill[];
  /** Bridges that use one home folder: they are one place. */ homes?: ReadonlyArray<readonly string[]>;
  /** All computers of the page, by home folder: with every change that computer hears what the user could see. */ shows?: ReadonlyArray<readonly string[]>;
  /** Reads the list of that computer again and gives this window what is recorded now; `renewed` counts these. */ renew?: () => Promise<void>; renewed?: number;
  /** Whether that computer is new enough to sync. */ canSync?: boolean;
  /** Why nothing can be changed on that computer now. */ blocked?: string;
  /** Something was changed: the list is out of date. `ended`: on every computer. */ changed: (ended?: boolean) => void;
  close: () => void;
}

const TITLE: Record<SkillChange | "diff", (name: string, computer: string) => string> = {
  share: (name, computer) => `Share “${name}” on ${computer}?`, unshare: (name, computer) => `Stop sharing “${name}” on ${computer}?`,
  remove: (name, computer) => `Delete “${name}” from ${computer}?`, diff: (name, computer) => `“${name}” on ${computer}`,
};
const INTRO: Record<SkillChange, string> = {
  share: "ftown keeps one copy on the selected computer and links it for the harnesses you choose. An edit then counts for all of them.",
  unshare: "Every place with a link gets its own copy of the skill as it is now.",
  remove: "The shared copy and the links of ftown go. A backup is kept.",
};
const BUTTON: Record<SkillChange, string> = { share: "Share", unshare: "Stop sharing", remove: "Delete" };
const DONE: Record<SkillChange, string> = { share: "Shared", unshare: "No longer shared", remove: "Deleted" };
const day = (time: number | null) => time === null ? "" : `changed ${new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
/** With the time when another copy was changed on the same day. */
const moment = (time: number | null, all: ReadonlyArray<number | null>) => time !== null && all.filter(other => day(other) === day(time)).length > 1
  ? `changed ${new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : day(time);
const sentence = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;
/** For whom, in a request: one choice for all, or for single computers. */
type Said = { harnesses: SkillChoice; accounts: SkillChoice } | { chosen: { on: Array<{ for: string[]; choice: SkillAllowed }> } };
/** The choice as it is recorded, to say it once more. */
const sameAgain = ({ again, shared, computer }: SkillAction): Said | undefined => {
  if (!again || !shared || shared.unknown) return undefined;
  const { perComputer: each, harnesses, accounts } = shared;
  return each ? { chosen: { on: [{ for: each.on.find(entry => entry.for.includes(computer.id))?.for ?? [computer.id], choice: skillAllowedOn(each, computer.id) }] } } : { harnesses, accounts };
};
/** Asking again in this window gives the same answer. */
class Final extends Error {}
/** What the user chose, or null for all, also those that come later. */
interface Audience { harnesses: string[]; accounts: string[] }
const harnesses = (ids: readonly string[]) => ids.map(id => harnessLabel(id as ShellType) ?? id).join(", ");

function Comparison({ diff, listed }: { diff: SkillDiffAnswer; /** The versions are already on screen with their letters. */ listed: boolean }) {
  return <>
    {!listed && <ul className="skills-versions">{diff.versions.map(version => <li key={version.letter}>{diff.versions.length > 1 && <span className="skills-version">{version.letter}</span>}
      <span>{version.paths.map(path => <code key={path}>{path}</code>)}<span className="skills-changed">{[version.shared && "shared", day(version.modifiedAt)].filter(Boolean).join(" · ")}</span></span></li>)}</ul>}
    {diff.versions.length === 1 && <p>All copies are the same.</p>}
    {diff.unreadable.length > 0 && <p>Not compared: {diff.unreadable.join(", ")}</p>}
    {diff.comparisons.map(({ from, to, files, more }) => <section key={to} aria-label={`${from} compared with ${to}`}>
      <h3><span className="skills-version">{from}</span> <span aria-hidden="true">→</span><span className="sr-only">compared with</span> <span className="skills-version">{to}</span></h3>
      <ul className="skill-diff">{files.map(file => <li key={file.path}><code>{file.path}</code> <span className="skills-changed">{file.status === "added" ? `only in ${to}` : file.status === "removed" ? `only in ${from}` : `differs${file.note ? `, ${file.note}` : ""}`}</span>
        {file.text && <pre tabIndex={0} aria-label={`Changes in ${file.path}`}>{file.text.trimEnd().split("\n").map((line, index) => <span key={index} data-line={line[0] === "+" || line[0] === "-" || line[0] === "@" ? line[0] : undefined}>{line}{"\n"}</span>)}</pre>}</li>)}</ul>
      {more && <p>More files differ.</p>}
    </section>)}
  </>;
}

function AudienceField({ known, value, disabled, change }: { known: readonly SkillHarnessInfo[]; value: Audience | null; disabled: boolean; change: (value: Audience | null) => void }) {
  const accounts = [...new Map(known.flatMap(harness => (harness.accounts ?? []).map(account => [account.id, account.label ?? (account.id === "default" ? "Default account" : account.id)] as const)))];
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(other => other !== id) : [...list, id];
  const box = (id: string, name: string, list: "harnesses" | "accounts") => <label key={id}><input type="checkbox" checked={value![list].includes(id)} onChange={() => change({ ...value!, [list]: toggle(value![list], id) })} /> <span>{name}</span></label>;
  return <fieldset className="skill-audience" disabled={disabled}><legend>Who gets it?</legend>
    <label><input type="checkbox" checked={!value} onChange={() => change(value ? null : { harnesses: known.map(harness => harness.id), accounts: accounts.map(([id]) => id) })} /> <span>All harnesses and accounts, also those added later</span></label>
    {value && <div role="group" aria-label="Harnesses">{known.map(harness => box(harness.id, harnesses([harness.id]), "harnesses"))}</div>}
    {value && accounts.length > 1 && <div role="group" aria-label="Accounts">{accounts.map(([id, label]) => box(id, label, "accounts"))}</div>}
  </fieldset>;
}

/** Whether anybody can get it with this choice. */
const accountsOf = ({ harnesses, accounts }: SkillAllowed): boolean => harnesses === "all" || harnesses.some(id => (id !== "claude" && id !== "codex") || accounts[id] === undefined || accounts[id]!.length > 0);

const UNPAIRED = UNSHOWN_COMPUTER;
/** Which computers sync it: only this one, all, or chosen ones. */
type Reach = "here" | "all" | string[];
function ReachField({ value, computer, others, homeOf, canSync, disabled, change }: { value: Reach; computer: string; others: ReadonlyArray<NonNullable<Props["others"]>[number] & { unpaired?: boolean }>; /** The bridges of one home folder: one place, one checkbox. */ homeOf: (id: string) => readonly string[]; canSync: boolean; disabled: boolean; change: (value: Reach) => void }) {
  const places = others.reduce<Array<{ ids: string[]; name: string; note?: string }>>((all, { id, name, note }) => { const mate = all.find(place => homeOf(id).includes(place.ids[0])); if (mate) { mate.ids.push(id); mate.name += ` and ${name}`; mate.note ??= note; } else all.push({ ids: [id], name, note }); return all; }, []);
  const group = useId();
  const kind = Array.isArray(value) ? "some" : value;
  const choice = (id: typeof kind, label: string, next: Reach) => <label><input type="radio" name={group} checked={kind === id} disabled={id !== "here" && !canSync} onChange={() => change(next)} /> <span>{label}</span></label>;
  return <fieldset className="skill-audience skill-reach" disabled={disabled}><legend>On which computers?</legend>
    {choice("here", `Only ${computer}`, "here")}
    {choice("all", "All computers, also those added later", "all")}
    {others.length > 0 && choice("some", "Chosen computers", others.filter(other => !other.unpaired).map(other => other.id))}
    {Array.isArray(value) && <div role="group" aria-label="Computers">{places.map(({ ids, name, note }) => <label key={ids[0]}><input type="checkbox" checked={ids.some(id => value.includes(id))}
      onChange={() => change(ids.some(id => value.includes(id)) ? value.filter(other => !ids.includes(other)) : [...value, ...ids])} /> <span>{name}{note && <span className="skills-changed"> · {note}</span>}</span></label>)}</div>}
    {!canSync && <p>To sync it with other computers, {computer} needs ftown {SKILLS_SYNC_SINCE} or later.</p>}
  </fieldset>;
}
/** Ending something that several computers share: here, or for all. */
function EndField({ everywhere, kind, computer, disabled, change }: { everywhere: boolean; kind: "unshare" | "remove"; computer: string; disabled: boolean; change: (everywhere: boolean) => void }) {
  const group = useId();
  return <fieldset className="skill-audience skill-reach" disabled={disabled}><legend>{kind === "remove" ? "Delete it where?" : "Stop where?"}</legend>
    <label><input type="radio" name={group} checked={!everywhere} onChange={() => change(false)} /> <span>Only on {computer}</span></label>
    <label><input type="radio" name={group} checked={everywhere} onChange={() => change(true)} /> <span>On every computer that syncs it</span></label>
  </fieldset>;
}

function Plan({ plan, nameOf, ends, at, versionKnown }: { /** What the computer cannot tell about another one, this page may know. */ versionKnown: (id: string) => boolean; /** The computer whose paths these are. */ at: string; plan: SkillChangeAnswer; nameOf: (id: string) => string; ends: { here: string; there?: string } }) {
  const scripts = plan.files.filter(file => file.script).length;
  const unsure = plan.sync?.unsure?.filter(id => !versionKnown(id)), unshown = plan.sync?.unshown?.map(one => ({ ...one, names: one.names.map(name => name.length > 30 ? nameOf(name) : name) })), sync = skillSyncPlanText(plan.sync ? { ...plan, sync: { ...plan.sync, unsure, unshown: undefined } } : plan, nameOf, ends);
  return <>
    {sync.length > 0 && <div className="skill-also">{sync.map(line => <p key={line}>{line}</p>)}</div>}
    {!!unshown?.length && <ul className="skill-gets skill-unshown">{unshown.map(one => <li key={one.what}><span data-change={one.what === "gets" || one.what === "later" ? "gets" : one.what === "stops" || one.what === "deleted" || one.what === "follows" ? "loses" : undefined}><span aria-hidden="true">{one.what === "gets" || one.what === "later" ? "+" : one.what === "stops" || one.what === "deleted" || one.what === "follows" ? "−" : ""}</span><span>{skillUnshownText({ unshown: [one] })[0]}</span></span></li>)}</ul>}
    {!!plan.brought?.length && <p className="skill-brought"><strong>New or changed scripts:</strong> {plan.brought.map(path => <code key={path}>{path}</code>)}</p>}
    {!!plan.gone?.length && <p className="skill-brought"><strong>Files that go away:</strong> {plan.gone.map(path => <code key={path}>{path}</code>)}</p>}
    {plan.alsoRead.length > 0 && <p className="skill-also">Not chosen, but also {plan.alsoRead.length === 1 ? "gets" : "get"} the skill: {harnesses(plan.alsoRead)}. {plan.alsoRead.length === 1 ? "It reads" : "They read"} one of the folders below.</p>}
    {plan.steps.length > 0 && <><h3>What changes on {at}</h3><ul className="skill-steps">{plan.steps.map(step => <li key={step.path}><code>{step.path}</code><span>{skillStepText(step, plan.back)}</span></li>)}</ul></>}
    {plan.left.length > 0 && <><h3>What stays as it is on {at}</h3><ul className="skill-steps">{plan.left.map(place => <li key={place.path}><code>{place.path}</code><span>{place.reason}</span></li>)}</ul></>}
    {plan.fileCount > 0 && <details open={plan.action === "share" && plan.fileCount <= 8}><summary>{plan.fileCount.toLocaleString()} {plan.fileCount === 1 ? "file" : "files"}{scripts > 0 && <>, {scripts} of them {scripts === 1 ? "a script" : "scripts"} an agent can run</>}</summary>
      <ul className="skill-files">{plan.files.map(file => <li key={file.path}><code>{file.path}</code>{file.script && <span className="skill-script">script</span>}</li>)}</ul>
      {plan.fileCount > plan.files.length && <p>and {(plan.fileCount - plan.files.length).toLocaleString()} more</p>}</details>}
    {plan.action === "share" && plan.unknown.length > 0 && <p>{harnesses(plan.unknown)} gets nothing, because its skill folder is not known.</p>}
  </>;
}

export function SkillChangeDialog({ action, harnesses: info = [], others = [], canSync = true, perComputer = false, copies = [], homes = [], shows = [], renew, renewed = 0, send, blocked, changed, close }: Props) {
  const { name, computer, other, keep, removed, backup } = action;
  const picking = action.kind === "pick";
  /** Keeping one of two versions is a share, or the end of a skill that one of the two removed. */
  const ends = picking && removed === keep;
  const kind = action.kind === "pick" ? ends ? "remove" as const : "share" as const : action.kind;
  const nameOf = (id: string) => id === computer.id ? computer.name : others.find(item => item.id === id)?.name ?? (id === other?.id ? other.name : UNPAIRED);
  /** On the list from before, so that it can be taken off. */
  const unpaired = Array.isArray(action.synced) ? action.synced.filter(id => id !== computer.id && !others.some(item => item.id === id)).map(id => ({ id, name: UNPAIRED, unpaired: true })) : [];
  const choices = [...others, ...unpaired];
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const title = useId(), pickName = useId();
  const [plan, setPlan] = useState<SkillChangeAnswer | null>(null);
  /** What the plan on screen was asked with: exactly this is carried out. */
  const planned = useRef<Record<string, unknown>>({});
  const planBox = useRef<HTMLDivElement>(null);
  /** Height of the plan that is being replaced, so that the window does not jump. */
  const [gap, setGap] = useState(0);
  const [conflict, setConflict] = useState<SkillChangeAnswer["conflict"]>([]);
  const [diff, setDiff] = useState<SkillDiffAnswer | null>(null);
  const [recovered, setRecovered] = useState<string | null>(null);
  const [from, setFrom] = useState<string>();
  const known = info.filter(harness => harness.known && (harness.installed || (harness.accounts?.length ?? 0) > 1));
  const allAccounts = [...new Set(known.flatMap(harness => harness.accounts?.map(account => account.id) ?? []))];
  const [audience, setAudience] = useState<Audience | null>(() => !action.shared || (action.shared.harnesses === "all" && action.shared.accounts === "all") ? null : {
    harnesses: action.shared.harnesses === "all" ? known.map(harness => harness.id) : action.shared.harnesses,
    accounts: action.shared.accounts === "all" ? allAccounts : action.shared.accounts });
  /** Undefined until the user changes it: what is recorded stays. */
  const [chosen, setChosen] = useState<Said | undefined>(() => sameAgain(action));
  const [reach, setReach] = useState<Reach>(() => !action.synced ? "here" : action.synced === "all" ? "all" : action.synced.some(id => id !== computer.id) ? action.synced.filter(id => id !== computer.id) : "here");
  const [reached, setReached] = useState(false);
  const [each, setEach] = useState(() => perComputer && !!action.shared && (!!action.shared.perComputer || !!action.shared.unknown || action.shared.harnesses !== "all" || action.shared.accounts !== "all"));
  /** What the user chose in this window, by place. */
  const [picks, setPicks] = useState<Record<string, SkillAllowed>>({});
  /** Undefined until the user says something about computers that are added later. */
  const [later, setLater] = useState<SkillAllowed>();
  /** Who gets it on each computer, as the computer itself last answered: the list of this page can be older. */
  const [answered, setAnswered] = useState<SkillPerComputer>();
  const [everywhere, setEverywhere] = useState(false);
  /** The record had changed: what the user chose here stays, marked, and nothing is done before another yes. */
  const [changedSince, setChangedSince] = useState(false);
  /** How often that happened without a plan in between. */
  const stale = useRef(0);
  const [saidEach, setSaidEach] = useState(false);
  const [busy, setBusy] = useState<"looking" | "changing" | "comparing" | null>(null);
  const [error, setError] = useState<{ text: string; again: boolean } | null>(null);
  const alive = useRef(true);
  /** The last question asked: an answer to an earlier one is not shown. */
  const turn = useRef(0);
  const sender = useRef(send);
  useEffect(() => { sender.current = send; }, [send]);

  useEffect(() => {
    const dialog = ref.current;
    alive.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    heading.current?.focus();
    return () => { alive.current = false; dialog?.close(); previous?.focus(); };
  }, []);

  const ask = useCallback(async (payload: Record<string, unknown>): Promise<unknown> => {
    const answer = await sender.current({ type: "change_skill", requestId: crypto.randomUUID(), payload: { bridgeId: computer.id, name, ...payload } } as unknown as Command);
    if (answer.success) return answer.data;
    const code = (answer.data as { code?: unknown } | null | undefined)?.code;
    if (typeof code !== "string" || !["invalid_command", "unknown_command", "permission_denied"].includes(code)) throw new Error(answer.error || "The computer did not answer.");
    const since = payload.back ? SKILLS_DELETE_SINCE : payload.backup ? SKILLS_BACKUPS_SINCE : payload.against ? SKILLS_COMPARE_SINCE : payload.chosen ? SKILLS_PER_COMPUTER_SINCE : payload.pick || payload.computers || payload.everywhere ? SKILLS_SYNC_SINCE : SKILLS_CHANGE_SINCE;
    throw new Final(code !== "permission_denied" ? `${computer.name} needs ftown ${since} or later for this.`
      : `This browser may not change skills on ${computer.name}, or its ftown is older than ${since}.`);
  }, [computer.id, computer.name, name]);
  const run = useCallback(async (step: "looking" | "changing" | "comparing", work: (current: () => boolean) => Promise<void>) => {
    const own = ++turn.current;
    const current = () => alive.current && own === turn.current;
    let next = false;
    setBusy(step); setError(null);
    try { await work(current); }
    catch (failure) {
      if (current() && renew && failure instanceof Error && failure.message.startsWith(SKILL_CHANGED) && stale.current++ < 3) { setPlan(null); setChangedSince(true); setBusy("looking"); next = true; await renew(); return; }
      if (current()) { setPlan(null); setError({ text: failure instanceof Error ? failure.message : String(failure), again: !(failure instanceof Final) }); }
    }
    // With the new record another plan is asked for at once: the window is busy until then.
    finally { if (current() && !next) setBusy(null); }
  }, [renew]);
  const change = useCallback(async (more: Record<string, unknown>) => {
    const answer = skillChangeSchema.safeParse(await ask({ ...(picking ? { action: "share", pick: keep === "here" ? "here" : other!.id } : { action: kind, ...(action.anew && { pick: "here" }), ...(backup && { backup: backup.id, ...(backup.back && { back: true }) }) }), ...more, ...(perComputer && { saw: { mark: action.mark ?? null, ...((picking || action.anew) && action.otherMark ? { other: action.otherMark } : {}), shows } }) }));
    if (!answer.success || answer.data.bridgeId !== computer.id || (!picking && answer.data.action !== kind)) throw new Error("The computer gave an answer this page cannot read.");
    // What is on the button is what happens: keeping one never removes it.
    if (picking && answer.data.action !== kind) throw new Error(`${computer.name} would ${kind === "remove" ? "keep" : "delete"} it instead. Nothing was changed. Refresh the list and look again`);
    return answer.data;
  }, [ask, computer.id, computer.name, kind, picking, keep, other, backup, perComputer, action.anew, action.mark, action.otherMark, shows]);
  const look = useCallback((source?: string, audience?: Said, more?: { computers?: Reach; everywhere?: true }) => run("looking", async current => {
    // An earlier plan is not what was just chosen.
    setGap(planBox.current?.offsetHeight ?? 0);
    setPlan(null);
    const request = { ...(source && { from: source }), ...audience, ...more };
    const next = await change(request);
    if (!current()) return;
    stale.current = 0;
    planned.current = request;
    if (next.goesTo && !("harnesses" in request && request.harnesses)) setAnswered(next.goesTo);
    if (next.recovered) { setRecovered(skillRecoveredText(next.recovered)); changed(); }
    if (next.conflict.length) { setConflict(next.conflict); setPlan(null); } else setPlan(next);
  }), [run, change, changed]);
  /** Nothing can be planned with this choice; an answer on its way is not for it either. */
  const drop = () => { turn.current++; setGap(0); setPlan(null); setBusy(null); setError(null); };
  const compare = useCallback(() => run("comparing", async current => {
    const answer = skillDiffSchema.safeParse(await ask({ action: "diff", ...(other && { against: other.id }), ...(backup && { backup: backup.id }) }));
    if (!answer.success || answer.data.bridgeId !== computer.id) throw new Error("The computer gave an answer this page cannot read.");
    if (current()) setDiff(answer.data);
  }), [run, ask, computer.id, other, backup]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (kind === "diff" ? compare() : look(undefined, chosen));
    // Only once, with what was chosen at the start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, compare, look]);

  /** What the user said about other computers; nothing when it stays as it is. */
  const scope = kind === "share" ? reached ? { computers: reach } : {} : everywhere ? { everywhere: true as const } : {};
  const apply = () => run("changing", async current => {
    const next = await change({ ...planned.current, expect: plan!.digest });
    // Also when the window was closed meanwhile: the list must show what happened.
    changed(everywhere || ends);
    if (!current()) return;
    if (!next.done) throw new Error("Nothing was changed. Close this and try again.");
    setPlan(next);
    heading.current?.focus();
  });
  const done = plan?.done === true;
  const changing = busy === "changing";
  // A change that runs on the computer cannot be taken back by closing the window.
  const letter = (path: string) => { const found = diff?.versions.find(version => version.paths.includes(path)); return found && <span className="skills-version">{found.letter}</span>; };
  const leave = () => { if (!changing) close(); };
  // A button that was pressed can be gone or disabled now: keep the keyboard inside the window.
  useEffect(() => { if (!busy && !ref.current?.contains(document.activeElement)) heading.current?.focus(); }, [busy]);
  const homeOf = (id: string) => homes.find(home => home.includes(id)) ?? [id];
  /** Other bridges on the home folder of this one: always with it. */
  const mates = choices.filter(other => homeOf(computer.id).includes(other.id));
  /** What went wrong, and what can be done about it. */
  const [problem, ...ways] = error ? others.reduce((text, { id, name }) => id.length > 30 ? text.replaceAll(id, name) : text, error.text).split("\n") : [];
  const singles = others.filter(other => !mates.includes(other)).map(other => other.id);
  const picksMade = Object.keys(picks).length > 0 || later !== undefined || reached || saidEach;
  const placesFor = (next: Reach): AccountPlace[] => {
    const found: AccountPlace[] = [];
    for (const one of [{ id: computer.id, name: computer.name, info, copies, older: false, note: undefined as string | undefined }, ...choices.filter(other => next === "all" ? !("unpaired" in other) : Array.isArray(next) && next.some(id => homeOf(id).includes(other.id)))]) {
      const mate = found.find(place => homeOf(one.id).includes(place.ids[0]));
      if (mate) { mate.ids.push(one.id); mate.name += ` and ${one.name}`; mate.older ||= "older" in one && one.older; continue; }
      const note = "note" in one ? one.note : undefined;
      found.push({ ids: [one.id], name: one.name, info: "info" in one ? one.info : undefined, copies: ("copies" in one ? one.copies : undefined) ?? [], ...(note && { note: note[0].toUpperCase() + note.slice(1) }), ...("older" in one && one.older && { older: true }) });
    }
    return found;
  };
  /** What counts for every computer without a choice of its own. Undefined: it is not shared yet, or nobody knows. */
  const recorded = ((now): SkillAllowed | undefined => !now || now.unknown ? undefined : now.perComputer?.rest ?? now.allowed ?? { harnesses: now.harnesses, accounts: now.accounts === "all" ? {} : { claude: now.accounts, codex: now.accounts } })(action.shared);
  const onList = (place: AccountPlace) => !!action.shared && (place.ids.includes(computer.id) || action.synced === "all" || place.ids.some(id => !!action.synced?.includes(id)));
  /** Before the user chose: what counts there now. Undefined: nobody knows, so nothing is filled in. */
  const present = (place: AccountPlace): SkillAllowed | undefined => {
    if (action.shared?.unknown) return undefined;
    const now = answered ?? action.shared?.perComputer;
    if (onList(place)) return now ? skillAllowedOn(now, place.ids.find(id => now.on.some(entry => entry.for.includes(id))) ?? place.ids[0]) : recorded;
    // One that is added now gets what the others get; when that is nobody, adding it would do nothing.
    return recorded && accountsOf(recorded) ? recorded : EVERYBODY;
  };
  const pickedFrom = (from: Record<string, SkillAllowed>) => (place: AccountPlace): SkillAllowed | undefined => from[place.ids[0]] ?? present(place);
  const allowedAt = pickedFrom(picks);
  /** For computers that are added later. */
  const restNow = later ?? answered?.rest ?? recorded ?? NOBODY;
  const places = perComputer ? placesFor(reach) : [];
  const older = each ? places.filter(place => place.older) : [];
  /** With all of them it is for computers that come later, too. */
  const askLater = reach === "all";
  /** What the plan on screen says, in the words of the computer. */
  const plannedAt = (place: AccountPlace) => plan ? plan.goesTo && skillAllowedOn(plan.goesTo, place.ids.find(id => plan.goesTo!.on.some(entry => entry.for.includes(id))) ?? place.ids[0]) : allowedAt(place);
  const count = countChanges(places, plannedAt, computer.id);
  const unset = each && !older.length ? places.filter(place => !allowedAt(place)) : [];
  const undecided = conflict.length > 0 && !from;
  const nobody = perComputer ? each && !older.length && !unset.length && !(askLater && accountsOf(restNow)) && places.every(place => !accountsOf(allowedAt(place)!)) : audience !== null && (!audience.harnesses.length || (allAccounts.length > 1 && !audience.accounts.length));
  const nowhere = Array.isArray(reach) && !reach.length;
  /** Everybody now, and until now not everybody: the plan says who had what. */
  const hadChoice = perComputer && !!action.shared && !action.shared.unknown && (!!action.shared.perComputer || (!!recorded && !isEverybody(recorded)));
  /** What the computer has on record, without what is only ticked here. */
  const was = (place: AccountPlace) => !onList(place) ? undefined : action.shared?.perComputer ? skillAllowedOn(action.shared.perComputer, place.ids.find(id => action.shared!.perComputer!.on.some(entry => entry.for.includes(id))) ?? place.ids[0]) : recorded;
  /** Accounts were chosen one by one, so some can lose it. */
  const moving = perComputer && (each || hadChoice) && kind === "share" && !picking && !backup;
  const newest = newestCopy(conflict);
  const times = conflict.map(copy => copy.modifiedAt);
  const label = (harness: string, id: string) => info.find(entry => entry.id === harness)?.accounts?.find(account => account.id === id)?.label ?? id;
  const requestFor = (next: { reach?: Reach; each?: boolean; later?: SkillAllowed; picks?: Record<string, SkillAllowed> }) => {
    const nextReach = next.reach ?? reach, nextEach = next.each ?? each, all = placesFor(nextReach), value = pickedFrom(next.picks ?? picks);
    const scope = next.reach !== undefined || reached ? { computers: nextReach } : {};
    if (!nextEach) return { all, value, each: false, request: { harnesses: "all" as const, accounts: "all" as const, ...scope } };
    const chosenLater = next.later ?? later ?? (recorded ? undefined : NOBODY), lateToo = nextReach === "all" && accountsOf(chosenLater ?? restNow);
    // Only what the user chose, and computers that are new on the list. The others keep what is recorded there, which can be newer than this page.
    const on = all.flatMap(place => { const choice = value(place), picked = (next.picks ?? picks)[place.ids[0]]; return choice && (picked || !onList(place)) ? [{ for: place.ids, choice }] : []; });
    return { all, value, each: true, late: lateToo, request: { ...((on.length > 0 || chosenLater) && { chosen: { ...(chosenLater && { later: chosenLater }), on }, move: true as const }), ...scope } };
  };
  const plansWith = (next: Parameters<typeof requestFor>[0], source = from) => {
    const { all, value, each: apart, late, request } = requestFor(next);
    if (undecided && !source) return;
    if ((Array.isArray(next.reach ?? reach) && !(next.reach ?? reach).length) || (apart && (all.some(place => place.older || !value(place)) || (!late && all.every(place => !accountsOf(value(place)!)))))) return drop();
    void look(source, undefined, request);
  };
  /** With the new record: a plan for what the user had chosen. Boxes that nobody touched show what counts now. */
  const seen = useRef(renewed);
  useEffect(() => {
    if (seen.current === renewed) return;
    seen.current = renewed;
    setAnswered(undefined);
    const now = action.shared, list: Reach = !action.synced ? "here" : action.synced === "all" ? "all" : action.synced.some(id => id !== computer.id) ? action.synced.filter(id => id !== computer.id) : "here";
    const nextReach = reached ? reach : list, nextEach = saidEach ? each : !!now && (!!now.perComputer || !!now.unknown || now.harnesses !== "all" || now.accounts !== "all");
    setReach(nextReach); setEach(nextEach);
    if (kind !== "share" || picking || backup) void look(from, undefined, scope);
    else if (chose.current || reached) plansWith({ reach: reached ? reach : undefined, each: nextEach });
    else { const same = sameAgain(action); setChosen(same); void look(from, same); }
    // Only a new record asks again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renewed]);
  const chooseEach = (next: boolean) => { setEach(next); setSaidEach(true); const nobodyLater = next && !action.shared?.perComputer ? NOBODY : undefined; if (nobodyLater) setLater(nobodyLater); chose.current = true; plansWith({ each: next, ...(nobodyLater && { later: nobodyLater }) }); };
  const chooseLater = (all: boolean) => { const next = all ? EVERYBODY : NOBODY; setLater(next); chose.current = true; plansWith({ later: next }); };
  const chooseAt = (place: AccountPlace, allowed: SkillAllowed) => { const next = { ...picks, [place.ids[0]]: allowed }; setPicks(next); chose.current = true; plansWith({ picks: next }); };
  /** Before that a plan asks for what is recorded, unchanged. */
  const chose = useRef(false);
  const leaveOut = () => { const next = placesFor(reach).filter(place => !place.older && !place.ids.includes(computer.id)).flatMap(place => place.ids); setReach(next.length ? next : "here"); setReached(true); plansWith({ reach: next.length ? next : "here" }); };
  const choose = (next: Audience | null) => {
    setAudience(next);
    const choice = next ? { harnesses: next.harnesses, accounts: allAccounts.every(id => next.accounts.includes(id)) ? "all" as const : next.accounts } : { harnesses: "all" as const, accounts: "all" as const };
    setChosen(choice);
    if (!next || (next.harnesses.length && (next.accounts.length || allAccounts.length <= 1))) { if (!undecided && !nowhere) void look(from, choice, scope); }
    else drop();
  };
  const chooseReach = (next: Reach) => {
    setReach(next); setReached(true);
    if (perComputer && each) { chose.current = true; return plansWith({ reach: next }); }
    if (perComputer && chose.current) return plansWith({ reach: next });
    if (Array.isArray(next) && !next.length) drop();
    else if (!undecided && !nobody) void look(from, chosen, { computers: next });
  };
  const chooseEnd = (next: boolean) => { setEverywhere(next); void look(undefined, undefined, next ? { everywhere: true } : {}); };
  const heads = action.anew || action.again ? `Who gets “${name}”?` : picking ? ends ? `Delete “${name}” on every computer that syncs it?` : removed ? `Keep “${name}”?` : `Keep the “${name}” of ${keep === "here" ? computer.name : other!.name}?`
    : backup ? kind === "diff" ? `“${name}”: now and on ${backup.date}` : `${backup.removed || backup.back ? "Bring back" : "Use"} the “${name}” of ${backup.date}?`
    : action.kind === "diff" && other ? `“${name}” on ${computer.name} and ${other.name}` : TITLE[action.kind as SkillChange | "diff"](name, computer.name);
  const intro = picking ? ends ? "It was changed on one computer after it was deleted on another. The change is kept in a backup." : "It becomes the version of every computer that syncs this skill." : kind === "diff" ? "" : backup?.back ? "It goes back to exactly these places, and is not shared." : backup ? action.shared ? "It takes the place of the present version, which is kept as an earlier one." : "ftown puts it back and links it for your harnesses. What it replaces is kept." : INTRO[kind];

  return <dialog ref={ref} className="computers-dialog skill-change" aria-labelledby={title} onCancel={event => { event.preventDefault(); event.stopPropagation(); leave(); }}
    // Chrome closes a dialog on a second Escape in a row without asking it; a handled key does not get that far.
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") { event.preventDefault(); leave(); } }}
    onClose={event => { event.stopPropagation(); if (ref.current?.open) return; if (changing) ref.current?.showModal(); else close(); }}>
    <div className="skill-scroll">
    <h2 id={title} ref={heading} tabIndex={-1}>{done ? plan.back ? "Brought back" : DONE[kind as SkillChange] : heads}</h2>
    {!done && intro && <p>{nameComputer(intro, computer.name)}</p>}
    {recovered && <p>{recovered}</p>}
    {changedSince && !done && <p role="status" className="skills-problem">{SKILL_CHANGED}. {picksMade ? "What you chose is kept and marked. Look at it again before you agree." : "This is how it is now. Look at it again before you agree."}</p>}
    <div role="status">{busy && <p>{busy === "looking" ? "Looking at the folders…" : busy === "comparing" ? "Comparing…" : "Changing…"}</p>}
      {done && <><p className="skill-done">{skillDoneText(plan)}</p></>}
      {plan?.unfinished && <p>{SKILL_UNFINISHED_TEXT}</p>}
      {plan?.nothing && <p>It is already shared like this. There is nothing to do.</p>}</div>
    {problem && <div role="alert" className="skill-refused"><p className="skills-problem">{sentence(problem)}</p>
      {ways.length > 0 && <ul>{ways.map(way => <li key={way}>{way === SKILL_CHOOSE_SINGLE && reach === "all" && singles.length > 0 ? <button type="button" className="btn-ghost" onClick={() => chooseReach(singles)}>{way}</button> : way}</li>)}</ul>}</div>}
    {conflict.length > 0 && !done && <fieldset className="skill-pick" disabled={changing}><legend>{computer.name} has {conflict.length} different versions. Which one do you want to keep?</legend>
      {conflict.map(copy => <label key={copy.paths[0]}><input type="radio" name={pickName} disabled={!copy.readable} checked={from === copy.paths[0]} onChange={() => { setFrom(copy.paths[0]); setPlan(null); if (nobody || nowhere || older.length) return; if (perComputer && chose.current) plansWith({}, copy.paths[0]); else void look(copy.paths[0], chosen, scope); }} />
        {letter(copy.paths[0])}<span>{copy.paths.map(path => <code key={path}>{path}</code>)}<span className="skills-changed">{copy.readable ? `${copy.files.toLocaleString()} ${copy.files === 1 ? "file" : "files"}${copy.modifiedAt === null ? "" : ` · ${moment(copy.modifiedAt, times)}`}` : "cannot be read"}{copy === newest && <strong> · {conflict.length === 2 ? "newer" : "newest"}</strong>}</span>
          <span className="skill-readers">{copy.readers.length ? <>Used by {copy.readers.map(reader => <span key={reader.harness}><span aria-hidden="true"><HarnessIcon harness={reader.harness as ShellType} size={14} /></span> {harnesses([reader.harness])}{reader.accounts && allAccounts.length > 1 && ` (${reader.accounts.map(id => label(reader.harness, id)).join(", ")})`}</span>)}</> : "Used by no installed harness"}</span></span></label>)}
      {!diff && <button type="button" className="btn-ghost" disabled={busy === "looking"} onClick={() => void compare()}>Compare them</button>}</fieldset>}
    {diff && !done && <Comparison diff={diff} listed={conflict.length > 0} />}
    {conflict.length > 0 && !done && <p>The version you do not keep goes to a backup folder, which ftown never empties.</p>}
    {kind === "share" && !picking && !done && !(backup && (action.shared || backup.back)) && (choices.length > 0 || reach !== "here") && <ReachField value={reach} homeOf={homeOf} computer={[computer.name, ...mates.map(({ name }) => name)].join(" and ")} others={choices.filter(other => !mates.includes(other))} canSync={canSync} disabled={changing} change={chooseReach} />}
    {nowhere && <p>Choose at least one computer.</p>}
    {(kind === "unshare" || kind === "remove") && !picking && !done && action.synced && <EndField everywhere={everywhere} kind={kind} computer={computer.name} disabled={changing} change={chooseEnd} />}
    {kind === "share" && !picking && !done && !(backup && (action.shared || backup.back)) && known.length > 0 && (perComputer ? <SkillAccountsField mine={changedSince ? { at: id => !!picks[id], later: later !== undefined, each: saidEach } : undefined} places={places} each={each} later={askLater ? restNow : undefined} value={allowedAt} disabled={changing} setEach={chooseEach} setLater={chooseLater} change={chooseAt} />
      : <AudienceField known={known} value={audience} disabled={changing} change={choose} />)}
    {action.keeps && action.keeps.length > 0 && !done && <p>{action.keeps.join(" and ")} {action.keeps.length === 1 ? "keeps its" : "keep their"} own “{name}”. Delete it from the details.</p>}
    {nobody && <p>Choose at least one {perComputer ? "account" : <>harness{allAccounts.length > 1 && " and account"}</>}.</p>}
    {unset.length > 0 && !done && <p>Choose who gets it on {unset.map(place => place.name).join(" and ")}.</p>}
    {!plan && busy === "looking" && gap > 0 && <div style={{ height: gap }} />}
    {plan && !done && !plan.nothing && <div ref={planBox}>{perComputer && kind === "share" && !backup && (!picking || (plan.goesTo && plan.sync?.computers)) && <AccountPlan places={(picking ? placesFor(plan.sync!.computers!) : places).filter(place => !plan.sync?.unshown?.length || picks[place.ids[0]] || !unpaired.some(({ id }) => id === place.ids[0]))} each={each || picking || hadChoice} was={!each && !picking && hadChoice ? was : undefined} value={plannedAt} chosenAt={computer.id} later={(picking ? plan.sync!.computers === "all" : askLater) ? plan.goesTo?.rest ?? restNow : undefined} />}<Plan plan={plan} nameOf={nameOf} versionKnown={id => !!others.find(item => item.id === id)?.versionKnown} at={[computer.name, ...mates.map(({ name }) => name)].join(" and ")} ends={{ here: computer.name, there: other?.name }} /></div>}
    {blocked && !done && kind !== "diff" && <p className="skills-problem">{blocked}</p>}
    </div>
    <div className="skill-buttons">
      {older.length > 0 && !done && <div className="skill-stop"><p role="alert" className="skills-problem">{older.map(place => place.name).join(", ")} {older.length === 1 ? "has" : "have"} an older ftown and cannot take a choice of accounts. Update {older.length === 1 ? "it" : "them"} first, or leave {older.length === 1 ? "it" : "them"} out.</p>
        <button type="button" className="btn-ghost" onClick={leaveOut}>Leave {older.map(place => place.name).join(" and ")} out</button></div>}
      {kind === "diff" || done || (error && !error.again) ? <>{error?.again && <button type="button" className="btn-ghost" onClick={() => void compare()}>Try again</button>}<button type="button" className="btn-ghost" onClick={leave}>Close</button></> : <>
        {moving && plan && !plan.nothing && <span className="skill-sum">{(count.gets > 0 || !count.all.length) && <>{count.gets} {count.gets === 1 ? "account gets" : "accounts get"} it</>}{count.all.length > 0 && <>{count.gets > 0 ? ", and all" : "All accounts"} on {count.all.length < 3 ? count.all.join(" and ") : `${count.all.length} more computers`}{!count.gets && " get it"}</>}{count.loses > 0 && <strong>, {count.loses} {count.loses === 1 ? "loses" : "lose"} it</strong>}</span>}
        <button type="button" className="btn-ghost" disabled={changing} onClick={leave}>Cancel</button>
        {error && !undecided ? <button key="again" type="button" className="btn-ghost" disabled={!!busy || !!blocked || nobody || nowhere || older.length > 0 || unset.length > 0} onClick={() => { if (perComputer && chose.current) plansWith({}); else void look(from, chosen, scope); }}>Try again</button>
          : <button type="button" className={kind === "remove" ? "btn-danger" : "btn-accent"} disabled={!plan || plan.nothing || !!blocked || unset.length > 0} aria-disabled={!!busy} onClick={() => { if (!busy) void apply(); }}>{backup ? backup.removed || backup.back ? "Bring back" : "Use this version" : picking && !ends ? "Keep this version" : moving && count.loses ? count.gets || count.all.length ? "Move" : "Save" : BUTTON[kind]}</button>}</>}
    </div>
  </dialog>;
}
