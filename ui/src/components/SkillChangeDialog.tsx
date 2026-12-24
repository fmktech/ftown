"use client";

import { nameComputer } from "@/lib/computer-name";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Command, CommandResponse, ShellType } from "@/types";
import { skillChangeSchema, skillDiffSchema, SKILLS_CHANGE_SINCE, type SkillChange, type SkillChangeAnswer, type SkillChoice, type SkillDiffAnswer, type SkillHarnessInfo } from "../../../bridge/src/skills-protocol";
import { newestCopy, SKILL_UNFINISHED_TEXT, skillDoneText, skillRecoveredText, skillStepText } from "../../../bridge/src/skills-matrix";
import { HarnessIcon, harnessLabel } from "./HarnessIcon";

export interface SkillAction { kind: SkillChange | "diff"; name: string; computer: { id: string; name: string }; /** Whom a shared skill is for now. */ shared?: { harnesses: SkillChoice; accounts: SkillChoice } }
interface Props {
  action: SkillAction;
  send: (command: Command) => Promise<CommandResponse>;
  /** Harnesses of that computer, with their accounts. */ harnesses?: readonly SkillHarnessInfo[];
  /** Why nothing can be changed on that computer now. */ blocked?: string;
  /** Something was changed: the list is out of date. */ changed: () => void;
  close: () => void;
}

