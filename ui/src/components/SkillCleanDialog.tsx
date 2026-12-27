"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Command, CommandResponse } from "@/types";
import { SKILLS_CLEAN_SINCE, skillCleanSchema, type SkillCleanAnswer, type SkillCleanChoice, type SkillCleanReason } from "../../../bridge/src/skills-protocol";

export interface CleanTarget { id: string; name: string; /** What its earlier versions take, when known. */ bytes?: number; /** Why nothing can be deleted there now. */ blocked?: string }
interface Props { targets: readonly CleanTarget[]; /** Names of the other computers that have this skill now. */ alsoOn: (skill: string, id: string) => readonly string[]; size: (bytes: number) => string;
  send: (command: Command) => Promise<CommandResponse>; changed: () => void; close: () => void }
interface State { /** The last plan or result; it stays on screen while a new one is made. */ plan?: SkillCleanAnswer; busy?: "looking" | "deleting"; error?: string }
/** Skills whose last copies go too. */
type Ticks = "all" | ReadonlySet<string>;

const NONE: Ticks = new Set<string>();
const FIRST = 5;
const CHOICES: ReadonlyArray<[SkillCleanChoice, string, nothing: string]> = [["older", "Older than 30 days", "Nothing that may go is older than 30 days."],
  ["previous", "All but the newest version of each skill", "There is only the newest version of each skill."], ["all", "Everything", "Only what is listed below is here."]];
const REASON: Record<SkillCleanReason, string> = { change: "an unfinished or undone change needs it", question: "you still have to choose between two versions of the skill", linked: "a skill on this computer is a link into it", newest: "the newest version", recent: "not older than 30 days" };
const versions = (count: number) => `${count.toLocaleString()} earlier version${count === 1 ? "" : "s"}`;
const sentence = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;
const day = (time: number) => new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" });

