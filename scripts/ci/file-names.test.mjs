import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

/** macOS and Windows do not tell upper from lower case: there `import "./Glance"` can find `glance.ts` beside `Glance.tsx`. */
function mixedUp(files) {
  const found = [], seen = new Map();
  // Twice: the whole name, and what an import names, which leaves out the ending and "/index".
  for (const nameOf of [file => file, file => /\.[cm]?[jt]sx?$/.test(file) ? `import ${file.replace(/(\/index)?\.[cm]?[jt]sx?$/, '')}` : undefined]) for (const file of files) {
    const name = nameOf(file); if (!name) continue;
    const key = name.toLowerCase(), other = seen.get(key);
    if (other && other.name !== name) found.push(`${other.file} and ${file}`);
    seen.set(key, { name, file });
  }
  return found;
}

test('no two files have names that macOS and Windows mix up', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: join(import.meta.dirname, '../..'), encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
  assert.ok(files.length > 500);
  assert.deepEqual(mixedUp(files), []);
});

test('names that are mixed up are found, others are not', () => {
  for (const pair of [['a/Glance.tsx', 'a/glance.ts'], ['a/Readme.md', 'a/README.md'], ['a/Map/x.ts', 'a/map/x.ts'], ['a/Map/index.ts', 'a/map.tsx']]) assert.equal(mixedUp(pair).length > 0, true, pair.join());
  for (const pair of [['a/Glance.tsx', 'a/glance.css'], ['a/glance.ts', 'b/Glance.tsx'], ['a/x.ts', 'a/x.js'], ['a/Glance.tsx', 'a/glance.test.tsx']]) assert.deepEqual(mixedUp(pair), []);
});
