import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerFtownPiExtension as registerNative } from '../pi-extension/ftown.js';

// Unit business mocks sit behind the injected encrypted-CLI transport seam. Hooks retain their separate credential.
function registerFtownPiExtension(api: any, options: any = {}) {
  return registerNative(api, { ...options, proxy: async (path: string, init: RequestInit = {}) => {
    const port = options.env?.FTOWN_HOOK_PORT || '4321';
    const headers = new Headers(init.headers);
    return options.fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers });
  } });
}

describe('ftown Pi extension', () => {
  async function waitFor(predicate: () => boolean, message: string): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (predicate()) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.fail(message);
  }

  it('registers provider-compatible object schemas for every ftown tool', () => {
    const tools: any[] = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.push(tool); },
    };

    registerFtownPiExtension(pi, {
      env: {},
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      readBridgePointer: async () => null,
    });

    assert.deepEqual(tools.map((tool) => tool.name), [
      'ftown_ask_user',
      'ftown_mail',
      'ftown_discuss',
      'ftown_sessions',
      'ftown_session_create',
      'ftown_session_manage',
    ]);
    for (const tool of tools) {
      assert.equal(tool.parameters.type, 'object', `${tool.name} must have an object schema`);
      for (const keyword of ['oneOf', 'anyOf', 'allOf', 'enum', 'const', 'not']) {
        assert.equal(
          Object.hasOwn(tool.parameters, keyword),
          false,
          `${tool.name} must not use top-level ${keyword}`,
        );
      }
    }
  });

  it('offers a native blocking user-input tool', async () => {
    const tools = new Map<string, any>();
    const prompts: Array<{ question: string; options: string[] }> = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };

    registerFtownPiExtension(pi, {
      env: {},
      fetch: async () => ({ ok: true, json: async () => ({}) }),
      readBridgePointer: async () => null,
    });

    const result = await tools.get('ftown_ask_user').execute(
      'ask-1',
      { question: 'Which environment?', options: ['staging', 'production'] },
      undefined,
      undefined,
      {
        ui: {
          async select(question: string, options: string[]) {
            prompts.push({ question, options });
            return 'staging';
          },
        },
      },
    );

    assert.deepEqual(prompts, [{
      question: 'Which environment?',
      options: ['staging', 'production'],
    }]);
    assert.deepEqual(result.details, { answer: 'staging' });
  });

  it('rejects incomplete operation-specific arguments before making bridge requests', async () => {
    const tools = new Map<string, any>();
    let requestCount = 0;
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };

    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self' },
      fetch: async () => {
        requestCount += 1;
        return { ok: true, json: async () => ({}) };
      },
      readBridgePointer: async () => null,
    });

    const cases = [
      ['ftown_mail', { operation: 'send', target: 'worker' }, /body is required/],
      ['ftown_sessions', { operation: 'grep', target: 'worker' }, /pattern is required/],
      ['ftown_session_manage', { operation: 'rename', target: 'worker' }, /name is required/],
      ['ftown_session_manage', { operation: 'reparent', target: 'worker' }, /parent is required/],
    ] as const;

    for (const [toolName, params, expected] of cases) {
      const result = await tools.get(toolName).execute(`invalid-${toolName}`, params);
      assert.equal(result.isError, true, `${toolName} should reject incomplete arguments`);
      assert.match(result.details.error, expected);
    }
    assert.equal(requestCount, 0);
  });

  for (const [harness, completionEvent] of [['pi', 'agent_settled'], ['omp', 'agent_end']]) {
    it(`forwards ${harness} lifecycle metadata and turns pending mail into a follow-up`, () =>
      verifyLifecycle(harness, completionEvent));
  }

  async function verifyLifecycle(harness: string, completionEvent: string) {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    const followUps: string[] = [];
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const pi = {
      on(event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
      },
      sendUserMessage(message: string) {
        followUps.push(message);
      },
      registerTool() {},
      registerCommand() {},
    };
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith('/inbox?wait=0')) {
        return {
          ok: true,
          json: async () => ({
            messages: [
              { from: 'parent-id', fromName: 'Planner', type: 'task', body: 'Review the API' },
              { from: 'project-discussion', fromName: "Team's workspace discussion", threadId: 'thread-id',
                body: harness === 'omp' ? 'Hi pm\n\nReply in this discussion thread: ftown discuss reply thread-id --project project-id --bridge build-mac --text "your reply"' : 'Hi pm',
                ...(harness === 'omp' && { discussion: { projectId: 'project-id', homeBridgeId: 'build-mac' } }) },
            ],
          }),
        };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    };

    registerFtownPiExtension(pi, {
      harness,
      env: {
        FTOWN_SESSION_ID: 'ftown-session',
        FTOWN_HOOK_PORT: '4321',
        FTOWN_HOOK_TOKEN: 'secret',
      },
      fetch: fetchImpl,
      readBridgePointer: async () => null,
    });

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-session-uuid',
        getSessionFile: () => '/tmp/pi-session.jsonl',
        getCwd: () => '/tmp/project',
        getBranch: () => [{
          type: 'message',
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-5',
            usage: { input: 77, output: 9, cacheRead: 3, cacheWrite: 1 },
          },
        }],
      },
    };
    await handlers.get(completionEvent)?.({}, ctx);

    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, 'http://127.0.0.1:4321/hook');
    assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
      ftown_session_id: 'ftown-session',
      ftown_session_source: 'env',
      hook_event_name: 'Stop',
      session_id: 'pi-session-uuid',
      session_file: '/tmp/pi-session.jsonl',
      cwd: '/tmp/project',
      usage: {
        inputTokens: 77,
        outputTokens: 9,
        cacheReadTokens: 3,
        cacheWriteTokens: 1,
        totalTokens: 90,
        models: ['openai/gpt-5'],
        perModel: [{
          model: 'openai/gpt-5',
          inputTokens: 77,
          outputTokens: 9,
          cacheReadTokens: 3,
          cacheWriteTokens: 1,
        }],
        harness,
      },
    });
    assert.equal(requests[0].init?.headers instanceof Headers, true);
    assert.equal((requests[0].init?.headers as Headers).get('authorization'), 'Bearer secret');
    assert.equal(
      requests[1].url,
      'http://127.0.0.1:4321/api/sessions/ftown-session/inbox?wait=0',
    );
    assert.equal(followUps.length, 1);
    assert.match(followUps[0], /Review the API/);
    assert.match(followUps[0], /Hi pm/);
    assert.equal(followUps[0].split('ftown discuss reply').length - 1, 1);
    const projectArgs = harness === 'omp' ? 'project-id --bridge build-mac' : "'Team'\\''s workspace'";
    assert.ok(followUps[0].includes(`ftown discuss reply thread-id --project ${projectArgs} --text "your reply"`));
    assert.doesNotMatch(followUps[0], /ftown_(discuss|mail)/);
  }

  for (const harness of ['pi', 'omp']) {
    it(`long-polls for mail and wakes an idle ${harness} session`, async () => {
      const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
      const followUps: Array<{ message: string; options: unknown }> = [];
      const inboxRequests: Array<{ url: string; signal?: AbortSignal }> = [];
      let inboxRequestCount = 0;
      const pi = {
        on(event: string, handler: (event: any, ctx: any) => Promise<unknown>) {
          handlers.set(event, handler);
        },
        sendUserMessage(message: string, options: unknown) {
          followUps.push({ message, options });
          // OMP resolves this call only after the idle-triggered turn ends.
          if (harness === 'omp') return new Promise<void>(() => {});
        },
        registerTool() {},
        registerCommand() {},
      };
      const fetchImpl = async (url: string, init?: RequestInit): Promise<any> => {
        if (url.includes('/inbox?')) {
          inboxRequests.push({ url, signal: init?.signal ?? undefined });
          inboxRequestCount += 1;
          if (inboxRequestCount === 1) {
            return {
              ok: true,
              json: async () => ({
                messages: [{ from: 'planner-id', fromName: 'Planner', type: 'task', body: 'Wake up' }],
              }),
            };
          }
          return await new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { ok: true, json: async () => ({ ok: true }) };
      };
      registerFtownPiExtension(pi, {
        harness,
        env: { FTOWN_SESSION_ID: 'ftown-session', FTOWN_HOOK_PORT: '4321' },
        fetch: fetchImpl,
        readBridgePointer: async () => null,
      });
      const ctx = {
        isIdle: () => true,
        sessionManager: {
          getSessionId: () => 'pi-session-uuid',
          getSessionFile: () => '/tmp/pi-session.jsonl',
          getCwd: () => '/tmp/project',
        },
      };

      await handlers.get('session_start')?.({ reason: 'startup' }, ctx);
      await waitFor(() => followUps.length === 1, 'mail did not wake the idle Pi session');

      assert.equal(
        inboxRequests[0]?.url,
        'http://127.0.0.1:4321/api/sessions/ftown-session/inbox?wait=30',
      );
      assert.deepEqual(followUps, [{
        message: '[ftown mail]\n[task from Planner (planner-id)] Wake up',
        options: harness === 'omp' ? undefined : { deliverAs: 'followUp' },
      }]);

      await handlers.get('session_start')?.({ reason: 'resume' }, ctx);
      await handlers.get(harness === 'omp' ? 'agent_end' : 'agent_settled')?.({}, ctx);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        inboxRequests.length,
        2,
        'repeated starts and agent settlement must reuse the active listener',
      );

      await handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx);
      assert.equal(inboxRequests[1]?.signal?.aborted, true, 'shutdown must abort the active listener');
      await handlers.get('session_start')?.({ reason: 'resume-after-shutdown' }, ctx);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(inboxRequests.length, 2, 'shutdown must permanently close the listener');
      assert.equal(followUps.length, 1, 'mail must be injected exactly once');
    });
  }

  it('backs off repeated listener failures and stops retrying on shutdown', async () => {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const delays: number[] = [];
    const pi = {
      on(event: string, handler: (event: any, ctx: any) => Promise<unknown>) {
        handlers.set(event, handler);
      },
      sendUserMessage() {},
      registerTool() {},
      registerCommand() {},
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'ftown-session', FTOWN_HOOK_PORT: '4321' },
      fetch: async (url: string) => {
        if (url.endsWith('/hook')) return { ok: true, json: async () => ({ ok: true }) };
        throw new Error('bridge unavailable');
      },
      readBridgePointer: async () => null,
      mailWakeIdleDelayMs: 100,
      mailWakeMaxRetryDelayMs: 400,
      delay: async (ms: number, signal: AbortSignal) => {
        delays.push(ms);
        if (delays.length < 4) return;
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });
    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-session-uuid',
        getSessionFile: () => '/tmp/pi-session.jsonl',
        getCwd: () => '/tmp/project',
      },
    };

    await handlers.get('session_start')?.({ reason: 'startup' }, ctx);
    await waitFor(() => delays.length === 4, 'listener did not retry bridge failures');
    assert.deepEqual(delays, [100, 200, 400, 400]);

    await handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(delays.length, 4);
  });

  function progressHarness(harness: string) {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const hooks: Array<Record<string, any>> = [];
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let clock = 1_000_000;
    let running: Array<Record<string, unknown>> = [];
    registerFtownPiExtension({
      on(event: string, handler: any) { handlers.set(event, handler); },
      sendUserMessage() {}, registerTool() {}, registerCommand() {},
    }, {
      harness,
      env: { FTOWN_SESSION_ID: 'ftown-session', FTOWN_HOOK_PORT: '4321' },
      fetch: async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/hook') && init?.body) hooks.push(JSON.parse(String(init.body)));
        return { ok: true, json: async () => ({ messages: [] }) };
      },
      readBridgePointer: async () => null,
      now: () => clock,
      setTimer: (fn: () => void, ms: number) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
      clearTimer: (timer: any) => { timer.cleared = true; },
    });
    const ctx: any = {
      sessionManager: { getSessionId: () => 'omp-session', getSessionFile: () => '/tmp/s.jsonl', getCwd: () => '/tmp' },
      getAsyncJobSnapshot: () => ({ running, recent: [] }),
    };
    return {
      handlers, hooks, ctx, timers,
      progress: () => hooks.filter((hook) => hook.hook_event_name === 'FtownProgress'),
      tick: (ms: number) => { clock += ms; },
      setRunning: (jobs: Array<Record<string, unknown>>) => { running = jobs; },
      async fireTimer() {
        const timer = timers.find((entry) => !entry.cleared);
        assert.ok(timer, 'a job poll is scheduled');
        timer.cleared = true;
        timer.fn();
        for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      },
    };
  }

  it('forwards throttled omp task subagent progress as sanitized FtownProgress hooks', async () => {
    const h = progressHarness('omp');
    const update = (statuses: string[]) => h.handlers.get('tool_execution_update')!({
      toolCallId: 'task-1', toolName: 'task', args: { tasks: [] },
      partialResult: { content: [{ type: 'text', text: 'full subagent output' }], details: {
        results: [{ output: 'secret output', exitCode: 0 }],
        progress: statuses.map((status, i) => ({ id: `a${i}`, status, recentOutput: ['secret'], task: 'do it' })),
      } },
    }, h.ctx);

    await update(['running', 'running', 'pending']);
    await update(['running', 'running', 'pending']);
    h.tick(10_000);
    await update(['running', 'running', 'pending']);
    assert.equal(h.progress().length, 1, 'identical updates inside 30 s are throttled');
    await update(['completed', 'running', 'running']);
    assert.equal(h.progress().length, 2, 'a state change is sent at once');
    h.tick(30_000);
    await update(['completed', 'running', 'running']);
    assert.equal(h.progress().length, 3, 'heartbeat after 30 s');
    await update(['completed', 'failed', 'completed']);
    await h.handlers.get('tool_execution_update')!({ toolCallId: 'x', toolName: 'bash', partialResult: { details: { progress: [{ status: 'running' }] } } }, h.ctx);

    const sent = h.progress();
    assert.equal(sent.length, 4);
    assert.deepEqual(sent[0], {
      ftown_session_id: 'ftown-session', ftown_session_source: 'env', hook_event_name: 'FtownProgress',
      session_id: 'omp-session', session_file: '/tmp/s.jsonl', cwd: '/tmp',
      tool_call_id: 'task-1', tool_use_id: 'task-1', tool_name: 'task',
      progress: { kind: 'subagents', total: 3, running: 3, done: 0, failed: 0 },
      status_text: 'waiting on 3 subagents (0 done)',
    });
    assert.equal(sent[1].status_text, 'waiting on 2 subagents (1 done)');
    assert.equal(sent[3].status_text, 'subagents finished (2 done, 1 failed)');
    assert.doesNotMatch(JSON.stringify(sent), /secret|full subagent output|do it/);
  });

  it('heartbeats omp background jobs after the turn ends and returns to idle when they finish', async () => {
    const h = progressHarness('omp');
    await h.handlers.get('before_agent_start')!({ prompt: 'go' }, h.ctx);
    h.setRunning([{ id: 's-1', type: 'bash', status: 'running', label: 'sleep 9999', command: 'sleep 9999' }]);
    await h.handlers.get('tool_execution_end')!({ toolCallId: 'b1', toolName: 'bash', isError: false }, h.ctx);
    await h.handlers.get('agent_end')!({}, h.ctx);
    const names = h.hooks.map((hook) => hook.hook_event_name);
    assert.deepEqual(names.slice(-2), ['Stop', 'FtownProgress'], 'progress after Stop re-marks the session working');
    assert.deepEqual(h.progress().at(-1)!.progress, { kind: 'jobs', running: 1, jobs: 1, subagents: 0 });
    assert.equal(h.progress().at(-1)!.status_text, 'waiting on 1 background job');
    assert.doesNotMatch(JSON.stringify(h.hooks), /sleep 9999/);

    const before = h.progress().length;
    await h.fireTimer();
    assert.equal(h.progress().length, before, 'unchanged jobs inside 30 s are throttled');
    h.tick(30_000);
    await h.fireTimer();
    assert.equal(h.progress().length, before + 1, 'heartbeat every 30 s');
    h.setRunning([{ id: 's-1', type: 'bash', status: 'running' }, { id: 't-1', type: 'task', status: 'running' }]);
    await h.fireTimer();
    assert.equal(h.progress().at(-1)!.status_text, 'waiting on 1 background job and 1 background subagent');
    h.setRunning([]);
    await h.fireTimer();
    assert.deepEqual(h.progress().at(-1)!.progress, { kind: 'jobs', running: 0, jobs: 0, subagents: 0 });
    assert.equal(h.timers.filter((timer) => !timer.cleared).length, 0, 'polling stops when no job runs');
  });

  it('does not report idle mid-turn when background jobs finish, and pi without job snapshots sends nothing', async () => {
    const h = progressHarness('omp');
    await h.handlers.get('before_agent_start')!({ prompt: 'go' }, h.ctx);
    h.setRunning([{ id: 's-1', type: 'bash', status: 'running' }]);
    await h.handlers.get('tool_execution_end')!({ toolCallId: 'b1', toolName: 'bash', isError: false }, h.ctx);
    assert.equal(h.progress().length, 1);
    h.setRunning([]);
    await h.fireTimer();
    assert.equal(h.progress().length, 1, 'the active turn owns activity');

    const pi = progressHarness('pi');
    delete pi.ctx.getAsyncJobSnapshot;
    await pi.handlers.get('tool_execution_end')!({ toolCallId: 'b1', toolName: 'bash', isError: false }, pi.ctx);
    await pi.handlers.get('agent_settled')!({}, pi.ctx);
    assert.equal(pi.progress().length, 0);
    assert.equal(pi.timers.length, 0);
  });

  for (const [harness, expectedToolName] of [['pi', 'ask'], ['omp', 'ask_user']]) {
    it(`maps ${harness} session, prompt, and tool events onto ftown hook events`, () =>
      verifyHookEvents(harness, expectedToolName));
  }

  async function verifyHookEvents(harness: string, expectedToolName: string) {
    const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
    const hookPayloads: Array<Record<string, unknown>> = [];
    const pi = {
      on(event: string, handler: (event: any, ctx: any) => Promise<unknown>) {
        handlers.set(event, handler);
      },
      sendUserMessage() {},
      registerTool() {},
      registerCommand() {},
    };
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      if (init?.body) hookPayloads.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ messages: [] }) };
    };
    registerFtownPiExtension(pi, {
      harness,
      env: { FTOWN_SESSION_ID: 'ftown-session', FTOWN_HOOK_PORT: '4321' },
      fetch: fetchImpl,
      readBridgePointer: async () => null,
    });
    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-session-uuid',
        getSessionFile: () => '/tmp/pi-session.jsonl',
        getCwd: () => '/tmp/project',
      },
    };

    await handlers.get('session_start')?.({ reason: 'startup' }, ctx);
    await handlers.get('before_agent_start')?.({ prompt: 'Ship it' }, ctx);
    await handlers.get('tool_execution_start')?.(
      { toolCallId: 'call-1', toolName: 'ask', args: { html: '<form><input name=branch></form>' } },
      ctx,
    );
    await handlers.get('tool_execution_end')?.(
      { toolCallId: 'call-1', toolName: 'ask', isError: false },
      ctx,
    );
    await handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx);

    assert.deepEqual(
      hookPayloads.map((payload) => payload.hook_event_name),
      ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd'],
    );
    assert.deepEqual(hookPayloads[2], {
      ftown_session_id: 'ftown-session',
      ftown_session_source: 'env',
      hook_event_name: 'PreToolUse',
      session_id: 'pi-session-uuid',
      session_file: '/tmp/pi-session.jsonl',
      cwd: '/tmp/project',
      tool_call_id: 'call-1',
      tool_use_id: 'call-1',
      tool_name: expectedToolName,
      tool_input: { html: '<form><input name=branch></form>' },
    });
    assert.equal(hookPayloads[3].tool_name, expectedToolName);
    assert.equal(hookPayloads[3].tool_use_id, 'call-1');
    assert.equal(hookPayloads[3].is_error, false);
  }

  it('registers model-callable ftown tools and sends mail through the local API', async () => {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const pi = {
      on() {},
      sendUserMessage() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
      registerCommand(name: string, command: any) { commands.set(name, command); },
    };
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith('/api/sessions')) {
        return {
          ok: true,
          json: async () => ({ sessions: [
            { id: 'ftown-session', name: 'Pi worker', status: 'running' },
            { id: 'target-id', name: 'Planner', status: 'running' },
          ] }),
        };
      }
      return { ok: true, json: async () => ({ id: 'mail-1' }) };
    };

    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'ftown-session', FTOWN_HOOK_PORT: '4321' },
      fetch: fetchImpl,
      readBridgePointer: async () => null,
    });

    assert.equal(tools.has('ftown_mail'), true);
    assert.equal(commands.has('ftown-mail'), true);

    const result = await tools.get('ftown_mail').execute(
      'call-1',
      { operation: 'send', target: 'Planner', body: 'Please review', type: 'task' },
    );
    const retried = await tools.get('ftown_mail').execute(
      'call-1',
      { operation: 'send', target: 'Planner', body: 'Please review', type: 'task' },
    );

    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, 'http://127.0.0.1:4321/api/sessions/target-id/inbox');
    assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
      body: 'Please review',
      type: 'task',
      from: 'ftown-session',
      fromName: 'Pi worker',
    });
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /mail-1/);
    assert.deepEqual(retried, result);
  });

  it('shows the grouped reply command when reading a queued discussion notification alongside direct mail', async () => {
    const tools = new Map<string, any>();
    const project = '09a9d298-0e92-4339-a85f-e7a139e5bdef';
    const notice = '12f44ea7-9f8e-4c5e-8039-7a6c1f9daad8';
    const direct = { from: 'parent', body: 'Check the build' };
    const queued = { from: 'project-discussion', threadId: 'thread-id', idempotencyKey: `discussion:${project}:${notice}` };
    const remote = `Hi pm\n\nReply in this discussion thread: ftown discuss reply thread-id --project ${project} --bridge remote --text "your reply"`;
    registerNative({
      on() {}, registerCommand() {}, sendUserMessage() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    }, { env: { FTOWN_SESSION_ID: 'pm' }, readBridgePointer: async () => null,
      proxy: async () => Response.json({ messages: [direct, { ...queued, body: 'Hi pm' }, { ...queued, body: remote }] }) });
    const result = await tools.get('ftown_mail').execute('read-inbox', { operation: 'read', peek: true });
    const { messages } = JSON.parse(result.content[0].text);
    assert.deepEqual(messages[0], direct);
    assert.equal(messages[1].replyHint, `Reply in this discussion thread: ftown discuss reply thread-id --project ${project} --text "your reply"`);
    assert.deepEqual(messages[2], { ...queued, body: remote });
  });

  it('replies to discussions through the installed CLI, retaining the same post ID after a tool retry', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ftown-discuss-tool-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const harnessCli = join(dir, 'ftown-cli.cjs');
    await writeFile(harnessCli, `console.log(JSON.stringify({ argv: process.argv.slice(2), session: process.env.FTOWN_SESSION_ID }));`);
    function register() {
      const tools = new Map<string, any>();
      registerNative({
        on() {}, registerCommand() {}, sendUserMessage() {},
        registerTool(tool: any) { tools.set(tool.name, tool); },
      }, { env: { FTOWN_SESSION_ID: 'pm' }, readBridgePointer: async () => ({ harnessCli }),
        proxy: async () => Response.json({ sessions: [] }) });
      return tools;
    }
    const tools = register();
    const text = '--bridge=other\n"literal" $(echo test)';
    const input = { operation: 'reply', project: 'Support desk', bridge: 'home', threadId: 'thread-id', text };
    const result = await tools.get('ftown_discuss').execute('call-17', input);
    assert.equal(result.isError, undefined, result.details?.error);
    assert.equal(result.details.session, 'pm');
    const argv: string[] = result.details.argv;
    assert.deepEqual(argv.slice(0, 2), ['discuss', 'reply']);
    assert.ok(argv.includes('--text=' + text));
    assert.ok(argv.includes('--project=Support desk'));
    assert.ok(argv.includes('--bridge=home'));
    assert.equal(argv.at(-1), 'thread-id');
    assert.match(argv.find(arg => arg.startsWith('--id=')) ?? '', /^--id=[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    const retry = await register().get('ftown_discuss').execute('call-17', input);
    assert.deepEqual(retry.details, result.details);
    const mistaken = await tools.get('ftown_mail').execute('mail-1', { operation: 'send', target: 'project-discussion', body: text });
    assert.equal(mistaken.isError, true);
    assert.match(mistaken.details.error, /ftown discuss reply/);
  });

  it('lists ftown sessions through a model tool and slash command', async () => {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const notifications: string[] = [];
    const sessions = [
      { id: 's1', name: 'Planner', status: 'running', shellType: 'claude' },
      { id: 's2', name: 'Worker', status: 'completed', shellType: 'pi' },
    ];
    const pi = {
      on() {}, sendUserMessage() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
      registerCommand(name: string, command: any) { commands.set(name, command); },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 's2', FTOWN_HOOK_PORT: '4321' },
      fetch: async () => ({ ok: true, json: async () => ({ sessions }) }),
      readBridgePointer: async () => null,
    });

    const result = await tools.get('ftown_sessions').execute('call-list', { operation: 'list' });
    assert.deepEqual(result.details, { sessions });

    await commands.get('ftown-sessions').handler('', {
      ui: { notify(message: string) { notifications.push(message); } },
    });
    assert.match(notifications[0], /Planner/);
    assert.match(notifications[0], /Worker/);
  });

  it('filters the native session list with a case-insensitive pattern', async () => {
    const tools = new Map<string, any>();
    const sessions = [
      { id: 's1', name: 'Release Planner', status: 'running', shellType: 'claude' },
      { id: 's2', name: 'API worker', status: 'completed', shellType: 'pi' },
      { id: 's3', name: 'UI worker', status: 'running', shellType: 'codex' },
    ];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 's2', FTOWN_HOOK_PORT: '4321' },
      fetch: async () => ({ ok: true, json: async () => ({ sessions }) }),
      readBridgePointer: async () => null,
    });

    const result = await tools.get('ftown_sessions').execute(
      'call-filtered-list', { operation: 'list', pattern: 'planner|CODEX' },
    );

    assert.deepEqual(result.details, { sessions: [sessions[0], sessions[2]] });
  });

  it('lists children of the current Pi session natively', async () => {
    const tools = new Map<string, any>();
    const sessions = [
      { id: 'self', name: 'Orchestrator', status: 'running', shellType: 'pi' },
      { id: 'child-1', name: 'Reviewer', parentSessionId: 'self', status: 'running' },
      { id: 'child-2', name: 'Tester', parentSessionId: 'self', status: 'completed' },
      { id: 'other', name: 'Unrelated', parentSessionId: 'another-session', status: 'running' },
    ];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321' },
      fetch: async () => ({ ok: true, json: async () => ({ sessions }) }),
      readBridgePointer: async () => null,
    });

    const result = await tools.get('ftown_sessions').execute(
      'call-children', { operation: 'children' },
    );

    assert.deepEqual(result.details, { sessions: [sessions[1], sessions[2]] });
  });

  it('filters children of an explicitly targeted parent session', async () => {
    const tools = new Map<string, any>();
    const sessions = [
      { id: 'manager', name: 'Release manager', status: 'running' },
      { id: 'review', name: 'Security Reviewer', parentSessionId: 'manager', status: 'running' },
      { id: 'test', name: 'Test worker', parentSessionId: 'manager', status: 'running' },
      { id: 'self', name: 'Pi', status: 'running', shellType: 'pi' },
    ];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321' },
      fetch: async () => ({ ok: true, json: async () => ({ sessions }) }),
      readBridgePointer: async () => null,
    });

    const result = await tools.get('ftown_sessions').execute(
      'call-filtered-children',
      { operation: 'children', target: 'Release manager', pattern: 'security|codex' },
    );

    assert.deepEqual(result.details, { sessions: [sessions[1]] });
  });

  it('business requests use the encrypted proxy without forwarding hook credentials', async () => {
    const tools = new Map<string, any>();
    const authorizations: Array<string | null> = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: {
        FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321', FTOWN_HOOK_TOKEN: 'stale-token',
      },
      fetch: async (_url: string, init?: RequestInit) => {
        const authorization = (init?.headers as Headers).get('authorization');
        authorizations.push(authorization);
        if (authorization === 'Bearer stale-token') {
          return { ok: false, status: 401, json: async () => ({ error: 'Unauthorized' }) };
        }
        return { ok: true, json: async () => ({ sessions: [{ id: 's1', name: 'Worker' }] }) };
      },
      readBridgePointer: async () => ({ port: 4321, token: 'fresh-token' }),
    });

    const result = await tools.get('ftown_sessions').execute('list-call', { operation: 'list' });

    assert.equal(result.isError, undefined);
    assert.equal(result.details.sessions[0].id, 's1');
    assert.deepEqual(authorizations, [null]);
  });

  it('inspects a session usage and terminal log without terminal injection', async () => {
    const tools = new Map<string, any>();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      if (url.endsWith('/api/sessions')) {
        return { ok: true, json: async () => ({ sessions: [{ id: 's1', name: 'Worker' }] }) };
      }
      if (url.endsWith('/usage')) {
        return { ok: true, json: async () => ({ usage: { totalTokens: 123 } }) };
      }
      return { ok: true, json: async () => ({ matches: [{ lineNumber: 7, text: 'tests passed' }] }) };
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321' },
      fetch: fetchImpl,
      readBridgePointer: async () => null,
    });

    const usage = await tools.get('ftown_sessions').execute(
      'usage-call', { operation: 'usage', target: 'Worker' },
    );
    const grep = await tools.get('ftown_sessions').execute(
      'grep-call', { operation: 'grep', target: 's1', pattern: 'passed', limit: 10, context: 2 },
    );

    assert.equal(usage.details.usage.totalTokens, 123);
    assert.equal(requests[1].url, 'http://127.0.0.1:4321/api/sessions/s1/usage');
    assert.equal(requests[3].url, 'http://127.0.0.1:4321/api/sessions/s1/grep');
    assert.deepEqual(JSON.parse(String(requests[3].init?.body)), {
      pattern: 'passed', offset: 0, limit: 10, context: 2,
    });
    assert.match(grep.content[0].text, /tests passed/);
  });

  it('reports running state and lists archived sessions', async () => {
    const tools = new Map<string, any>();
    const requests: string[] = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321' },
      fetch: async (url: string) => {
        requests.push(url);
        if (url.endsWith('/api/archive')) {
          return { ok: true, json: async () => ({ archived: [{ id: 'old-1', name: 'Old worker' }] }) };
        }
        if (url.endsWith('/api/sessions')) {
          return { ok: true, json: async () => ({ sessions: [{ id: 's1', name: 'Worker' }] }) };
        }
        return { ok: true, json: async () => ({ sessionId: 's1', running: true }) };
      },
      readBridgePointer: async () => null,
    });

    const archived = await tools.get('ftown_sessions').execute(
      'archive-call', { operation: 'archive' },
    );
    const running = await tools.get('ftown_sessions').execute(
      'running-call', { operation: 'running', target: 'Worker' },
    );

    assert.equal(archived.details.archived[0].id, 'old-1');
    assert.equal(running.details.running, true);
    assert.equal(requests[0], 'http://127.0.0.1:4321/api/archive');
    assert.equal(requests[2], 'http://127.0.0.1:4321/api/sessions/s1/running');
  });

  it('omits the harness to inherit Pi and preserves an explicit harness override', async () => {
    const tools = new Map<string, any>();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: {
        FTOWN_SESSION_ID: 'parent-id', FTOWN_HOOK_PORT: '4321', FTOWN_HOOK_TOKEN: 'secret',
      },
      fetch: async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        return { ok: true, json: async () => ({ session: { id: 'child-id', name: 'Reviewer' } }) };
      },
      readBridgePointer: async () => null,
    });

    const createTool = tools.get('ftown_session_create');
    assert.deepEqual(createTool.parameters.required, ['prompt']);

    const result = await createTool.execute('create-call', {
      prompt: 'Review the API', workdir: '/tmp/project',
      model: 'openai/gpt-5', name: 'Reviewer', parent: true,
    });

    assert.equal(requests[0].url, 'http://127.0.0.1:4321/api/sessions');
    assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
      prompt: 'Review the API', workingDir: '/tmp/project',
      model: 'openai/gpt-5', name: 'Reviewer', parentSessionId: true,
    });
    const requestHeaders = requests[0].init?.headers as Headers;
    assert.equal(requestHeaders.get('authorization'), null);
    assert.equal(requestHeaders.get('x-ftown-session-id'), 'parent-id');
    assert.equal(result.details.session.id, 'child-id');

    await createTool.execute('override-call', {
      shell: 'omp', effort: 'high', prompt: 'Use OMP explicitly',
    });
    assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
      shellType: 'omp', effort: 'high', prompt: 'Use OMP explicitly',
    });
    const overrideHeaders = requests[1].init?.headers as Headers;
    assert.equal(overrideHeaders.get('x-ftown-session-id'), 'parent-id');
  });

  it('renames and stops sessions through the structured management tool', async () => {
    const tools = new Map<string, any>();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const executions: Array<{ command: string; args: string[] }> = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
      async exec(command: string, args: string[]) {
        executions.push({ command, args });
        return { stdout: '{"stopped":true}', stderr: '', code: 0, killed: false };
      },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321' },
      fetch: async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        if (url.endsWith('/api/sessions')) {
          return { ok: true, json: async () => ({ sessions: [{ id: 's1', name: 'Worker' }] }) };
        }
        return { ok: true, json: async () => ({ session: { id: 's1', name: 'Reviewer' } }) };
      },
      readBridgePointer: async () => null,
    });

    const renamed = await tools.get('ftown_session_manage').execute(
      'rename-call', { operation: 'rename', target: 'Worker', name: 'Reviewer' },
    );
    const stopped = await tools.get('ftown_session_manage').execute(
      'stop-call', { operation: 'stop', target: 's1' },
    );

    assert.deepEqual(JSON.parse(String(requests[1].init?.body)), { name: 'Reviewer' });
    assert.equal(renamed.details.session.name, 'Reviewer');
    assert.equal(executions[0].command.endsWith('/.ftown/ftown-sessions'), true);
    assert.deepEqual(executions[0].args, ['stop', 's1']);
    assert.equal(stopped.details.stopped, true);
  });

  it('revives an archived session through the management tool', async () => {
    const tools = new Map<string, any>();
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const pi = {
      on() {}, sendUserMessage() {}, registerCommand() {},
      registerTool(tool: any) { tools.set(tool.name, tool); },
    };
    registerFtownPiExtension(pi, {
      env: { FTOWN_SESSION_ID: 'self', FTOWN_HOOK_PORT: '4321' },
      fetch: async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        if (url.endsWith('/api/archive')) {
          return { ok: true, json: async () => ({ archived: [{ id: 'old-1', name: 'Old worker' }] }) };
        }
        return { ok: true, json: async () => ({ session: { id: 'new-1' }, resumed: true }) };
      },
      readBridgePointer: async () => null,
    });

    const revived = await tools.get('ftown_session_manage').execute(
      'revive-call', { operation: 'revive', target: 'Old worker' },
    );

    assert.equal(requests[1].url, 'http://127.0.0.1:4321/api/sessions/old-1/revive');
    assert.equal(requests[1].init?.method, 'POST');
    assert.equal(revived.details.resumed, true);
  });

});
