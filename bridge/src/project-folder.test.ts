import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { FolderFault, lookAtFolder, lookAtFolderSync } from './project-folder.js';

/** Only ends a test that waits for ever. */
const FOR_EVER = 60_000;

test('a folder is missing only if it is certainly not there', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), at = (name: string) => join(root, name);
  t.after(() => { chmodSync(at('closed'), 0o755); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(at('there')); mkdirSync(at('gone: Permission denied, too')); mkdirSync(at('-l\nx')); writeFileSync(at('file'), ''); symlinkSync(at('nowhere'), at('dead')); symlinkSync(at('there'), at('link'));
  mkdirSync(at('closed')); chmodSync(at('closed'), 0o600);
  const long = at('x'.repeat(300));
  for (const [folder, why, words] of [
    [at('there')], [at('link')], [at('gone: Permission denied, too')], [at('-l\nx')],
    [at('no: Permission denied'), 'folder_missing', `the project folder is missing: ${at('no: Permission denied')}`],
    [at('gone'), 'folder_missing', `the project folder is missing: ${at('gone')}`],
    [at('dead'), 'folder_missing', `the project folder is missing: ${at('dead')}`],
    [at('file'), 'folder_missing', `the project folder is missing: ${at('file')}`],
    [at('file/in'), 'folder_missing', `the project folder is missing: ${at('file/in')}`],
    // root may enter every folder.
    ...(process.getuid?.() ? [[at('closed'), 'no_permission', `no permission to open the project folder: ${at('closed')}`]] : []),
    [long, undefined, `the project folder cannot be opened (ENAMETOOLONG): ${long}`],
  ] as [string, string?, string?][]) {
    const later = await lookAtFolder(folder).then(() => undefined, (fault: FolderFault) => fault);
    let now: FolderFault | undefined; try { lookAtFolderSync(folder); } catch (fault) { now = fault as FolderFault; }
    for (const fault of [later, now]) assert.deepEqual([fault instanceof FolderFault, fault?.why, fault?.message], [!!words, why, words], folder);
  }
});

test('a folder that does not answer is told after a time, and holds up no other', { timeout: FOR_EVER }, async () => {
  const limits: (() => void)[] = [], looked: string[] = [];
  const look = (folder: string) => { looked.push(folder); return folder.startsWith('/dead') ? new Promise<void>(() => {}) : Promise.resolve(); };
  const at = (folder: string) => lookAtFolder(folder, look, over => { limits.push(over); return () => {}; }).then(() => 'there', (fault: FolderFault) => [fault instanceof FolderFault, fault.why, fault.message]);
  const dead = ['/dead/1', '/dead/2', '/dead/3', '/dead/4', '/dead/5', '/dead/5'].map(at);
  assert.equal(await at('/good'), 'there');
  for (const over of limits) over();
  assert.deepEqual(await Promise.all(dead), [1, 2, 3, 4, 5, 5].map(n => [true, undefined, `the project folder does not answer: /dead/${n}`]));
  assert.deepEqual(looked, ['/dead/1', '/dead/2', '/dead/3', '/dead/4', '/dead/5', '/good'], 'one look for one folder');
});

test('folders that hang take no thread of ftown', { skip: process.platform === 'win32', timeout: FOR_EVER }, async t => {
  // In place of a dead drive, an `ls` that waits for a pipe into which nobody writes.
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), pipe = join(root, 'pipe'), path = process.env.PATH, pids = () => { try { return readFileSync(join(root, 'pids'), 'utf8').trim().split('\n'); } catch { return []; } };
  execFileSync('mkfifo', [pipe]);
  writeFileSync(join(root, 'ls'), `#!/bin/sh\necho $LC_ALL >> '${root}/words'\necho $$ >> '${root}/pids'\nread x < '${pipe}'\n`, { mode: 0o755 });
  process.env.PATH = `${root}:${path}`;
  t.after(() => { process.env.PATH = path; for (const pid of pids()) try { process.kill(Number(pid), 'SIGKILL'); } catch { /* has ended */ } rmSync(root, { recursive: true, force: true }); });
  const over: (() => void)[] = [], hang = [1, 2, 3, 4, 5, 6].map(n => lookAtFolder(join(root, `dead-${n}`), undefined, end => { over.push(end); return () => {}; }).catch((fault: Error) => fault.message));
  let back = false; void Promise.race(hang).then(() => { back = true; });
  while (pids().length < 6 && !back) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await readFile(join(root, 'ls'), 'utf8').then(text => text.includes('read x')), true, 'ftown reads its files');
  assert.deepEqual(new Set(readFileSync(join(root, 'words'), 'utf8').trim().split('\n')), new Set(['C']), 'its words are read, whatever language the person has');
  for (const end of over) end();
  assert.deepEqual(await Promise.all(hang), [1, 2, 3, 4, 5, 6].map(n => `the project folder does not answer: ${join(root, `dead-${n}`)}`));
});

test('without ls ftown looks itself', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(root, { recursive: true, force: true }); });
  process.env.PATH = root;
  await lookAtFolder(root);
  await assert.rejects(lookAtFolder(join(root, 'gone')), { why: 'folder_missing' });
});
