import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectLimit, parseResetAt, stripScreenAnsi } from './harness-limits.js';

const NOW = new Date(2026, 0, 2, 8, 0, 0);

function at(hour: number, minute = 0): string {
  return new Date(2026, 0, 2, hour, minute, 0, 0).toISOString();
}

test('muse usage limit parses a clock reset on the same screen', () => {
  const hit = detectLimit('muse', 'working\nUsage limit reached\nresets at 9:00 PM\n', NOW);
  assert.equal(hit?.reason, 'usage_limit');
  assert.equal(hit?.resetAt, at(21));
  assert.match(hit?.line ?? '', /Usage limit reached/);
});

test('muse rate limit and auth screens', () => {
  const rate = detectLimit('muse', 'rate limited — try again in 5m', NOW);
  assert.equal(rate?.reason, 'rate_limit');
  assert.equal(rate?.resetAt, new Date(NOW.getTime() + 5 * 60_000).toISOString());
  const retryAfter = detectLimit('muse', 'rate limited (retry after 30s)', NOW);
  assert.equal(retryAfter?.reason, 'rate_limit');
  assert.equal(retryAfter?.resetAt, new Date(NOW.getTime() + 30_000).toISOString());
  assert.equal(detectLimit('muse', 'not logged in: run `muse login` first')?.reason, 'auth');
  assert.equal(detectLimit('muse', 'Not logged in — run /login'), undefined);
});

test('claude usage, rate, and auth screens', () => {
  assert.equal(detectLimit('claude', 'Usage limit reached')?.reason, 'usage_limit');
  assert.equal(detectLimit('claude', 'rate limit exceeded')?.reason, 'rate_limit');
  assert.equal(detectLimit('claude', 'Please run /login')?.reason, 'auth');
  assert.equal(detectLimit('claude', 'Not logged in. Run claude auth login to authenticate.'), undefined);
  assert.equal(detectLimit('claude', 'Login expired')?.reason, 'auth');
  assert.equal(detectLimit('claude', 'Invalid API key · Please run /login')?.reason, 'auth');
  assert.equal(detectLimit('claude', 'OAuth token expired')?.reason, 'auth');
  assert.equal(detectLimit('claude', 'token has expired')?.reason, 'auth');
  assert.equal(detectLimit('claude', 'gh --help\n auth Authenticate gh and git with GitHub\n'), undefined);
  assert.equal(detectLimit('claude', 'git status\n# See docs about auth and login\n'), undefined);
  assert.equal(detectLimit('claude', 'Documentation: Please run /login to authenticate'), undefined);
});

test('codex usage sentence, apostrophes, and billing quota', () => {
  assert.equal(detectLimit('codex', "You've hit your usage limit.")?.reason, 'usage_limit');
  assert.equal(detectLimit('codex', 'You’ve hit your usage limit.')?.reason, 'usage_limit');
  assert.equal(detectLimit('codex', 'Usage limit reached')?.reason, 'usage_limit');
  assert.equal(detectLimit('codex', 'rate limit reached')?.reason, 'rate_limit');
  assert.equal(detectLimit('codex', 'Not logged in')?.reason, 'auth');
  assert.equal(detectLimit('codex', 'token has expired. Please log out and sign in again.')?.reason, 'auth');
  assert.equal(detectLimit('codex', 'Quota exceeded. Check your plan and billing details.')?.reason, 'usage_limit');
  assert.equal(detectLimit('codex', 'Quota exceededFile too large'), undefined);
  assert.equal(detectLimit('codex', 'Quota exceeded'), undefined);
});

test('grok usage, rate, and auth screens', () => {
  assert.equal(detectLimit('grok', 'usage limit reached')?.reason, 'usage_limit');
  assert.equal(detectLimit('grok', 'rate limit exceeded')?.reason, 'rate_limit');
  assert.equal(detectLimit('grok', 'Not logged in. Run `grok login`.')?.reason, 'auth');
  assert.equal(detectLimit('grok', 'Token expired. Run `grok login` to re-authenticate')?.reason, 'auth');
  assert.equal(detectLimit('grok', 'Unauthorized (401)')?.reason, 'auth');
});

