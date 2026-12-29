import { createHash } from 'node:crypto';
import { cutText, PROMPT_CHARS } from './session-fit.js';
import { reviewOf } from './coordination/contract.js';
import type { Session } from './types.js';

export function prReviewGeneration(linkId: string): string {
  return createHash('sha256').update(`ftown-pr-review:${linkId}`, 'utf8').digest('hex');
}

/**
 * Returns a wire-safe shallow copy of a Session with `env` removed.
 *
 * `env` maps a provider token into the session (ANTHROPIC_AUTH_TOKEN /
 * ANTHROPIC_API_KEY) and must NEVER cross the wire — it would leak the token to
 * the browser via Centrifugo publications and HTTP/command response bodies.
 * The server-side store keeps `env` (spawn/resume need it); this strip is only
 * for egress. The input is never mutated.
 */
export function toWireSession(session: Session): Session {
  const { env: _env, previewSource: _previewSource, pullRequestLinkId, pullRequestReviewGeneration: _derived, ...rest } = session;
  const review = reviewOf(rest.card);
  // The page asks by this id; an older card gets its time as one.
  if (review) rest.card = { ...rest.card!, reviewId: review };
  return { ...rest, ...(session.pullRequestUrl && pullRequestLinkId ? { pullRequestReviewGeneration: prReviewGeneration(pullRequestLinkId) } : {}) };
}

/** Dashboard lists and deltas load complete plans through the authoritative board snapshot, and show only the beginning of a prompt. */
export function toDashboardWireSession(session: Session): Omit<Session, 'plan'> {
  const { plan: _plan, ...wire } = toWireSession(session);
  return wire.prompt === undefined ? wire : { ...wire, prompt: cutText(wire.prompt, PROMPT_CHARS) };
}