const TITLE: Record<SkillAction["kind"], (name: string, computer: string) => string> = {
  share: (name, computer) => `Share “${name}” on ${computer}?`, unshare: (name, computer) => `Stop sharing “${name}” on ${computer}?`,
  remove: (name, computer) => `Remove “${name}” from ${computer}?`, diff: (name, computer) => `“${name}” on ${computer}`,
};
const INTRO: Record<SkillChange, string> = {
  share: "ftown keeps one copy on the selected computer and links it for the harnesses you choose. An edit then counts for all of them.",
  unshare: "Every place with a link gets its own copy of the skill as it is now.",
  remove: "The shared copy and the links of ftown go. A backup is kept.",
};
const BUTTON: Record<SkillChange, string> = { share: "Share", unshare: "Stop sharing", remove: "Remove" };
const DONE: Record<SkillChange, string> = { share: "Shared", unshare: "No longer shared", remove: "Removed" };
const day = (time: number | null) => time === null ? "" : `changed ${new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
/** With the time when another copy was changed on the same day. */
const moment = (time: number | null, all: ReadonlyArray<number | null>) => time !== null && all.filter(other => day(other) === day(time)).length > 1
  ? `changed ${new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : day(time);
const sentence = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;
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

function Plan({ plan }: { plan: SkillChangeAnswer }) {
  const scripts = plan.files.filter(file => file.script).length;
  return <>
    {plan.alsoRead.length > 0 && <p className="skill-also">Not chosen, but also {plan.alsoRead.length === 1 ? "gets" : "get"} the skill: {harnesses(plan.alsoRead)}. {plan.alsoRead.length === 1 ? "It reads" : "They read"} one of the folders below.</p>}
    {plan.steps.length > 0 && <><h3>What changes</h3><ul className="skill-steps">{plan.steps.map(step => <li key={step.path}><code>{step.path}</code><span>{skillStepText(step)}</span></li>)}</ul></>}
    {plan.left.length > 0 && <><h3>What stays as it is</h3><ul className="skill-steps">{plan.left.map(place => <li key={place.path}><code>{place.path}</code><span>{place.reason}</span></li>)}</ul></>}
    {plan.fileCount > 0 && <details open={plan.action === "share" && plan.fileCount <= 8}><summary>{plan.fileCount.toLocaleString()} {plan.fileCount === 1 ? "file" : "files"}{scripts > 0 && <>, {scripts} of them {scripts === 1 ? "a script" : "scripts"} an agent can run</>}</summary>
      <ul className="skill-files">{plan.files.map(file => <li key={file.path}><code>{file.path}</code>{file.script && <span className="skill-script">script</span>}</li>)}</ul>
      {plan.fileCount > plan.files.length && <p>and {(plan.fileCount - plan.files.length).toLocaleString()} more</p>}</details>}
    {plan.action === "share" && plan.unknown.length > 0 && <p>{harnesses(plan.unknown)} gets nothing, because its skill folder is not known.</p>}
  </>;
}

export function SkillChangeDialog({ action, harnesses: info = [], send, blocked, changed, close }: Props) {
  const { kind, name, computer } = action;
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const title = useId(), pickName = useId();
  const [plan, setPlan] = useState<SkillChangeAnswer | null>(null);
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
  const [chosen, setChosen] = useState<{ harnesses: SkillChoice; accounts: SkillChoice }>();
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
    throw new Final(code !== "permission_denied" ? `${computer.name} needs ftown ${SKILLS_CHANGE_SINCE} or later for this.`
      : `This browser may not change skills on ${computer.name}, or its ftown is older than ${SKILLS_CHANGE_SINCE}.`);
  }, [computer.id, computer.name, name]);
  const run = useCallback(async (step: "looking" | "changing" | "comparing", work: (current: () => boolean) => Promise<void>) => {
    const own = ++turn.current;
    const current = () => alive.current && own === turn.current;
    setBusy(step); setError(null);
    try { await work(current); }
    catch (failure) { if (current()) { setPlan(null); setError({ text: sentence(failure instanceof Error ? failure.message : String(failure)), again: !(failure instanceof Final) }); } }
    finally { if (current()) setBusy(null); }
  }, []);
  const change = useCallback(async (more: Record<string, unknown>) => {
    const answer = skillChangeSchema.safeParse(await ask({ action: kind, ...more }));
    if (!answer.success || answer.data.bridgeId !== computer.id || answer.data.action !== kind) throw new Error("The computer gave an answer this page cannot read.");
    return answer.data;
  }, [ask, computer.id, kind]);
  const look = useCallback((source?: string, audience?: { harnesses: SkillChoice; accounts: SkillChoice }) => run("looking", async current => {
    const next = await change({ ...(source && { from: source }), ...audience });
    if (!current()) return;
    if (next.recovered) { setRecovered(skillRecoveredText(next.recovered)); changed(); }
    if (next.conflict.length) { setConflict(next.conflict); setPlan(null); } else setPlan(next);
  }), [run, change, changed]);
  const compare = useCallback(() => run("comparing", async current => {
    const answer = skillDiffSchema.safeParse(await ask({ action: "diff" }));
    if (!answer.success || answer.data.bridgeId !== computer.id) throw new Error("The computer gave an answer this page cannot read.");
    if (current()) setDiff(answer.data);
  }), [run, ask, computer.id]);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (kind === "diff" ? compare() : look());
  }, [kind, compare, look]);

  const apply = () => run("changing", async current => {
    const next = await change({ ...(from && { from }), ...chosen, expect: plan!.digest });
    // Also when the window was closed meanwhile: the list must show what happened.
    changed();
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
  const undecided = conflict.length > 0 && !from;
  const nobody = audience !== null && (!audience.harnesses.length || (allAccounts.length > 1 && !audience.accounts.length));
  const newest = newestCopy(conflict);
  const times = conflict.map(copy => copy.modifiedAt);
  const label = (harness: string, id: string) => info.find(entry => entry.id === harness)?.accounts?.find(account => account.id === id)?.label ?? id;
  const choose = (next: Audience | null) => {
    setAudience(next);
    const choice = next ? { harnesses: next.harnesses, accounts: allAccounts.every(id => next.accounts.includes(id)) ? "all" as const : next.accounts } : { harnesses: "all" as const, accounts: "all" as const };
    setChosen(choice);
    if (!next || (next.harnesses.length && (next.accounts.length || allAccounts.length <= 1))) { if (!undecided) void look(from, choice); }
    else setPlan(null);
  };

  return <dialog ref={ref} className="computers-dialog skill-change" aria-labelledby={title} onCancel={event => { event.preventDefault(); event.stopPropagation(); leave(); }}
    // Chrome closes a dialog on a second Escape in a row without asking it; a handled key does not get that far.
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") { event.preventDefault(); leave(); } }}
    onClose={event => { event.stopPropagation(); if (ref.current?.open) return; if (changing) ref.current?.showModal(); else close(); }}>
    <h2 id={title} ref={heading} tabIndex={-1}>{done ? DONE[kind as SkillChange] : TITLE[kind](name, computer.name)}</h2>
    {!done && kind !== "diff" && <p>{nameComputer(INTRO[kind], computer.name)}</p>}
    {recovered && <p>{recovered}</p>}
    <div role="status">{busy && <p>{busy === "looking" ? "Looking at the folders…" : busy === "comparing" ? "Comparing…" : "Changing…"}</p>}
      {done && <><p className="skill-done">{skillDoneText(plan)}</p></>}
      {plan?.unfinished && <p>{SKILL_UNFINISHED_TEXT}</p>}
      {plan?.nothing && <p>It is already shared like this. There is nothing to do.</p>}</div>
    {error && <p role="alert" className="skills-problem">{error.text}</p>}
    {conflict.length > 0 && !done && <fieldset className="skill-pick" disabled={changing}><legend>{computer.name} has {conflict.length} different versions. Which one do you want to keep?</legend>
      {conflict.map(copy => <label key={copy.paths[0]}><input type="radio" name={pickName} disabled={!copy.readable} checked={from === copy.paths[0]} onChange={() => { setFrom(copy.paths[0]); setPlan(null); if (!nobody) void look(copy.paths[0], chosen); }} />
        {letter(copy.paths[0])}<span>{copy.paths.map(path => <code key={path}>{path}</code>)}<span className="skills-changed">{copy.readable ? `${copy.files.toLocaleString()} ${copy.files === 1 ? "file" : "files"}${copy.modifiedAt === null ? "" : ` · ${moment(copy.modifiedAt, times)}`}` : "cannot be read"}{copy === newest && <strong> · {conflict.length === 2 ? "newer" : "newest"}</strong>}</span>
          <span className="skill-readers">{copy.readers.length ? <>Used by {copy.readers.map(reader => <span key={reader.harness}><span aria-hidden="true"><HarnessIcon harness={reader.harness as ShellType} size={14} /></span> {harnesses([reader.harness])}{reader.accounts && allAccounts.length > 1 && ` (${reader.accounts.map(id => label(reader.harness, id)).join(", ")})`}</span>)}</> : "Used by no installed harness"}</span></span></label>)}
      {!diff && <button type="button" className="btn-ghost" disabled={busy === "looking"} onClick={() => void compare()}>Compare them</button>}</fieldset>}
    {diff && !done && <Comparison diff={diff} listed={conflict.length > 0} />}
    {conflict.length > 0 && !done && <p>The version you do not keep goes to a backup folder, which ftown never empties.</p>}
    {kind === "share" && !done && known.length > 0 && <AudienceField known={known} value={audience} disabled={changing} change={choose} />}
    {nobody && <p>Choose at least one harness{allAccounts.length > 1 && " and account"}.</p>}
    {plan && !done && !plan.nothing && <Plan plan={plan} />}
    {blocked && !done && kind !== "diff" && <p className="skills-problem">{blocked}</p>}
    <div className="skill-buttons">
      {kind === "diff" || done || (error && !error.again) ? <>{error?.again && <button type="button" className="btn-ghost" onClick={() => void compare()}>Try again</button>}<button type="button" className="btn-ghost" onClick={leave}>Close</button></> : <>
        <button type="button" className="btn-ghost" disabled={changing} onClick={leave}>Cancel</button>
        {error && !undecided ? <button key="again" type="button" className="btn-ghost" disabled={!!busy || !!blocked || nobody} onClick={() => void look(from, chosen)}>Try again</button>
          : <button type="button" className={kind === "remove" ? "btn-danger" : "btn-accent"} disabled={!plan || plan.nothing || !!blocked} aria-disabled={!!busy} onClick={() => { if (!busy) void apply(); }}>{BUTTON[kind]}</button>}</>}
    </div>
  </dialog>;
}
