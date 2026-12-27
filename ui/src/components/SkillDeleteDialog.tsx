"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Command, CommandResponse } from "@/types";
import { skillChangeSchema, SKILLS_DELETE_SINCE, type SkillChangeAnswer } from "../../../bridge/src/skills-protocol";
import { SKILL_UNFINISHED_TEXT, skillDoneText, skillRecoveredText, skillStepText } from "../../../bridge/src/skills-matrix";

export interface DeleteTarget { id: string; name: string; /** Why nothing can be deleted there now. */ blocked?: string;
  /** Another computer that syncs a different skill of this name with this one: it comes when the way is free. */ offeredBy?: string }
interface Props { name: string; /** Computers that have it. */ targets: readonly DeleteTarget[]; /** Chosen at first. */ initial: readonly string[]; /** Names of computers that are not connected: what they have is not known. */ away: readonly string[];
  /** Computers that are not in `targets` and have a skill of this name too: they keep it. */ keeps?: readonly string[];
  send: (command: Command) => Promise<CommandResponse>; changed: () => void; close: () => void }
type State = { step: "looking" | "deleting"; plan?: undefined; error?: undefined } | { step: "planned" | "done"; plan: SkillChangeAnswer; error?: undefined } | { step: "failed"; error: string; plan?: undefined };

const sentence = (text: string) => /[.!?…]$/.test(text) ? text : `${text}.`;

