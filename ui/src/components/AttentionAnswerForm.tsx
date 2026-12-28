"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { AttentionAnswerEntry, AttentionPrompt } from "../../../bridge/src/attention-prompt-protocol";
import { validateAttentionAnswer } from "../../../bridge/src/attention-prompt";
import type { AnswerDraft } from "./AttentionDrafts";

export type AttentionAnswerSubmitResult = { ok: true; message: string } | { ok: false; message: string };

export interface AttentionAnswerFormProps {
  prompt: AttentionPrompt;
  sessionName: string;
  disabledReason?: string;
  onSubmit: (answers: AttentionAnswerEntry[]) => Promise<AttentionAnswerSubmitResult>;
  onAnswerInTerminal?: () => void;
  /** Short options side by side, and the text field and Send answer only once they are needed. */
  compact?: boolean;
  /** The question is not open any more: what was filled in stays readable, and nothing can be sent. */
  closed?: boolean;
  /** The text typed so far, empty once it was sent. */
  onText?: (text: string) => void;
  /** What is filled in so far, when it is kept outside of the form. Null is an empty form. */
  draft?: AnswerDraft | null;
  onDraft?: (change: (draft: AnswerDraft | null) => AnswerDraft | null) => void;
}

export function AttentionAnswerForm({ prompt, sessionName, disabledReason, onSubmit, onAnswerInTerminal, compact = false, closed = false, onText, draft, onDraft }: AttentionAnswerFormProps) {
  const baseId = useId();
  const [ownDraft, setOwnDraft] = useState<AnswerDraft | null>(null);
  const changeDraft = onDraft ?? setOwnDraft;
  // What was sent stays to be seen in this form; it is no draft any more.
  const [sent, setSent] = useState<AnswerDraft | null>(null);
  const question = JSON.stringify(prompt);
  const kept = sent ?? (onDraft ? draft : ownDraft);
  const filled = kept?.question === question ? kept : null;
  const entries = filled?.entries ?? [];
  const [textOpen, setTextOpen] = useState<ReadonlySet<number>>(new Set());
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState("");
  const [error, setError] = useState("");
  const pendingRef = useRef(false);

  const entryAt = (index: number): AttentionAnswerEntry => entries[index] ?? { selected: [], text: "" };
  const current: AttentionAnswerEntry[] = prompt.questions.map((_, index) => {
    const entry = entryAt(index);
    return entry.text?.trim() ? { selected: entry.selected, text: entry.text } : { selected: entry.selected };
  });
  const checked = validateAttentionAnswer(prompt, current);
  const started = current.some(entry => entry.selected.length > 0 || !!entry.text) || textOpen.size > 0;
  const off = !!disabledReason || !!done || closed, locked = pending || off;
  const text = done ? "" : current.flatMap(entry => entry.text ? [entry.text] : []).join("\n\n");
  useEffect(() => { onText?.(text); }, [text, onText]);

  function changeFilled(change: (draft: AnswerDraft) => AnswerDraft) {
    changeDraft(previous => change(previous?.question === question ? previous : { question, entries: [] }));
  }
  function update(index: number, change: (entry: AttentionAnswerEntry) => AttentionAnswerEntry) {
    changeFilled(previous => ({ ...previous, entries: prompt.questions.map((_, i) => {
      const entry = previous.entries[i] ?? { selected: [], text: "" };
      return i === index ? change(entry) : entry;
    }) }));
    setError("");
  }
  function toggle(index: number, option: number, multi: boolean) {
    update(index, entry => {
      if (!multi) return { ...entry, selected: [option] };
      const selected = entry.selected.includes(option) ? entry.selected.filter(value => value !== option) : [...entry.selected, option].sort((a, b) => a - b);
      return { ...entry, selected };
    });
  }
  async function submit() {
    if (pendingRef.current || locked || !checked.ok) return;
    pendingRef.current = true;
    setPending(true);
    setError("");
    try {
      const result = await onSubmit(checked.value);
      if (result.ok) { setSent(filled); setDone(result.message); changeDraft(now => now === filled ? null : now); }
      else setError(result.message);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not send the answer. Try again.");
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  return (
    <form
      aria-label={`Answer ${sessionName}`}
      className="min-w-0 space-y-3"
      onSubmit={event => {
        event.preventDefault();
        void submit();
      }}
    >
      {prompt.channel === "hook" && <p className="text-xs text-[var(--text-muted)]">If the session has stopped waiting, your answer will be sent to its inbox.</p>}
      {prompt.questions.map((question, index) => {
        const multi = question.multiSelect;
        const hasOptions = question.options.length > 0;
        const groupId = `${baseId}-q${index}`;
        const chips = compact && !question.options.some(option => option.description);
        const showText = question.allowText && (!compact || (!hasOptions && prompt.questions.length > 1) || textOpen.has(index) || !!entryAt(index).text);
        const openText = question.allowText && !showText && <button type="button" className={`${hasOptions ? "btn-ghost" : "btn-accent"} min-h-11`} onClick={() => setTextOpen(previous => new Set(previous).add(index))}>{hasOptions ? "Other…" : "Reply"}</button>;
        return (
          <fieldset key={index} disabled={locked} className="min-w-0 space-y-2 border-0 p-0">
            <legend className="mb-1 min-w-0 max-w-full">
              {question.header && <span className="block break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{question.header}</span>}
              <span className="block whitespace-pre-wrap break-words text-sm font-semibold [overflow-wrap:anywhere]">{question.question}</span>
            </legend>
            <div className={chips ? "flex flex-wrap gap-2" : "space-y-2"}>
            {question.options.map((option, optionIndex) => {
              const id = `${groupId}-o${optionIndex}`;
              return (
                <label
                  key={optionIndex}
                  htmlFor={id}
                  className={`flex min-h-11 min-w-0 cursor-pointer gap-2 rounded-md ${chips ? "max-w-full items-center" : "w-full items-start"} border border-[var(--border-muted)] bg-[var(--bg-surface)] p-2`}
                >
                  <input
                    id={id}
                    type={multi ? "checkbox" : "radio"}
                    name={groupId}
                    className={chips ? "shrink-0" : "mt-1 shrink-0"}
                    disabled={locked}
                    checked={entryAt(index).selected.includes(optionIndex)}
                    onChange={() => toggle(index, optionIndex, multi)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm [overflow-wrap:anywhere]">{option.label}</span>
                    {option.description && <span className="block break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{option.description}</span>}
                  </span>
                </label>
              );
            })}
            {openText}
            </div>
            {showText && (
              <label htmlFor={`${groupId}-text`} className="flex min-w-0 flex-col gap-1 text-xs text-[var(--text-muted)]">
                {hasOptions ? "Other answer or note (optional)" : "Your answer"}
                <textarea
                  id={`${groupId}-text`}
                  autoFocus={compact && textOpen.has(index)}
                  onFocus={() => setTextOpen(previous => previous.has(index) ? previous : new Set(previous).add(index))}
                  className="min-h-20 w-full min-w-0 rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] p-2 text-sm text-[var(--text-primary)]"
                  value={entryAt(index).text ?? ""}
                  disabled={locked}
                  onChange={event => update(index, entry => ({ ...entry, text: event.target.value }))}
                />
              </label>
            )}
          </fieldset>
        );
      })}
      {disabledReason && !closed && <p className="text-xs text-[var(--text-muted)]">{disabledReason}</p>}
      {!closed && (!compact || started || prompt.channel === "hook") && <div className="flex flex-wrap gap-2">
        {(!compact || started) && <button type="submit" className="btn-accent min-h-11 aria-disabled:opacity-50" /* Switched off it would lose the focus, and a failure would leave the person nowhere. */ disabled={off || !checked.ok} aria-disabled={pending || undefined}>
          {pending ? "Sending..." : "Send answer"}
        </button>}
        {prompt.channel === "hook" && onAnswerInTerminal && (
          <button type="button" className="btn-ghost min-h-11" disabled={pending || !!done} onClick={onAnswerInTerminal}>
            Answer in terminal
          </button>
        )}
      </div>}
      {done && (
        <p role="status" className="break-words text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="break-words text-xs text-[var(--status-error)] [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
    </form>
  );
}
