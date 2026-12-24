/**
 * Screen detectors for harness usage, rate, and auth pauses.
 * Phrases come from each CLI's own limit and sign-in text. A hit is a short
 * screen line, not a libc errno glued to another message.
 */
export type LimitReason = 'usage_limit' | 'rate_limit' | 'auth';

export interface LimitHit {
  reason: LimitReason;
  /** ISO time when the screen names a reset or a retry delay. */
  resetAt?: string;
  /** The screen line that matched. */
  line: string;
}

// Terminal output carries more than colour codes: tmux and capable terminals
// emit two- and three-byte escapes such as `ESC ( B`, `ESC =`, `ESC >` and
// device-attribute replies. A leftover `(B` glues onto the next word, so it
// must be stripped with the same pass as CSI/OSC or a limit phrase stops
// looking like one. Order matters: multi-byte sequences precede the generic
// escape so their payloads are consumed whole.
const ANSI_ESCAPE = new RegExp(
  [
    // CSI: ESC [ params intermediates final
    '\\x1b\\[[0-?]*[ -/]*[@-~]',
    // OSC: ESC ] … BEL or ST
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)?',
    // DCS/SOS/PM/APC strings: ESC P|X|^|_ … ST
    '\\x1b[PX^_][^\\x1b]*\\x1b\\\\',
    // Any other escape: ESC intermediates final (Fe/Fs/Fp, e.g. ESC =, ESC ( B)
    '\\x1b[ -/]*[0-~]',
  ].join('|'),
  'g',
);

const MAX_LINE = 300;
const TAIL_CHARS = 4000;

// A harness states a limit as a line of its own. Text about limits (prose, lists, quotes, code, a reply behind ⏺ or •) starts differently.
const LINE_START = '^[\\s⎿└│■✖✗⚠×!]*(?:(?:API )?Error:\\s*)?';
/** After the phrase comes nothing, or when or how to go on. */
const NOTHING = /^[\s.!]*$/;
const ADVICE = /^\W.*(?:\b(?:resets?|retry|try\s+again|try$|upgrade|paused|plan|visit|raise|continue|contact|add)\b|\s\/[a-z])/i;
/** The agent finishes on its allowance. */
const GOES_ON = /\bwrapp?(?:ing)?[ -]up\b/i;

function stated(phrase: string): (line: string) => boolean {
  const pattern = new RegExp(`${LINE_START}(?:${phrase})`, 'i');
  return line => {
    const match = pattern.exec(line);
    if (!match) return false;
    const rest = line.slice(match[0].length);
    return (NOTHING.test(rest) || ADVICE.test(rest)) && !GOES_ON.test(rest);
  };
}

const USAGE_REACHED = stated('usage limit reached');
const HIT_USAGE = stated("you['’]ve hit your usage limit");
// "You've hit your session limit", "... Opus limit", "... org's monthly spend limit". Without fast mode the session goes on.
const CLAUDE_USAGE = stated([
  "you['’]ve (?:hit|reached) your (?!fast )(?:[\\w.'’ -]{1,40} )?(?:limit|shared budget)(?: for this week)?",
  "you['’]re out of (?:extra usage|usage credits)",
  "(?:your org(?:anization)?|the organization you['’]re using) is out of usage(?: credits)?(?: for claude code)?",
  'spend limit reached',
  'credit balance (?:is )?too low',
].join('|'));
const CURSOR_USAGE = stated("(?:you['’]ve (?:hit|reached) your )?usage limit(?: reached| exceeded)?");
const RATE_EXCEEDED = stated('rate limit exceeded');
const RATE_REACHED = stated('rate limit reached');
const RATE_LIMITED = stated('rate limited');
const CURSOR_RATE = stated('rate limit(?: reached| exceeded)?');
const QUOTA_LATER = stated('quota exceeded,\\s*try again later');
const CODEX_QUOTA = stated('quota exceeded\\.\\s*check your plan and billing details');
const RESOURCE = stated('(?:\\d{3} )?RESOURCE_EXHAUSTED');
// Auth messages are complete CLI UI lines. Broad fragments such as "not
// logged in" and "sign in required" also occur in command output and docs.
const CLAUDE_AUTH = /^(?:invalid api key(?:\s*[·—-]\s*please run \/login)?|please run \/login|oauth token expired|login expired|token (?:has )?expired(?:\. please log out and sign in again\.)?)\.?$/i;
const CODEX_AUTH = /^(?:not logged in|token (?:has )?expired\. please log out and sign in again\.)$/i;
const MUSE_AUTH = /^not logged in(?:: run `muse login` first)?$/i;
const GROK_AUTH = /^(?:not logged in\. run `grok login`\.|token expired\. run `grok login` to re-authenticate|unauthorized \(401\))$/i;
const OPENCODE_AUTH = /^(?:not logged in|please run \/login|sign in required|token has expired and no refresh token is available)$/i;
const ANTIGRAVITY_AUTH = /^(?:sign in required|not logged in|cannot sign in)$/i;
const CURSOR_AUTH = /^(?:authentication required|sign in required)$/i;
const STORAGE_QUOTA = /storage quota|quota_exceeded/i;