/** Deletes earlier versions for good, on the computers the user ticks. Each one shows its plan and carries out exactly that one. */
export function SkillCleanDialog({ targets, alsoOn, size, send, changed, close }: Props) {
  const ref = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null);
  const title = useId(), group = useId();
  const [what, setWhat] = useState<SkillCleanChoice>("older");
  const [chosen, setChosen] = useState<readonly string[]>(() => targets.length === 1 && !targets[0].blocked ? [targets[0].id] : []);
  const [states, setStates] = useState<ReadonlyMap<string, State>>(new Map());
  const [ticks, setTicks] = useState<ReadonlyMap<string, Ticks>>(new Map());
  /** Computers whose long list of last copies is shown whole. */
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const alive = useRef(true), turns = useRef(new Map<string, number>());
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

  const set = useCallback((id: string, change: (before: State) => State) => { if (alive.current) setStates(before => new Map(before).set(id, change(before.get(id) ?? {}))); }, []);
  const ask = useCallback(async (id: string, choice: SkillCleanChoice, also: Ticks, more: Record<string, unknown> = {}): Promise<SkillCleanAnswer> => {
    const last = also === "all" ? also : also.size ? [...also] : undefined;
    const answer = await sender.current({ type: "change_skill", requestId: crypto.randomUUID(), payload: { bridgeId: id, action: "clean", name: "", what: choice, ...(last && { last }), ...more } } as unknown as Command);
    if (!answer.success) {
      const code = (answer.data as { code?: unknown } | null | undefined)?.code;
      if (code === "permission_denied") throw new Error("This browser may not change skills there");
      if (code === "invalid_command" || code === "unknown_command" || answer.error === "Invalid skills request") throw new Error(`It needs ftown ${SKILLS_CLEAN_SINCE} or later for this. Update it first`);
      throw new Error(answer.error || "It did not answer");
    }
    const parsed = skillCleanSchema.safeParse(answer.data);
    if (!parsed.success || parsed.data.bridgeId !== id || parsed.data.what !== choice) throw new Error("It gave an answer this page cannot read");
    return parsed.data;
  }, []);
  const look = useCallback(async (id: string, choice: SkillCleanChoice, also: Ticks) => {
    const turn = (turns.current.get(id) ?? 0) + 1;
    turns.current.set(id, turn);
    set(id, before => ({ plan: before.plan?.done ? undefined : before.plan, busy: "looking" }));
    const next = await ask(id, choice, also).then((plan): State => ({ plan }), (error: unknown): State => ({ error: sentence(error instanceof Error ? error.message : String(error)) }));
    // A later choice has asked again.
    if (turns.current.get(id) === turn) set(id, () => next);
  }, [ask, set]);
  const started = useRef(false);
  useEffect(() => { if (started.current) return; started.current = true; for (const id of chosen) void look(id, what, NONE); }, [chosen, look, what]);

  const toggle = (id: string) => {
    if (chosen.includes(id)) { setChosen(chosen.filter(other => other !== id)); return; }
    setChosen([...chosen, id]);
    void look(id, what, ticks.get(id) ?? NONE);
  };
  const choose = (choice: SkillCleanChoice) => { setWhat(choice); for (const id of chosen) void look(id, choice, ticks.get(id) ?? NONE); };
  const tick = (id: string, next: Ticks) => { setTicks(before => new Map(before).set(id, next)); void look(id, what, next); };

  const blocked = (id: string) => !!targets.find(target => target.id === id)?.blocked;
  const done = (id: string) => !!states.get(id)?.plan?.done;
  const finished = targets.some(({ id }) => done(id));
  const open = chosen.filter(id => !done(id));
  const planned = open.filter(id => { const { plan } = states.get(id) ?? {}; return plan && (plan.goes.count > 0 || plan.rest.count > 0); });
  const ready = planned.length > 0 && open.every(id => { const state = states.get(id); return !!state?.plan && !state.busy && !state.error && !blocked(id); });
  const freed = planned.reduce((total, id) => { const { goes, rest } = states.get(id)!.plan!; return { count: total.count + goes.count, bytes: total.bytes + goes.bytes + rest.bytes }; }, { count: 0, bytes: 0 });
  const apply = async () => {
    setBusy(true);
    await Promise.all(planned.map(async id => {
      const { plan } = states.get(id)!;
      set(id, before => ({ plan: before.plan, busy: "deleting" }));
      const next = await ask(id, what, ticks.get(id) ?? NONE, { ...(plan!.before !== undefined && { before: plan!.before }), expect: plan!.digest })
        .then((answer): State => answer.done ? { plan: answer } : { error: "Nothing was deleted." }, (error: unknown): State => {
          const text = error instanceof Error ? error.message : String(error);
          return { error: /time[d-]? ?out|did not answer/i.test(text) ? "No answer yet; it may still be working. Look at the plan again." : sentence(text) };
        });
      set(id, () => next);
    }));
    changed();
    if (!alive.current) return;
    setBusy(false);
    heading.current?.focus();
  };
  const leave = () => { if (!busy) close(); };
  const complete = finished && !planned.length && open.every(id => !states.get(id)?.error);

  return <dialog ref={ref} className="computers-dialog skill-change" aria-labelledby={title} onCancel={event => { event.preventDefault(); event.stopPropagation(); leave(); }}
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") { event.preventDefault(); leave(); } }}
    onClose={event => { event.stopPropagation(); if (ref.current?.open) return; if (busy) ref.current?.showModal(); else close(); }}>
    <div className="skill-scroll">
    <h2 id={title} ref={heading} tabIndex={-1}>{complete ? "Cleaned up" : "Clean up earlier versions"}</h2>
    {!complete && <p className="skill-also"><strong>This cannot be undone.</strong> ftown keeps no other copy of what goes here.</p>}
    {!finished && <fieldset className="skill-pick"><legend>What to delete</legend>{CHOICES.map(([choice, label]) => <label key={choice}>
      <input type="radio" name={group} value={choice} checked={what === choice} disabled={busy} onChange={() => choose(choice)} /> <span>{label}</span></label>)}</fieldset>}
    <div className="skill-delete" role="group" aria-label="Computers">{targets.map(target => {
      const { id, name } = target, state = states.get(id), plan = state?.plan, on = chosen.includes(id), over = done(id);
      if (finished && !on) return null;
      return <section key={id} aria-label={name} data-several={!finished}>
        {finished ? <h3>{name}</h3> : <label className="skill-delete-computer"><input type="checkbox" checked={on} disabled={!!target.blocked || busy} onChange={() => toggle(id)} /> <span>{name}{target.bytes !== undefined && <span className="skills-changed"> · {size(target.bytes)}</span>}</span></label>}
        {target.blocked && <p className="skills-problem">{target.blocked}</p>}
        {on && <>
          <div role="status">
            {state?.busy === "looking" && !plan && <p>Looking at the earlier versions…</p>}{state?.busy === "deleting" && <p>Deleting…</p>}
            {plan && state?.busy !== "deleting" && <p className="skill-done">{over ? plan.failed?.length ? "Done, but not everything could be deleted." : `Deleted: ${versions(plan.goes.count)}, ${size(plan.goes.bytes + plan.rest.bytes)}.${plan.freeing ? " The room gets free in the next moments." : ""}`
              : plan.goes.count ? `Goes: ${versions(plan.goes.count)}, ${size(plan.goes.bytes)}.` : CHOICES.find(([choice]) => choice === plan.what)![2]}</p>}
          </div>
          {state?.error && <><p role="alert" className="skills-problem">{state.error}</p><button type="button" className="btn-ghost" disabled={busy || !!target.blocked} aria-label={`Look at ${name} again`} onClick={() => void look(id, what, ticks.get(id) ?? NONE)}>Look again</button></>}
          {plan?.failed?.map(({ path, text }) => <p key={path} className="skills-problem"><code>{path}</code>{sentence(text)}</p>)}
          {plan && !over && <Plan plan={plan} name={name} size={size} ticks={ticks.get(id) ?? NONE} tick={next => tick(id, next)} disabled={busy} whole={whole.has(id)} show={() => setWhole(before => new Set(before).add(id))} alsoOn={skill => alsoOn(skill, id)} />}
        </>}
      </section>;
    })}</div>
    {chosen.length === 0 && <p>Tick a computer to see what would go there.</p>}
    </div>
    <div className="skill-buttons">{complete ? <button type="button" className="btn-ghost" onClick={leave}>Close</button> : <>
      <button type="button" className="btn-ghost" disabled={busy} onClick={leave}>{finished ? "Close" : "Cancel"}</button>
      <button type="button" className="btn-danger" disabled={!ready && !busy} aria-disabled={busy} onClick={() => { if (!busy) void apply(); }}>{planned.length ? `Delete ${freed.count ? `${versions(freed.count)}, ` : ""}${size(freed.bytes)}` : "Delete"}</button></>}
    </div>
  </dialog>;
}

