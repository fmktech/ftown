import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { FolderFault, lookAtFolder, lookAtFolderSync, lookFromOutside } from './project-folder.js';

/** Only ends a test that waits for ever. */
const FOR_EVER = 60_000;

/** Programs named `ls` that lie: nothing may hang on the words, or the word, of a program of the system. */
const LS = { 'the ls of this system': null, 'an ls with other words for every fault': "echo \"ls: $4: Nada de eso, os error 2\" >&2; exit 2", 'an ls that finds everything': 'exit 0', 'an ls that finds nothing': "echo \"ls: cannot access '$4': No such file or directory\" >&2; exit 2" };
for (const [name, script] of Object.entries(LS)) test(`a folder is missing only if it is certainly not there (${name})`, { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), at = (name: string) => join(root, name);
  const path = process.env.PATH; if (script) { mkdirSync(at('bin')); writeFileSync(at('bin/ls'), `#!/bin/sh\n${script}\n`, { mode: 0o755 }); process.env.PATH = `${at('bin')}:${path}`; }
  t.after(() => { process.env.PATH = path; chmodSync(at('closed'), 0o755); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(at('there')); mkdirSync(at('gone: Permission denied, too')); mkdirSync(at('-l\nx')); writeFileSync(at('file'), ''); symlinkSync(at('nowhere'), at('dead')); symlinkSync(at('there'), at('link')); symlinkSync(at('loop'), at('loop'));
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
    [at('loop'), undefined, `the project folder cannot be opened (ELOOP): ${at('loop')}`],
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

/** A program in place of node. */
function inPlaceOfNode(t: { after(fn: () => void): void }, script: (root: string) => string) {
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), program = join(root, 'node');
  writeFileSync(program, `#!/bin/sh\n${script(root)}\n`, { mode: 0o755 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, look: (folder: string) => lookFromOutside(folder, program) };
}

test('folders that hang take no thread of ftown', { skip: process.platform === 'win32', timeout: FOR_EVER }, async t => {
  // In place of a dead drive, a look that waits for a pipe into which nobody writes.
  const { root } = inPlaceOfNode(t, root => `echo $$ >> '${root}/pids'\nread x < '${root}/pipe'`), pids = () => { try { return readFileSync(join(root, 'pids'), 'utf8').trim().split('\n'); } catch { return []; } };
  execFileSync('mkfifo', [join(root, 'pipe')]);
  // The look that every start of an agent takes, not one given to it.
  const node = process.execPath; process.execPath = join(root, 'node'); t.after(() => { process.execPath = node; });
  t.after(() => { for (const pid of pids()) try { process.kill(Number(pid), 'SIGKILL'); } catch { /* has ended */ } });
  const over: (() => void)[] = [], hang = [1, 2, 3, 4, 5, 6].map(n => lookAtFolder(join(root, `dead-${n}`), undefined, end => { over.push(end); return () => {}; }).catch((fault: Error) => fault.message));
  let back = false; void Promise.race(hang).then(() => { back = true; });
  while (pids().length < 6 && !back) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await readFile(join(root, 'node'), 'utf8').then(text => text.includes('read x')), true, 'ftown reads its files');
  for (const end of over) end();
  assert.deepEqual(await Promise.all(hang), [1, 2, 3, 4, 5, 6].map(n => `the project folder does not answer: ${join(root, `dead-${n}`)}`));
});

test('ftown looks itself when node is not in its place any more, or says nothing that can be read', { skip: process.platform === 'win32' }, async t => {
  const { root, look } = inPlaceOfNode(t, () => 'echo nonsense'), silent = inPlaceOfNode(t, () => 'exit 1').look, away = (folder: string) => lookFromOutside(folder, join(root, 'no-node'));
  for (const way of [look, silent, away]) {
    await lookAtFolder(root, way);
    await assert.rejects(lookAtFolder(join(root, 'gone'), way), { why: 'folder_missing' });
    await assert.rejects(lookAtFolder(join(root, 'node'), way), { why: 'folder_missing' });
  }
});

test('what the person has set for their own node, and a folder of ftown that is gone, change nothing', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), before = process.env.NODE_OPTIONS, here = process.cwd(); mkdirSync(join(root, 'own'));
  t.after(() => { process.chdir(here); if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before; rmSync(root, { recursive: true, force: true }); });
  const said: string[] = [], outside = async (folder: string) => { await lookFromOutside(folder).then(() => said.push('ok'), (error: { code?: string; syscall?: string }) => said.push(`${error.code} ${error.syscall ?? 'from outside'}`)); };
  process.env.NODE_OPTIONS = '--require /nowhere/at/all.js'; process.chdir(join(root, 'own')); rmSync(join(root, 'own'), { recursive: true });
  await outside(root); await outside(join(root, 'gone')); assert.deepEqual(said, ['ok', 'ENOENT from outside']);
});