const RANK: Record<LimitReason, number> = { usage_limit: 0, rate_limit: 1, auth: 2 };

/** Canonical harness key. `agy` is the quota id for the antigravity harness. */
export function canonicalHarness(shellType: string | undefined): string | undefined {
  const trimmed = shellType?.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === 'agy') return 'antigravity';
  return trimmed;
}

/** Text without escapes. Cursor movement separates what it draws: a step to the right is spaces, another row is a new line. */
export function stripScreenAnsi(raw: string): string {
  return raw
    .replace(/\x1b\[(\d*)C/g, (_, columns: string) => ' '.repeat(Math.min(Number(columns) || 1, 200)))
    .replace(/\x1b\[[\d;]*[ABEFHfd]/g, '\n')
    .replace(ANSI_ESCAPE, '');
}

function shortLine(line: string): string | undefined {
  const text = line.trim();
  if (!text || text.length >= MAX_LINE) return undefined;
  return text;
}

function codexQuota(line: string): boolean {
  if (/file too large/i.test(line)) return false;
  return CODEX_QUOTA(line);
}

function usageHit(shell: string, line: string): boolean {
  // Cursor's local bundle has the auth strings. The limit phrases are screen text.
  if (shell === 'cursor') {
    if (STORAGE_QUOTA.test(line)) return false;
    return CURSOR_USAGE(line);
  }
  if (shell === 'codex' && (HIT_USAGE(line) || codexQuota(line))) return true;
  if (shell === 'claude' && CLAUDE_USAGE(line)) return true;
  if (shell === 'muse' || shell === 'claude' || shell === 'codex' || shell === 'grok' || shell === 'opencode' || shell === 'antigravity') {
    return USAGE_REACHED(line);
  }
  return false;
}

function rateHit(shell: string, line: string): boolean {
  if (shell === 'cursor') {
    if (STORAGE_QUOTA.test(line)) return false;
    return CURSOR_RATE(line);
  }
  if (shell === 'muse') return RATE_LIMITED(line);
  if (shell === 'opencode' || shell === 'antigravity') {
    if (RESOURCE(line)) return true;
  }
  if (shell === 'antigravity' && QUOTA_LATER(line)) return true;
  if (shell === 'claude' || shell === 'codex' || shell === 'grok' || shell === 'opencode' || shell === 'antigravity') {
    if (RATE_EXCEEDED(line)) return true;
  }
  if (shell === 'codex' && RATE_REACHED(line)) return true;
  return false;
}

function authHit(shell: string, line: string): boolean {
  if (shell === 'cursor') return CURSOR_AUTH.test(line);
  if (shell === 'muse') return MUSE_AUTH.test(line);
  if (shell === 'claude') return CLAUDE_AUTH.test(line);
  if (shell === 'codex') return CODEX_AUTH.test(line);
  if (shell === 'grok') return GROK_AUTH.test(line);
  if (shell === 'opencode') return OPENCODE_AUTH.test(line);
  if (shell === 'antigravity') return ANTIGRAVITY_AUTH.test(line);
  return false;
}

function matchLine(shell: string, line: string): LimitReason | undefined {
  if (usageHit(shell, line)) return 'usage_limit';
  if (rateHit(shell, line)) return 'rate_limit';
  if (authHit(shell, line)) return 'auth';
  return undefined;
}

function unitMs(unit: string): number {
  const name = unit.toLowerCase();
  if (name.startsWith('d')) return 86_400_000;
  if (name.startsWith('h')) return 3_600_000;
  if (name.startsWith('m')) return 60_000;
  return 1000;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** "resets Mon 12:00am", "resets Dec 1", "resets Dec 28 at 3pm", "try again at Dec 25th, 2026 3:05 PM". */
function resetDate(text: string, now: Date): string | undefined {
  const match = text.match(new RegExp('\\b(?:resets|try\\s+again)(?:\\s+(?:at|on))?\\s+'
    + `(?:(${DAYS.join('|')})[a-z]*|(${MONTHS.join('|')})[a-z]*\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?)\\b`
    + '(?:,?\\s+(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b)?', 'i'));
  if (!match) return undefined;
  const [, day, month, date, year, hourText, minute, half] = match;
  let hour = Number(hourText ?? 0);
  if (half) hour = hour % 12 + (half.toLowerCase() === 'pm' ? 12 : 0);
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, Number(minute ?? 0));
  if (day) {
    target.setDate(target.getDate() + (DAYS.indexOf(day.toLowerCase()) - target.getDay() + 7) % 7);
    if (target <= now) target.setDate(target.getDate() + 7);
  } else {
    target.setFullYear(year ? Number(year) : now.getFullYear(), MONTHS.indexOf(month.toLowerCase()), Number(date));
    if (!year && target <= now) target.setFullYear(target.getFullYear() + 1);
  }
  return target.toISOString();
}

/** Clock without a date is later today, or tomorrow when that time has passed. */
export function parseResetAt(text: string, now: Date): string | undefined {
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (iso) {
    const parsed = new Date(iso[1]);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  const duration = text.match(/(?:retry in|try again in|retry after)\s+(\d+)\s*(days?|hours?|minutes?|seconds?|d|h|m|s)\b/i);
  if (duration) {
    const amount = Number(duration[1]);
    if (Number.isFinite(amount) && amount >= 0) {
      return new Date(now.getTime() + amount * unitMs(duration[2])).toISOString();
    }
  }
  const dated = resetDate(text, now);
  if (dated) return dated;
  const ampm = text.match(/\bresets(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i)
    ?? text.match(/\btry\s+again\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  const clock = ampm ?? text.match(/\bresets(?:\s+at)?\s+(\d{1,2}):(\d{2})\b/);
  if (!clock) return undefined;
  let hour = Number(clock[1]);
  const minute = clock[2] ? Number(clock[2]) : 0;
  const suffix = ampm ? clock[3]?.toLowerCase() : undefined;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return undefined;
  if (suffix) {
    if (hour < 1 || hour > 12) return undefined;
    if (hour === 12) hour = suffix === 'am' ? 0 : 12;
    else if (suffix === 'pm') hour += 12;
  } else if (hour > 23) {
    return undefined;
  }
  const target = new Date(now.getTime());
  target.setSeconds(0, 0);
  target.setHours(hour, minute, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target.toISOString();
}

/**
 * Recognise a usage, rate, or auth pause on a harness screen.
 * Unknown harnesses return undefined; those sessions still fail closed on
 * error and on an exit that never reported a result.
 */
export function detectLimit(shellType: string | undefined, screen: string, now: Date = new Date()): LimitHit | undefined {
  const shell = canonicalHarness(shellType);
  if (!shell || !screen) return undefined;
  const sanitized = stripScreenAnsi(screen);
  const window = sanitized.length > TAIL_CHARS ? sanitized.slice(-TAIL_CHARS) : sanitized;
  const lines = window.split(/\r\n|\n|\r/);
  let best: { reason: LimitReason; index: number; line: string } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = shortLine(lines[index] ?? '');
    if (!line) continue;
    const reason = matchLine(shell, line);
    if (!reason) continue;
    if (!best || RANK[reason] < RANK[best.reason] || (reason === best.reason && index >= best.index)) {
      best = { reason, index, line };
    }
  }
  if (!best) return undefined;
  const nearby = lines.slice(best.index, best.index + 6).join('\n');
  const resetAt = parseResetAt(nearby, now);
  return { reason: best.reason, line: best.line, ...(resetAt ? { resetAt } : {}) };
}

const PROMPT = /^[\s│┃|]*[›❯>](?:\s|$)/;
const RULE = /^[\s─━═╭╮╰╯│┃|_-]*$/;

/**
 * A limit that is the last output above the prompt. Claude shows it right below what the user wrote; for the others that last piece of
 * output must begin with it.
 */
export function limitAbovePrompt(shellType: string | undefined, screen: string, now: Date = new Date()): LimitHit | undefined {
  const lines = stripScreenAnsi(screen).split(/\r\n|\n|\r/);
  let end = lines.length - 1;
  while (end > 0 && !PROMPT.test(lines[end])) end--;
  while (end > 0 && RULE.test(lines[end - 1])) end--;
  if (end <= 0) return undefined;
  let start = end;
  while (start > 0 && !RULE.test(lines[start - 1])) start--;
  const hit = detectLimit(shellType, lines.slice(start, end).join('\n'), now);
  return hit && (canonicalHarness(shellType) === 'claude' || hit.line === lines[start].trim()) ? hit : undefined;
}