/** Deletes a skill that ftown does not share, on one or several computers. Each computer shows its own plan and carries out exactly that one. */
export function SkillDeleteDialog({ name, targets, initial, away, keeps = [], send, changed, close }: Props) {
  const ref = useRef<HTMLDialogElement>(null), heading = useRef<HTMLHeadingElement>(null);
  const title = useId();
  const [chosen, setChosen] = useState<readonly string[]>(() => targets.filter(target => !target.blocked && initial.includes(target.id)).map(target => target.id));
  const [states, setStates] = useState<ReadonlyMap<string, State>>(new Map());
  /** The places to delete on a computer; absent: all of them. */
  const [copies, setCopies] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  /** The places the user was shown first; one that came later is never chosen by itself. */
  const [known, setKnown] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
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

  const set = useCallback((id: string, state: State) => { if (alive.current) setStates(before => new Map(before).set(id, state)); }, []);
  const ask = useCallback(async (id: string, more: Record<string, unknown>): Promise<SkillChangeAnswer> => {
    const answer = await sender.current({ type: "change_skill", requestId: crypto.randomUUID(), payload: { bridgeId: id, action: "remove", name, ...more } } as unknown as Command);
    if (!answer.success) {
      const code = (answer.data as { code?: unknown } | null | undefined)?.code;
      throw new Error(code === "invalid_command" || code === "unknown_command" ? `It needs ftown ${SKILLS_DELETE_SINCE} or later for this` : code === "permission_denied" ? "This browser may not change skills there" : answer.error || "It did not answer");
    }
    const parsed = skillChangeSchema.safeParse(answer.data);
    if (!parsed.success || parsed.data.bridgeId !== id || parsed.data.action !== "remove" || parsed.data.name !== name) throw new Error("It gave an answer this page cannot read");
    return parsed.data;
  }, [name]);
  /** `only`: what the user chose; absent: every place shown first. `anew`: some of them can be gone, so ask for all and choose from those. */
  const look = useCallback(async (id: string, first: readonly string[] | undefined, only?: readonly string[], anew = false) => {
    const turn = (turns.current.get(id) ?? 0) + 1;
    turns.current.set(id, turn);
    set(id, { step: "looking" });
    let state: State, wish: readonly string[] | undefined, all: readonly string[] = [];
    try {
      let plan = await ask(id, only?.length && !anew ? { copies: only } : {});
      all = plan.copies?.map(copy => copy.path) ?? [];
      wish = (only ?? first ?? all).filter(path => all.includes(path));
      if (wish.length && wish.length !== plan.copies?.filter(copy => copy.chosen).length) plan = await ask(id, { copies: wish });
      state = { step: "planned", plan };
    } catch (error) { state = { step: "failed", error: sentence(error instanceof Error ? error.message : String(error)) }; }
    // A later choice has asked again.
    if (turns.current.get(id) !== turn || !alive.current) return;
    if (wish) {
      const chosen = wish;
      setCopies(before => { const next = new Map(before); if (chosen.length === all.length) next.delete(id); else next.set(id, chosen); return next; });
      if (!first) setKnown(before => new Map(before).set(id, all));
    }
    set(id, state);
  }, [ask, set]);
  const started = useRef(false);
  useEffect(() => { if (started.current) return; started.current = true; for (const id of chosen) void look(id, undefined); }, [chosen, look]);

  const toggle = (id: string) => {
    if (chosen.includes(id)) { setChosen(chosen.filter(other => other !== id)); return; }
    setChosen([...chosen, id]);
    if (states.get(id)?.step !== "planned") void look(id, known.get(id), copies.get(id), true);
  };
  const pick = (id: string, all: readonly string[], path: string) => {
    const now = copies.get(id) ?? all, next = all.filter(other => other === path ? !now.includes(path) : now.includes(other));
    setCopies(before => new Map(before).set(id, next));
    if (next.length) void look(id, known.get(id), next);
    else turns.current.set(id, (turns.current.get(id) ?? 0) + 1);
  };
  const [busy, setBusy] = useState(false);
  const none = (id: string) => copies.get(id)?.length === 0;
  const open = chosen.filter(id => states.get(id)?.step !== "done");
  const finished = [...states.values()].some(state => state.step === "done");
  const ready = open.length > 0 && open.every(id => states.get(id)?.step === "planned" && !none(id) && !targets.find(target => target.id === id)?.blocked);
  const apply = async () => {
    setBusy(true);
    await Promise.all(open.map(async id => {
      const only = copies.get(id), { plan } = states.get(id)!;
      set(id, { step: "deleting" });
      const all = plan!.copies?.length;
      set(id, await ask(id, { ...(only && only.length !== all && { copies: only }), expect: plan!.digest }).then((done): State => done.done ? { step: "done", plan: done } : { step: "failed", error: "Nothing was deleted." },
        (error: unknown): State => ({ step: "failed", error: sentence(error instanceof Error ? error.message : String(error)) })));
    }));
    // Also when the window is gone: the list must show what happened.
    changed();
    if (!alive.current) return;
    setBusy(false);
    heading.current?.focus();
  };
  const leave = () => { if (!busy) close(); };
  const only = targets.length === 1 ? targets[0] : undefined;
  const linksOnly = chosen.length > 0 && chosen.every(id => { const steps = states.get(id)?.plan?.steps; return !!steps?.length && steps.every(step => step.was === "link"); });
  /** Nothing of that name is left afterwards, so the list has it under the deleted ones. */
  const gone = !keeps.length && targets.every(({ id }) => { const plan = states.get(id)?.plan; return chosen.includes(id) && !copies.has(id) && !plan?.left.length; });
  const complete = finished && !open.length;
  const total = targets.filter(target => states.get(target.id)?.step === "done").length;

  return <dialog ref={ref} className="computers-dialog skill-change" aria-labelledby={title} onCancel={event => { event.preventDefault(); event.stopPropagation(); leave(); }}
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") { event.preventDefault(); leave(); } }}
    onClose={event => { event.stopPropagation(); if (ref.current?.open) return; if (busy) ref.current?.showModal(); else close(); }}>
    <div className="skill-scroll">
    <h2 id={title} ref={heading} tabIndex={-1}>{complete ? "Deleted" : finished ? `Deleted on ${total} of ${chosen.length}` : `Delete “${name}”${only ? ` from ${only.name}` : ""}?`}</h2>
    {!finished && !linksOnly && <p>A backup is kept. {gone ? "“Deleted skills” at the end of the list" : `While “${name}” is still somewhere, “Earlier versions” in its details`} brings it back to the same places.</p>}
    <div className="skill-delete" role="group" aria-label="Computers">{targets.map(target => {
      const { id, blocked, offeredBy } = target, state = states.get(id), on = chosen.includes(id), done = state?.step === "done";
      if (finished && !on) return null;
      // While it looks again, the places stay where they are.
      const places = state?.plan?.copies ?? [];
      return <section key={id} aria-label={target.name} data-several={!only && !finished}>
        {!only && (finished ? <h3>{target.name}</h3> : <label className="skill-delete-computer"><input type="checkbox" checked={on} disabled={!!blocked || busy} onChange={() => toggle(id)} /> <span>{target.name}</span></label>)}
        {blocked && <p className="skills-problem">{blocked}</p>}
        {on && <>
          <div role="status">{state?.step === "looking" && <p>Looking at the folders…</p>}{state?.step === "deleting" && <p>Deleting…</p>}
            {done && <p className="skill-done">{skillDoneText(state.plan)}</p>}{state?.plan?.unfinished && <p>{SKILL_UNFINISHED_TEXT}</p>}{state?.plan?.recovered && <p>{skillRecoveredText(state.plan.recovered)}</p>}</div>
          {state?.step === "failed" && <><p role="alert" className="skills-problem">{state.error}</p><button type="button" className="btn-ghost" disabled={busy || !!blocked} aria-label={`Look at ${target.name} again`} onClick={() => void look(id, known.get(id), copies.get(id), true)}>Look again</button></>}
          {state?.step === "planned" && <ul className="skill-steps">{places.length > 1 || copies.has(id)
            ? places.map(({ path, link }) => { const goes = (copies.get(id) ?? places.map(place => place.path)).includes(path); return <li key={path}><label><input type="checkbox" checked={goes} disabled={busy} onChange={() => pick(id, places.map(place => place.path), path)} />
              <span><code>{path}</code><span>{goes ? textOf(state.plan, path) : link ? `stays, a link to ${link}` : "stays"}{!(known.get(id) ?? [path]).includes(path) && " · new since you first looked"}</span></span></label></li>; })
            : state.plan.steps.map(step => <li key={step.path}><code>{step.path}</code><span>{skillStepText(step)}</span></li>)}
            {state.plan.left.filter(left => !places.some(place => place.path === left.path) || left.reason.includes("nothing afterwards")).map(left => <li key={`left ${left.path}`}><code>{left.path}</code><span>{left.reason}</span></li>)}</ul>}
          {state?.step === "planned" && state.plan.steps.length > 0 && state.plan.steps.every(step => step.was === "link") && <p>Only {state.plan.steps.length === 1 ? "a link goes" : "links go"}, so there are no files to bring back. {gone ? "“Deleted skills” at the end of the list" : "“Earlier versions” in its details"} shows where {state.plan.steps.length === 1 ? "it" : "they"} led.</p>}
          {none(id) && <p>Choose at least one place, or take {target.name} off.</p>}
          {offeredBy && !done && <p className="skill-also">{offeredBy} syncs another “{name}” with {target.name}. That one comes when nothing of this name is there any more.</p>}
        </>}
      </section>;
    })}</div>
    {keeps.length > 0 && <p>{keeps.join(" and ")} {keeps.length === 1 ? "keeps its" : "keep their"} own “{name}”. Delete it from the details.</p>}
    {away.length > 0 && !finished && <p>Not connected, so nothing is deleted there: {away.join(", ")}.</p>}
    </div>
    <div className="skill-buttons">{complete ? <button type="button" className="btn-ghost" onClick={leave}>Close</button> : <>
      <button type="button" className="btn-ghost" disabled={busy} onClick={leave}>{finished ? "Close" : "Cancel"}</button>
      <button type="button" className="btn-danger" disabled={!ready && !busy} aria-disabled={busy} onClick={() => { if (!busy) void apply(); }}>{chosen.length > 1 && !finished ? `Delete on ${chosen.length} computers` : "Delete"}</button></>}
    </div>
  </dialog>;
}
function textOf(plan: SkillChangeAnswer, path: string): string {
  const step = plan.steps.find(item => item.path === path);
  return step ? skillStepText(step) : "";
}