function Plan({ plan, name, size, ticks, tick, disabled, whole, show, alsoOn }: { plan: SkillCleanAnswer; name: string; size: Props["size"]; ticks: Ticks; tick: (next: Ticks) => void; disabled: boolean; whole: boolean; show: () => void; alsoOn: (skill: string) => readonly string[] }) {
  const { skills, more, last, lastTotal, kept, rest, other } = plan;
  const on = (skill: string) => ticks === "all" || ticks.has(skill);
  const named = last.reduce((count, skill) => count + skill.count, 0);
  const row = (skill: { name: string; count: number; bytes: number }) => <li key={skill.name}><span className="skills-name">{skill.name}</span><span className="skill-size">{skill.count > 1 && `${versions(skill.count)}, `}{size(skill.bytes)}</span></li>;
  return <>
    {skills.length > 0 && <><ul className="skill-sizes" aria-label={`Goes on ${name}, largest first`}>{skills.slice(0, FIRST).map(row)}</ul>
      {skills.length > FIRST && <details><summary>{(skills.length - FIRST).toLocaleString()} more</summary><ul className="skill-sizes">{skills.slice(FIRST).map(row)}</ul></details>}
      {more.count > 0 && <p>… and {versions(more.count)}, {size(more.bytes)}.</p>}</>}
    {rest.count > 0 && <p>Also goes, left by a clean-up that was interrupted: {size(rest.bytes)}.</p>}
    {lastTotal.count > 0 && <fieldset className="skill-pick skill-last"><legend>Last copies of deleted skills ({lastTotal.count.toLocaleString()}, {size(lastTotal.bytes)})</legend>
      <p>These skills are not on {name} any more. Their last copies stay unless you tick them, whatever you chose above. A tick deletes every version of that skill.</p>
      {(last.length > 1 || named < lastTotal.count) && <label><input type="checkbox" checked={ticks === "all" || last.every(skill => on(skill.name))} disabled={disabled} onChange={event => tick(event.target.checked ? "all" : NONE)} /> <span>All of them</span></label>}
      {last.slice(0, whole ? undefined : FIRST).map(skill => { const others = alsoOn(skill.name); return <label key={skill.name}><input type="checkbox" checked={on(skill.name)} disabled={disabled}
        onChange={() => { const next = new Set(ticks === "all" ? last.map(({ name }) => name) : ticks); if (!next.delete(skill.name)) next.add(skill.name); tick(next); }} />
        <span><span className="skills-name">{skill.name}</span> <span className="skill-size">{size(skill.bytes)}</span><span className="skills-changed"> · from {day(skill.at)}{others.length > 0 && ` · still on ${others.join(", ")}`}{!skill.skill && " · no readable SKILL.md, so ftown cannot bring it back"}{skill.undone && " · kept when a change was undone"}</span></span></label>; })}
      {!whole && last.length > FIRST && <button type="button" className="btn-ghost" onClick={show}>Show all {last.length}</button>}
      {(whole || last.length <= FIRST) && named < lastTotal.count && <p>… and {(lastTotal.count - named).toLocaleString()} more. “All of them” takes these too.</p>}</fieldset>}
    {(kept.length > 0 || other > 0) && <details><summary>What stays</summary><ul className="skill-stays">{kept.map(({ reason, count, bytes, skills }) => <li key={reason}>{versions(count)}, {size(bytes)}: {REASON[reason]}
      {reason !== "newest" && reason !== "recent" && <span> ({skills.map(skill => skill.path ? `${skill.name}, ${skill.path}` : skill.name).join("; ")})</span>}</li>)}
      {other > 0 && <li>{size(other)} that ftown did not put there</li>}</ul></details>}
  </>;
}
