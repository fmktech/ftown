import { turnEnd } from './turn-over.js';

/** One entry of the news, as a long poll gives it. */
export type NewsItem = { channel: string; data: unknown; cursor: number };
type Hook = { type: 'hook_event'; eventName: string; data: Record<string, unknown>; at?: unknown; usage?: unknown };

const NOTICES = new Set(['permission_prompt', 'elicitation_dialog', 'agent_needs_input']);
const ASKING_TOOLS = new Set(['askuserquestion', 'askquestion', 'askuser', 'requestuserinput', 'ftownaskuser']);
const ACTIVITY = new Set(['UserPromptSubmit', 'beforeSubmitPrompt', 'sessionStart', 'PreToolUse', 'preToolUse', 'beforeShellExecution',
  'beforeMCPExecution', 'PostToolUse', 'postToolUse', 'afterShellExecution', 'afterFileEdit', 'afterMCPExecution', 'Stop', 'stop',
  'SessionEnd', 'sessionEnd', 'postToolUseFailure']);
const CAN_END_A_NOTICE = new Set(['UserPromptSubmit', 'beforeSubmitPrompt', 'PostToolUse', 'postToolUse', 'postToolUseFailure', 'Notification']);
/** The kinds a dashboard tells apart after a notice. Any other is only another one: what is kept for a session stays small. */
const ANSWERED = new Set(['elicitation_complete', 'elicitation_response']);
const MAX_SESSIONS = 1000, MAX_NOTICE_BYTES = 8_000;

/** The end of a turn that can have ended a question, as `background_tasks` without what the tasks are. */
function endOf(name: string, data: Record<string, unknown>): { type: string }[] | undefined {
  const end = turnEnd(name, data);
  return end && !end.agents.length ? end.commandsGoOn ? [{ type: 'shell' }] : [] : undefined;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, length: number) => typeof value === 'string' ? value.slice(0, length) : undefined;

function isNotice(name: string, data: Record<string, unknown>): boolean {
  if (name === 'Notification') return typeof data.notification_type === 'string' && NOTICES.has(data.notification_type);
  const tool = typeof data.tool_name === 'string' ? data.tool_name : data.toolName;
  return (name === 'PreToolUse' || name === 'preToolUse') && typeof tool === 'string' && ASKING_TOOLS.has(tool.replace(/[^a-z0-9]/gi, '').toLowerCase());
}
/** A heartbeat of work the agent waits on says something only while it runs, or when background jobs have ended. */
function showsActivity(name: string, data: Record<string, unknown>): boolean {
  if (name !== 'FtownProgress') return ACTIVITY.has(name);
  const progress = record(data.progress) ? data.progress : undefined;
  return typeof progress?.running === 'number' && (progress.running > 0 || progress.kind === 'jobs');
}
/** What a dashboard reads of an event to show activity, or that a notice has ended: names and marks, not what a tool was given or gave. */
function brief(name: string, data: Record<string, unknown>): Record<string, unknown> {
  const { injected, questionsSettled, synthetic, notification_type } = data;
  const progress = record(data.progress) ? { kind: data.progress.kind, running: data.progress.running } : undefined;
  return Object.fromEntries(Object.entries({ injected, questionsSettled, synthetic, progress,
    notification_type: text(notification_type, 60), tool_name: text(data.tool_name, 200), toolName: text(data.toolName, 200),
    status_text: text(data.status_text, 120), command: text(data.command, 60), background_tasks: endOf(name, data) }).filter(([, value]) => value !== undefined));
}
function shortNotice(name: string, data: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(data)) <= MAX_NOTICE_BYTES) return data;
  return { ...brief(name, data), attentionId: data.attentionId, attentionSequence: data.attentionSequence, title: text(data.title, 200), message: text(data.message, 2000) };
}

/**
 * What a dashboard that has just been opened needs of older news: for each session the last event that shows what it is doing,
 * and the last notice, with what came after it and may have ended it. The dashboard decides that by its own rules, and takes
 * a notice with an entry in the attention store from there. Kept apart from the news themselves, where long plans push short events out.
 */
export class RecentSessionEvents {
  private sessions = new Map<string, Map<string, NewsItem>>();

  add(item: NewsItem): void {
    const { channel, data } = item;
    if (!record(data)) return;
    if (data.type === 'session_update' && record(data.session) && data.session.status === 'removed' && typeof data.session.id === 'string') {
      for (const known of this.sessions.keys()) if (known.startsWith(`events:${data.session.id}#`)) this.sessions.delete(known);
      return;
    }
    if (!channel.startsWith('events:') || data.type !== 'hook_event' || typeof data.eventName !== 'string' || !record(data.data)) return;
    const event = data as Hook, name = event.eventName;
    const kept = this.sessions.get(channel) ?? new Map<string, NewsItem>();
    const put = (key: string, content: Record<string, unknown>) => {
      kept.delete(key); // a later one goes to the end
      kept.set(key, { channel, cursor: item.cursor, data: { type: event.type, eventName: name, data: content,
        ...(event.at === undefined ? {} : { at: event.at }), ...(event.usage === undefined ? {} : { usage: event.usage }) } });
    };
    if (isNotice(name, event.data)) {
      for (const key of [...kept.keys()]) if (key !== 'activity') kept.delete(key);
      put('notice', shortNotice(name, event.data));
    } else if (kept.has('notice') && (CAN_END_A_NOTICE.has(name) || event.data.questionsSettled === true || endOf(name, event.data))) {
      const { injected, questionsSettled, notification_type } = brief(name, event.data), kind = ANSWERED.has(String(notification_type)) && notification_type;
      put(JSON.stringify(['after', CAN_END_A_NOTICE.has(name) && name, injected === true, typeof questionsSettled === 'boolean' && [questionsSettled], kind, endOf(name, event.data)]), brief(name, event.data));
    }
    if (showsActivity(name, event.data)) put('activity', brief(name, event.data));
    if (!kept.size) return;
    this.sessions.delete(channel);
    this.sessions.set(channel, kept);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
  }

  /** In the order they came, each once. Over the limit the sessions that were active last win. */
  list(limitBytes: number): NewsItem[] {
    const items: NewsItem[] = [];
    let bytes = 0;
    for (const kept of [...this.sessions.values()].reverse()) {
      // The notice is the fuller copy of an event that is both.
      const byCursor = new Map<number, NewsItem>();
      for (const [key, item] of kept) if (key === 'notice' || !byCursor.has(item.cursor)) byCursor.set(item.cursor, item);
      const size = Buffer.byteLength(JSON.stringify([...byCursor.values()]));
      if (bytes + size > limitBytes) break;
      bytes += size; items.push(...byCursor.values());
    }
    return items.sort((a, b) => a.cursor - b.cursor);
  }
}
