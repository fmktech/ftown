import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { append, readWorkspace } from './authority.js';
import { attachContinuity } from './continuity.js';
import { initializeWorkspace, localWorkspaceMember } from './device.js';

test('workspace status waits for the enrolled writer and reads its committed roster across processes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-roster-contention-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'writer');
  const initial = await initializeWorkspace(
    dir,
    join(root, 'kit'),
    'disposable workspace passphrase',
    'strict',
  );
  const joined = await localWorkspaceMember(join(root, 'peer'), initial.workspaceId);
  assert.equal(readWorkspace(dir)?.head, initial.head);
  const writer = new DatabaseSync(join(dir, 'workspace-v3', 'trust.sqlite'));
  t.after(() => writer.close());
  attachContinuity(writer, dir);
  writer.exec('BEGIN EXCLUSIVE');
  const next = append(writer, { type: 'add', member: joined }, initial.head);

  // Keep the lock for this entire read. An immediate BUSY or a cached pre-commit roster is incorrect.
  const started = performance.now();
  assert.throws(
    () => readWorkspace(dir),
    (error: NodeJS.ErrnoException & { errcode?: number }) => error.errcode === 5,
  );
  assert.ok(performance.now() - started >= 4900, 'The reader must honor the five-second SQLite busy handler');

  // Each independent CLI imports its modules first and signals the start of the status command.
  const entry = new URL('./cli.ts', import.meta.url).href;
  const clients = Array.from({ length: 3 }, () => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      import { runWorkspaceCli } from ${JSON.stringify(entry)};
      const start = new Promise(resolve => process.once('message', resolve));
      process.send('ready');
      await start;
      process.send('reading');
      await runWorkspaceCli(['--data-dir', process.argv[1], 'workspace', 'status']);
    `,
        dir,
      ],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill();
    });
    const ready = once(child, 'message');
    let stdout = '',
      stderr = '';
    child.stdout!.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr!.on('data', (chunk) => {
      stderr += chunk;
    });
    const status = once(child, 'close').then(([code]) => {
      assert.equal(code, 0, stderr);
      return JSON.parse(stdout) as { head: string; members: { id: string }[] };
    });
    // Observe early CLI failures while waiting for all readers' startup notifications.
    return {
      startRead: () => {
        const reading = once(child, 'message');
        child.send('read');
        return reading;
      },
      ready: Promise.race([
        ready,
        status.then(() => {
          throw new Error('CLI exited before starting its read');
        }),
      ]),
      status,
    };
  });
  await Promise.all(clients.map((c) => c.ready));
  await Promise.all(clients.map((c) => c.startRead()));
  writer.exec('COMMIT');
  for (const status of await Promise.all(clients.map((c) => c.status))) {
    assert.equal(status.head, next.head);
    assert.ok(status.members.some((member) => member.id === joined.id));
  }
  assert.equal(readWorkspace(dir)?.head, next.head);
});
