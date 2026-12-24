/** Shared by the bridge and the dashboard, so that both tell finished work from a question in the same way. */
const FINISHED_TITLE = /^(work|task)\s+(complete|completed|done|finished)[.!]?$/i;
/** Words that can carry a request or say that something is open, and every address to the reader. */
const ASKS_SOMETHING = new RegExp("[?\\uFF1F\\u061F]|\\b(" + [
  "you", "your", "yours", "please", "reply", "respond", "answer", "confirm", "tell me", "let me", "let us", "want me", "should (i|we)", "shall (i|we)", "can (i|we)", "may (i|we)",
  "need", "needs", "needed", "required", "requires", "wait", "waits", "waiting", "await", "awaits", "awaiting", "pending", "blocked", "missing", "cannot", "can't", "can\u2019t", "unable", "until", "unless", "once",
  "review", "approve", "approval", "permission", "sign[- ]?off", "go[- ]?ahead", "merge", "ready (to|for)", "choose", "choice", "pick", "decide", "decision", "which", "whether", "question", "questions",
  "check", "look", "try", "say", "next", "help me", "help us", "input from", "feedback", "wanted", "or", "either",
  "not", "\\w+n['\u2019]t", "expired", "fail", "fails", "failed", "failing", "failure", "broken", "red", "stopped", "stuck", "aborted", "incomplete", "unfinished", "remaining", "remains", "still", "except",
].join("|") + ")\\b", "i");
/** A sentence or a list item that starts with an order: "Deploy it with the script." */
const ORDER = new RegExp("(^|[.!:;]\\s+|\\n)[\\s*\\d.)-]*(" + [
  "add", "ask", "call", "change", "click", "close", "compare", "contact", "copy", "create", "delete", "deploy", "disable", "download", "enable", "fix", "give", "go", "grant", "install", "keep", "leave", "log in", "make", "move",
  "open", "pay", "provide", "publish", "push", "read", "release", "remove", "rename", "restart", "restore", "rotate", "run", "see", "send", "set", "sign in", "start", "stop", "switch", "take", "test", "turn", "update", "upload", "use", "verify", "visit", "write",
].join("|") + ")\\b", "i");
/** Common English words, and no letter outside A to Z: the words above say nothing about a text in another language. */
const ENGLISH = /\b(the|and|are|were|with|this|that|from|all|have)\b/i;
const FOREIGN_LETTER = /(?![A-Za-z])\p{L}/u;

/** The bridge cuts a longer message here, so a text of this length may have lost its end, where a request usually stands. */
export const NOTICE_MESSAGE_MAX = 2000;

export interface NoticeText {
  type: string;
  title: string;
  message: string;
  prompt?: unknown;
  escalatedAt?: unknown;
}

/** Only a guess from the text, used because agents do not mark finished work. A marker from the agent should replace this call. */
function textSaysFinished(title: string, message: string): boolean {
  return FINISHED_TITLE.test(title.trim()) && message.length < NOTICE_MESSAGE_MAX
    && !ASKS_SOMETHING.test(message) && !ORDER.test(message) && ENGLISH.test(message) && !FOREIGN_LETTER.test(message);
}

/**
 * A note that only reports finished work: no question attached, not passed on by a parent, the usual title and an English
 * text that asks for nothing. Any doubt leaves it among the questions. A list of words cannot recognise every request, so
 * a finished note must stay readable without a tap.
 */
export function isFinishedNotice(notice: NoticeText): boolean {
  return notice.type === "agent_needs_input" && !notice.prompt && !notice.escalatedAt && textSaysFinished(notice.title, notice.message);
}
