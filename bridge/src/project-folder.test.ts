import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FolderFault, lookAtFolder, lookAtFolderSync } from './project-folder.js';

test('a folder is missing only if it is certainly not there', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ftown-folder-')), at = (name: string) => join(root, name);
  t.after(() => { chmodSync(at('closed'), 0o755); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(at('there')); writeFileSync(at('file'), ''); symlinkSync(at('nowhere'), at('dead')); symlinkSync(at('there'), at('link'));
  mkdirSync(at('closed')); chmodSync(at('closed'), 0o600);
  const long = at('x'.repeat(300));
  for (const [folder, why, words] of [
    [at('there')], [at('link')],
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
