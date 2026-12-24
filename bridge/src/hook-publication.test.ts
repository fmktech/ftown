import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hookPublication } from './hook-publication.js';

test('a published hook event carries the time the bridge received it', () => {
  const event = { sessionId: 's1', eventName: 'PreToolUse', data: { tool_name: 'Bash' }, source: 'env' };
  const received = Date.parse('2026-12-24T09:00:00.000Z');
  assert.deepEqual(hookPublication(event, received), { type: 'hook_event', eventName: 'PreToolUse', data: { tool_name: 'Bash' }, at: '2026-12-24T09:00:00.000Z' });
  const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  assert.deepEqual(hookPublication(event, received, usage).usage, usage);
});