test('opencode usage, rate, resource exhausted, and auth screens', () => {
  const paused = detectLimit('opencode', 'usage limit reached. Model use is paused until the limit resets.');
  assert.equal(paused?.reason, 'usage_limit');
  assert.equal(detectLimit('opencode', 'Rate limit exceeded\nRetry after 2026-11-15T21:00:00Z', NOW)?.reason, 'rate_limit');
  assert.equal(detectLimit('opencode', 'Rate limit exceeded\nRetry after 2026-11-15T21:00:00Z', NOW)?.resetAt, '2026-11-15T21:00:00.000Z');
  assert.equal(detectLimit('opencode', 'RESOURCE_EXHAUSTED')?.reason, 'rate_limit');
  assert.equal(detectLimit('opencode', 'not logged in')?.reason, 'auth');
  assert.equal(detectLimit('opencode', 'Please run /login')?.reason, 'auth');
  assert.equal(detectLimit('opencode', 'Sign in required')?.reason, 'auth');
  assert.equal(detectLimit('opencode', 'token has expired and no refresh token is available')?.reason, 'auth');
});

test('antigravity and agy share one detector', () => {
  assert.equal(detectLimit('antigravity', 'Usage limit reached')?.reason, 'usage_limit');
  assert.equal(detectLimit('agy', 'Usage limit reached')?.reason, 'usage_limit');
  const retry = detectLimit('agy', 'rate limit exceeded on models; retry in 30s', NOW);
  assert.equal(retry?.reason, 'rate_limit');
  assert.equal(retry?.resetAt, new Date(NOW.getTime() + 30_000).toISOString());
  assert.equal(detectLimit('antigravity', 'quota exceeded, try again later')?.reason, 'rate_limit');
  assert.equal(detectLimit('antigravity', 'RESOURCE_EXHAUSTED')?.reason, 'rate_limit');
  assert.equal(detectLimit('antigravity', 'Sign in required')?.reason, 'auth');
  assert.equal(detectLimit('antigravity', 'not logged in')?.reason, 'auth');
  assert.equal(detectLimit('antigravity', 'cannot sign in')?.reason, 'auth');
});

test('cursor auth strings and limit phrases, not a storage quota', () => {
  assert.equal(detectLimit('cursor', 'Authentication required')?.reason, 'auth');
  assert.equal(detectLimit('cursor', 'Sign in required')?.reason, 'auth');
  assert.equal(detectLimit('cursor', 'usage limit reached')?.reason, 'usage_limit');
  assert.equal(detectLimit('cursor', 'rate limit exceeded')?.reason, 'rate_limit');
  assert.equal(detectLimit('cursor', 'storage quota is full'), undefined);
  assert.equal(detectLimit('cursor', 'quota_exceeded'), undefined);
});

test('resource exhausted is only a rate limit for opencode and antigravity', () => {
  assert.equal(detectLimit('claude', 'RESOURCE_EXHAUSTED'), undefined);
  assert.equal(detectLimit('muse', 'RESOURCE_EXHAUSTED'), undefined);
  assert.equal(detectLimit('codex', 'RESOURCE_EXHAUSTED'), undefined);
  assert.equal(detectLimit('grok', 'RESOURCE_EXHAUSTED'), undefined);
});

test('a long line is not a limit screen', () => {
  const padded = `${'x'.repeat(280)} usage limit reached`;
  assert.equal(detectLimit('muse', padded), undefined);
});

test('usage limit wins over a rate line, and the later usage line wins a tie', () => {
  const hit = detectLimit('claude', 'rate limit exceeded\nUsage limit reached\nresets 9pm', NOW);
  assert.equal(hit?.reason, 'usage_limit');
  assert.equal(hit?.resetAt, at(21));
});

test('ansi around a limit line still matches', () => {
  const hit = detectLimit('muse', '\x1b[31mUsage limit reached\x1b[0m\nresets at 21:00', NOW);
  assert.equal(hit?.reason, 'usage_limit');
  assert.equal(hit?.resetAt, at(21));
});

test('tmux capability escapes do not glue onto a limit line', () => {
  // A real tmux attach client emits two- and three-byte escapes (`ESC =`,
  // `ESC ( B`, `ESC >`) and device-attribute replies before the child's text.
  // Stripping only `ESC` plus one `@-_` char left `(B` attached, so the
  // `\b` anchor failed and the usage screen was missed.
  const screen = '\x1b=\x1b(B\x1b>\x1b[?1;2c\x1b>\x1b[?qUsage limit reached\nresets at 21:00\n';
  assert.equal(stripScreenAnsi(screen).split('\n')[0], 'Usage limit reached');
  const hit = detectLimit('muse', screen, NOW);
  assert.equal(hit?.reason, 'usage_limit');
  assert.equal(hit?.line, 'Usage limit reached');
  assert.equal(hit?.resetAt, at(21));
});

