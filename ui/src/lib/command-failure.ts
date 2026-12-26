import { securityErrorMessage } from './security-presentation';

export const INTERRUPTED = 'The connection to the computer was interrupted.';
export const NOT_SENT = 'Not sent: this computer is not connected. Try again when it is.';
export const NO_ANSWER_IN_TIME = 'The computer did not answer in time.';
const UNREADABLE = "The computer's answer could not be read.";

/** Codes that do not tell whether the computer did what was asked. `bridge_offline` is the code for no reply in time. */
export const UNKNOWN_OUTCOME: ReadonlySet<string> = new Set(['outcome_unknown', 'bridge_offline', 'epoch_changed']);

/** Codes with a sentence of their own. Every other failure on the way is an interruption, whatever its text says. */
const ACCESS = new Set(['permission_denied', 'approval_required', 'endpoint_revoked', 'key_changed', 'upgrade_required', 'audit_unavailable']);

/** An answer arrived, but not one that fits the question. */
export class UnreadableAnswer extends Error { name = 'UnreadableAnswer'; }

const neverSent = new WeakSet<object>();
/** Marks a failure from before the command left the page: it can be repeated without looking first. */
export function markNeverSent(error: unknown): void { if (error && typeof error === 'object') neverSent.add(error); }

/** What the page shows and decides on when a command failed on the way. The text of such an error is for the console, not for people. */
export function commandFailure(error: unknown): { error: string; data: { code: string } } {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (ACCESS.has(code)) return { error: securityErrorMessage(error), data: { code } };
  if (code === 'unsent' || (error && typeof error === 'object' && neverSent.has(error))) return { error: NOT_SENT, data: { code: 'unsent' } };
  // The code stays: a read may be repeated on it, and what was written is not known all the same.
  if (code === 'bridge_offline') return { error: NO_ANSWER_IN_TIME, data: { code } };
  if (code === 'epoch_changed') return { error: 'ftown was started again on this computer.', data: { code } };
  return { error: error instanceof UnreadableAnswer ? UNREADABLE : INTERRUPTED, data: { code: 'outcome_unknown' } };
}

export type Outcome = 'saved' | 'refused' | 'unsent' | 'unknown';
export const NOT_KNOWN = 'Not known whether it was saved. Look before you try again.';
const codeOf = (value: unknown) => value && typeof value === 'object' && 'code' in value ? String(value.code) : '';
const UNSENT = new Set(['unsent', 'no_data_connection']);

/** What an answer says about a change. Most refusals of a computer have only a text, so an unknown code is a refusal here ... */
export function outcomeOfAnswer(response: { success: boolean; data?: unknown }): Outcome {
  if (response.success) return 'saved';
  const code = codeOf(response.data);
  return UNSENT.has(code) ? 'unsent' : UNKNOWN_OUTCOME.has(code) ? 'unknown' : 'refused';
}
/** ... and the other way round for an error of this page: only what is known not to have been sent was not saved. */
export function outcomeOfError(error: unknown): Outcome { return UNSENT.has(codeOf(error)) ? 'unsent' : 'unknown'; }

/** The error to show for a change that failed and is not checked. */
export function writeError(response: { success: boolean; error?: string; data?: unknown }, otherwise: string): Error {
  return new Error(outcomeOfAnswer(response) === 'unknown' ? NOT_KNOWN : response.error || otherwise);
}
/** The computer has something else under this ID, so what was sent first with it has arrived (bridge/src/project-board-store.ts, project-discussion.ts). */
export const idInUse = (error: string | undefined) => /^(?:Comment|Post|Thread) ID (?:is )?already in use$/.test(error ?? '');
