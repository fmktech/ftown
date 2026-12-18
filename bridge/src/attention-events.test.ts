import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAttentionHook, progressHookActivity, sanitizeAttentionText, sanitizeProgressHook } from './attention-events.js';

test('attention requires allowlisted genuine Notification or ask-user hooks', () => {
  assert.deepEqual(classifyAttentionHook('Notification', { notification_type: 'idle_prompt', message: 'permission required' }), {});
  assert.equal(classifyAttentionHook('Stop', { message: 'please approve' }).attention, undefined);
  assert.equal(classifyAttentionHook('PostToolUse', { tool_name: 'AskUserQuestion' }).attention, undefined);
  for (const tool_name of ['AskUserQuestion', 'functions.request_user_input', 'mcp__ftown__ask_user']) {
    const result = classifyAttentionHook('PreToolUse', { tool_name, tool_input: { questions: [{ question: 'Which branch?' }] }, secret: 'never-copy-this' });
    assert.equal(result.attention?.type, 'ask_user');
    assert.equal(result.attention?.message, 'Which branch?');
    assert.ok(!JSON.stringify(result).includes('never-copy-this'));
  }
  assert.equal(classifyAttentionHook('Notification', { notification_type: 'permission_prompt' }).attention?.type, 'permission_prompt');
});

test('excerpts are bounded plain text with common credential formats redacted', () => {
  const result = classifyAttentionHook('Notification', {
    notification_type: 'agent_needs_input', title: 'x'.repeat(300),
    message: '\x1b[31mQuestion\x1b[0m\x00 API_KEY=topsecret Bearer abc.def.ghi ' + 'z'.repeat(3000),
    env: { SUPER_SECRET: 'never-copy-this' },
  });
  assert.equal(result.attention?.title.length, 200);
  assert.equal(result.attention?.message.length, 2000);
  assert.ok(!JSON.stringify(result).includes('topsecret'));
  assert.ok(!JSON.stringify(result).includes('abc.def.ghi'));
  assert.ok(!JSON.stringify(result).includes('never-copy-this'));
  assert.equal(sanitizeAttentionText('\x1b]8;;https://evil\x07hello\x1b]8;;\x07', 200), 'hello');
});

test('unrelated tools and Stop do not resolve questions; explicit continuation does', () => {
  assert.equal(classifyAttentionHook('PostToolUse', {}).resolve, undefined);
  assert.equal(classifyAttentionHook('Stop', {}).resolve, undefined);
  assert.equal(classifyAttentionHook('UserPromptSubmit', {}).resolve, 'user_prompt');
  assert.equal(classifyAttentionHook('Notification', { notification_type: 'elicitation_complete' }).resolve, 'elicitation_complete');
  assert.equal(classifyAttentionHook('SessionEnd', {}).resolve, 'session_end');
});

test('AskUserQuestion PreToolUse carries a hook prompt; PostToolUse reports the completed tool id', () => {
  const input = { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] };
  const pre = classifyAttentionHook('PreToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu9', tool_input: input });
  assert.equal(pre.attention?.type, 'ask_user');
  assert.equal(pre.attention?.prompt?.channel, 'hook');
  assert.equal(pre.attention?.prompt?.questions[0].options.length, 2);
  assert.equal(classifyAttentionHook('PreToolUse', { tool_name: 'request_user_input', tool_input: input }).attention?.prompt, undefined);
  assert.equal(classifyAttentionHook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'x' }] } }).attention?.prompt, undefined);
  const post = classifyAttentionHook('PostToolUse', { tool_name: 'AskUserQuestion', tool_use_id: 'tu9' });
  assert.equal(post.toolComplete, 'tu9');
  assert.equal(post.resolve, undefined);
  assert.equal(classifyAttentionHook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'tu9' }).toolComplete, undefined);
  assert.equal(classifyAttentionHook('Notification', { notification_type: 'agent_needs_input', message: 'm', prompt: input }).attention?.prompt, undefined);
});

test('FtownProgress maps running work to tool_use and is sanitized to counts and a short status', () => {
  assert.equal(classifyAttentionHook('FtownProgress', { progress: { kind: 'subagents', running: 2 } }).activity, 'tool_use');
  assert.equal(classifyAttentionHook('FtownProgress', { progress: { kind: 'subagents', running: 0 } }).activity, undefined);
  assert.equal(classifyAttentionHook('FtownProgress', { progress: { kind: 'jobs', running: 0 } }).activity, 'idle');
  assert.equal(classifyAttentionHook('FtownProgress', { progress: 'bad' }).activity, undefined);
  assert.equal(progressHookActivity({}), undefined);
  const clean = sanitizeProgressHook({
    session_id: 'omp', tool_call_id: 'c1', tool_name: 'task', output: 'secret subagent output',
    progress: { kind: 'subagents', total: 3, running: 2, done: 1, failed: -1, label: 'x' },
    status_text: `waiting on 2 subagents \x1b[31mAPI_KEY=abc ${'y'.repeat(300)}`,
  });
  assert.deepEqual(Object.keys(clean).sort(), ['progress', 'session_id', 'status_text', 'tool_call_id', 'tool_name']);
  assert.deepEqual(clean.progress, { kind: 'subagents', total: 3, running: 2, done: 1 });
  assert.equal((clean.status_text as string).length, 120);
  assert.match(clean.status_text as string, /^waiting on 2 subagents API_KEY=\[redacted\]/);
});