test('osc titles and dcs payloads are stripped without eating later text', () => {
  assert.equal(stripScreenAnsi('\x1b]0;title\x07Usage limit reached'), 'Usage limit reached');
  assert.equal(stripScreenAnsi('\x1bP1;2|payload\x1b\\Usage limit reached'), 'Usage limit reached');
  // A truncated DCS (no ST) must not swallow the phrase that follows.
  assert.equal(stripScreenAnsi('\x1bPpayload Usage limit reached'), 'payload Usage limit reached');
});

test('a clock that has already passed is tomorrow', () => {
  const evening = new Date(2026, 0, 2, 22, 0, 0);
  const reset = parseResetAt('resets at 9:00 PM', evening);
  assert.equal(reset, new Date(2026, 0, 3, 21, 0, 0, 0).toISOString());
});

test('an unknown harness is not classified from the screen', () => {
  assert.equal(detectLimit('shell', 'Usage limit reached'), undefined);
  assert.equal(detectLimit(undefined, 'Usage limit reached'), undefined);
});

test('claude names its limits in many ways', () => {
  for (const [line, resetAt] of [
    ["You've hit your session limit · resets 3:45pm", at(15, 45)],
    ['  ⎿  You’ve hit your limit · resets 9pm (America/Sao_Paulo)', at(21)],
    ["You've hit your weekly limit · resets Mon 12:00am", new Date(2026, 0, 5).toISOString()],
    ["You've hit your Opus limit · resets 3:45pm", at(15, 45)],
    ["You've hit your org's monthly spend limit · visit https://claude.ai/admin-settings/usage to raise it", undefined],
    ["You've hit your team's shared budget · ask your admin to raise it", undefined],
    ['spend limit reached · resets Feb 1', new Date(2026, 1, 1).toISOString()],
    ["You're out of extra usage · resets 9pm", at(21)],
    ["You're out of usage credits. Run /usage-credits to keep using Claude", undefined],
    ['Credit balance is too low', undefined],
    ['API Error: Usage limit reached', undefined],
  ] as const) {
    const hit = detectLimit('claude', line, NOW);
    assert.deepEqual([hit?.reason, hit?.resetAt], ['usage_limit', resetAt], line);
  }
  assert.equal(detectLimit('claude', "You've used 85% of your session limit · resets 3:45pm"), undefined);
  assert.equal(detectLimit('claude', "You've hit your fast limit · resets in 5m"), undefined, 'the session goes on without fast mode');
  assert.equal(detectLimit('claude', 'Usage limit reached · wrapping up'), undefined);
});

test('a screen drawn with cursor movement keeps its words and lines apart', () => {
  const hit = detectLimit('claude', "\x1b[3;1Hdone\x1b[5;3H⎿\x1b[2CYou've\x1b[1Chit\x1b[Cyour\x1b[1Climit\x1b[1C·\x1b[1Cresets\x1b[1C9pm\x1b[7;1H>", NOW);
  assert.deepEqual([hit?.reason, hit?.resetAt], ['usage_limit', at(21)]);
});

test('codex names the time to try again', () => {
  const hit = detectLimit('codex', "■ You've hit your usage limit. Upgrade to Pro (https://openai.com/pricing) or try\n  again at 3:05 PM.", NOW);
  assert.deepEqual([hit?.reason, hit?.resetAt], ['usage_limit', at(15, 5)]);
  assert.equal(parseResetAt('try again at Jan 5th, 2026 3:05 PM', NOW), new Date(2026, 0, 5, 15, 5).toISOString());
});

test('text about limits is not a limit', () => {
  for (const shell of ['claude', 'codex', 'grok', 'muse', 'opencode', 'antigravity', 'cursor']) for (const line of [
    '- Usage limit reached',
    '⏺ Usage limit reached is now detected for every harness.',
    'The child stopped because its usage limit was reached',
    'I fixed the case "usage limit reached" and added a test',
    "  test('usage limit reached', () => {",
    'When you see "You\'ve hit your usage limit", wait.',
    'It now reports a rate limit exceeded error',
    'grep -n "rate limited" src',
    '+  RESOURCE_EXHAUSTED: 8,',
    'feat: tell the parent about a usage limit',
  ]) assert.equal(detectLimit(shell, line, NOW), undefined, `${shell}: ${line}`);
});
