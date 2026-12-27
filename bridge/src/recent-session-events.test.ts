import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecentSessionEvents } from './recent-session-events.js';

function events() {
  const recent = new RecentSessionEvents(); let cursor = 0;
  const hook = (id: string, eventName: string, data: Record<string, unknown> = {}) =>
    recent.add({ channel: `events:${id}#o`, cursor: ++cursor, data: { type: 'hook_event', eventName, data, at: `t${cursor}` } });
  const names = (limit = 100_000) => recent.list(limit).map(item => `${item.channel.split(/[:#]/)[1]} ${(item.data as { eventName: string }).eventName}`);
  return { recent, hook, names, other: (channel: string, data: unknown) => recent.add({ channel, cursor: ++cursor, data }) };
}
const question = { notification_type: 'permission_prompt', message: 'May I?' };

test('keeps the last activity of each session with its time, and nothing a tool was given or gave', () => {
  const e = events();
  e.hook('a', 'UserPromptSubmit', { prompt: 'private words' });
  e.hook('b', 'Stop', { last_assistant_message: 'private words' });
  e.hook('a', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'private words' } });
  assert.deepEqual(e.recent.list(100_000), [
    { channel: 'events:b#o', cursor: 2, data: { type: 'hook_event', eventName: 'Stop', data: {}, at: 't2' } },
    { channel: 'events:a#o', cursor: 3, data: { type: 'hook_event', eventName: 'PreToolUse', data: { tool_name: 'Bash' }, at: 't3' } },
  ]);
});

test('keeps little of a session however many kinds of events follow a notice', () => {
  const e = events();
  e.hook('a', 'Notification', question);
  for (let i = 0; i < 1000; i++) e.hook('a', 'Notification', { notification_type: `kind ${i}`, questionsSettled: `x${i}` });
  e.hook('a', 'Notification', { notification_type: 'elicitation_complete' });
  assert.deepEqual(e.recent.list(100_000).map(item => item.cursor), [1, 1001, 1002]);
});

test('keeps the last notice whole, and what came after it', () => {
  const e = events();
  e.hook('a', 'Notification', question);
  e.hook('a', 'PreToolUse', { tool_name: 'Bash' });
  e.hook('a', 'PostToolUse', { tool_name: 'Bash', questionsSettled: false });
  assert.deepEqual(e.names(), ['a Notification', 'a PostToolUse']);
  assert.deepEqual((e.recent.list(100_000)[0].data as { data: unknown }).data, question);
  e.hook('a', 'Notification', { ...question, message: 'And this?' });
  assert.deepEqual(e.names(), ['a PostToolUse', 'a Notification']);
});

test('is not pushed out by other news, and forgets a removed session', () => {
  const e = events();
  e.hook('a', 'Stop'); e.hook('b', 'Stop');
  for (let i = 0; i < 3000; i++) e.other('session-board:updates#o', { type: 'session_board_snapshot', snapshot: 'x' });
  assert.deepEqual(e.names(), ['a Stop', 'b Stop']);
  e.other('sessions:updates#o', { type: 'session_update', session: { id: 'a', status: 'removed' } });
  assert.deepEqual(e.names(), ['b Stop']);
});

test('stays within its limits: long notices are cut, and the sessions active last come first', () => {
  const e = events();
  e.hook('long', 'Notification', { ...question, message: 'm'.repeat(50_000), tool_input: 'i'.repeat(50_000) });
  assert.ok(JSON.stringify(e.recent.list(100_000)).length < 3000);
  for (let i = 0; i < 1500; i++) e.hook(`s${i}`, 'Stop');
  assert.equal(e.names(10_000_000).length, 1000);
  const few = e.names(1000);
  assert.ok(few.length > 3 && few.length < 20);
  assert.equal(few.at(-1), 's1499 Stop');
});
