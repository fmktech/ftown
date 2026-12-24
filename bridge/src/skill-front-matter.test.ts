import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFrontMatter } from './skill-front-matter.js';

const read = (yaml: string) => readFrontMatter(`---\n${yaml}\n---\nBody: not read\n`);

test('reads plain, quoted, folded and literal values and ignores other keys', () => {
  assert.deepEqual(read('name: pdf\ndescription: Fill forms # comment'), { name: 'pdf', description: 'Fill forms' });
  assert.deepEqual(read('name: "a\\u0062c"\ndescription: \'It\'\'s: fine # here\''), { name: 'abc', description: "It's: fine # here" });
  assert.deepEqual(read('description: >-\n  One\n  two\n\n  three\nallowed-tools:\n  - Bash\nname: x'), { description: 'One two\nthree', name: 'x' });
  assert.deepEqual(read('description: |\n  One\n    two\nname: x'), { description: 'One\n  two', name: 'x' });
  assert.deepEqual(read('description: starts here\n  and continues\nmetadata:\n  name: nested\nname: top'), { description: 'starts here and continues', name: 'top' });
  assert.deepEqual(readFrontMatter('\uFEFF---\r\nname: win\r\ndescription: CRLF\r\n---\r\n'), { name: 'win', description: 'CRLF' });
  assert.deepEqual(read('tools:\n- Bash\n- Read\nname: x\ndescription: Use when: asked'), { name: 'x', description: 'Use when: asked' });
});

test('front matter is optional, and fields this reader does not know are skipped', () => {
  for (const source of ['', '# Title', '---\nnot a field\n---\n']) assert.deepEqual(readFrontMatter(source), {}, JSON.stringify(source));
  assert.deepEqual(read('x.y: 1\n"q": 2\ntools: [\n  Bash\n]\nname: x\ndescription: y'), { name: 'x', description: 'y' });
});

test('refuses unclosed and unreadable front matter', () => {
  for (const source of ['---\nname: x\ndescription: y\n', '---\nname: "x\n---\n', '---\nname: [a]\n---\n', '---\nname: a\nname: b\n---\n'])
    assert.equal(readFrontMatter(source), null, JSON.stringify(source));
  assert.deepEqual(readFrontMatter('---\n---\n'), {});
});
