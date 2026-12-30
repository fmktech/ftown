import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import type { Command, CommandResponse } from "@/types";

interface Target {
  session: { bridgeId: string; id: string };
  notice: { attentionId?: string; receivedAt: number };
}
type Send = (command: Command) => Promise<CommandResponse>;

// Keep only the account, a digest of the destination, notice and draft, plus a random reply ID.
// For a question with an id it stands as long as the text itself (begun-replies.ts), because a phone can end the app between the sending and
// the answer: the same text then keeps its ID and arrives once. Its age stands behind it, and sweepBegun removes it after a day. Other
// replies: sessionStorage survives a reload in this tab. Memory also supports restricted browser storage.
const pending = new Map<string, string>();
const sending = new Map<string, Promise<void>>();
function readIntent(key: string): string | null {
  try { return pending.get(key) ?? localStorage.getItem(key)?.split("|")[0] ?? sessionStorage.getItem(key); }
  catch { return pending.get(key) ?? null; }
}
/** False: that storage is full. This tab's own has room of its own. */
function setLasting(key: string, value: string): boolean {
  try { localStorage.setItem(key, `${value}|${Date.now()}`); return true; } catch { return false; }
}
function saveIntent(key: string, value: string | null, lasting: boolean) {
  if (value) pending.set(key, value);
  else pending.delete(key);
  try {
    if (!value) { localStorage.removeItem(key); sessionStorage.removeItem(key); }
    else if (!lasting || !setLasting(key, value)) sessionStorage.setItem(key, value);
  } catch { /* Memory retains the pending ID for the life of this page. */ }
}

function rejection(code: unknown): string | undefined {
  switch (code) {
    case "no_data_connection": case "bridge_offline": case "unsent": case "expired":
      return "Your reply was not sent. Reconnect to the computer and try again.";
    case "permission_denied": case "approval_required": return "This browser does not have permission to reply to this session.";
    case "unknown_command": case "unsupported_command": return "The computer that runs this session needs an ftown upgrade before replies can be sent.";
    case "invalid_request": return "Check your reply and try again.";
    case "session_unavailable": return "This session is no longer running. Open it to check.";
    case "mail_not_ready": return "Session mail is not ready. Reconnect the computer and try again.";
    case "reply_conflict": return "The computer recorded different content for this reply. Open the session to check.";
  }
}

const legacyUnknown = "An older ftown runs on the computer of this session and could not confirm your reply. Open the session to check its inbox before sending another message.";
const keyedUnknown = "The computer could not confirm delivery. Reconnect and send the same reply again to confirm it without creating a duplicate.";

async function submit(send: Send, key: string, entry: Target, message: string): Promise<void> {
  const previous = readIntent(key);
  if (previous === "legacy") throw new Error(legacyUnknown);
  const replyId = previous ?? uuidv4();
  const { bridgeId, id: sessionId } = entry.session;
  const eventId = entry.notice.attentionId;
  const payload = { bridgeId, sessionId, message, ...(eventId && { eventId }) };
  let legacy = false;
  let uncertain = previous !== null;
  const lasting = !!eventId;
  saveIntent(key, replyId, lasting);
  for (let attempt = 0; attempt < 2; attempt++) {
    const requestId = uuidv4();
    let response: CommandResponse;
    try { response = await send({ type: "send_message", requestId, payload: legacy ? payload : { ...payload, replyId } }); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      response = { success: false, requestId, data: { code } };
    }
    const data = response.data as Record<string, unknown> | undefined;
    if (response.success && data?.sessionId === sessionId && data.status === "queued" && typeof data.messageId === "string"
      && data.messageId.trim() && (legacy || data.replyId === replyId)) {
      saveIntent(key, null, lasting);
      return;
    }

    // Older bridges reject the extra field before enqueuing. Never fall back to an
    // unkeyed send if an earlier keyed submission might already have been accepted.
    if (!response.success && data?.code === "invalid_request" && !uncertain && !legacy && attempt === 0) {
      saveIntent(key, "legacy", lasting);
      legacy = true;
      continue;
    }
    if (!response.success) {
      const reason = rejection(response.error === "Unknown command type: send_message" ? "unknown_command" : data?.code);
      if (reason) {
        if (!uncertain) saveIntent(key, null, lasting);
        throw new Error(uncertain && data?.code !== "reply_conflict" ? keyedUnknown : reason);
      }
    }
    if (legacy) throw new Error(legacyUnknown);
    uncertain = true;
  }
  throw new Error(keyedUnknown);
}

const intentKey = (account: string, entry: Target, message: string) => `ftown:session-reply:${account}:` + uuidv5(JSON.stringify([account, entry.session.bridgeId, entry.session.id,
  entry.notice.attentionId ?? entry.notice.receivedAt, message]), uuidv5.URL);
/** Whether this very text was sent and nobody knows if it arrived. "legacy": an older computer, which would take it twice. */
export function unconfirmedReply(account: string, entry: Target, message: string): "same id" | "legacy" | null {
  const intent = message ? readIntent(intentKey(account, entry, message)) : null;
  return intent ? intent === "legacy" ? "legacy" : "same id" : null;
}

export function queueSessionReply(send: Send, account: string, entry: Target, message: string): Promise<void> {
  const key = intentKey(account, entry, message);
  const active = sending.get(key);
  if (active) return active;
  const result = submit(send, key, entry, message).finally(() => sending.delete(key));
  sending.set(key, result);
  return result;
}
