/** Encrypted browser command: queue durable mail, not terminal keystrokes. */
export interface SendSessionMessagePayload {
  bridgeId: string;
  sessionId: string;
  message: string;
  /** Stable across transport retries for this reply. */
  replyId?: string;
  /** Attention item being replied to; on durable accept the bridge resolves exactly it. */
  eventId?: string;
}

/** Acceptance means durable enqueue, not that the agent has read the reply. */
export interface SessionMessageAccepted {
  sessionId: string;
  messageId: string;
  replyId?: string;
  status: "queued";
}

export type SessionMessageErrorCode =
  | "invalid_request"
  | "session_unavailable"
  | "mail_not_ready"
  | "reply_conflict"
  | "enqueue_failed";
