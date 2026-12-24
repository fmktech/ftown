import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SkillVersion } from './skill-sync-protocol.js';
import { compareCounters, decide, joinVersions, nextCounters } from './skill-versions.js';

const h = (letter: string) => letter.repeat(64);
const v = (version: Record<string, number>, more: Partial<SkillVersion> = {}): SkillVersion => ({ name: 'pdf', state: 'shared', version, hash: h('a'), content: h('a'),
  computers: 'all', harnesses: 'all', accounts: 'all', by: 'A', at: 1, ...more });

test('counters tell newer from apart, for any number of computers and any name', () => {
  assert.equal(compareCounters({ A: 1 }, { A: 1 }), 'equal');
  assert.equal(compareCounters({ A: 2, B: 1 }, { A: 1 }), 'newer');
  assert.equal(compareCounters({ A: 1 }, { A: 1, C: 1 }), 'older');
  assert.equal(compareCounters({ A: 2 }, { A: 1, B: 1 }), 'apart');
  assert.equal(compareCounters({ constructor: 1 }, {}), 'newer');
  assert.deepEqual(nextCounters('C', { A: 2 }, { A: 1, B: 4 }), { A: 2, B: 4, C: 1 });
});

test('what two computers do with each pair of versions', () => {
  const edited = v({ A: 1, B: 1 }, { hash: h('b') });
  const gone = v({ A: 2 }, { state: 'removed' });
  const cases: Array<[string, SkillVersion | undefined, SkillVersion | undefined, string, string]> = [
    ['a new computer gets what is for all', undefined, v({ A: 1 }), 'take', 'behind'],
    ['and not what is for others', undefined, v({ A: 1 }, { computers: ['A', 'C'] }), 'none', 'none'],
    ['an edit travels', v({ A: 1 }), edited, 'take', 'behind'],
    ['two edits are a question on both', v({ A: 2 }, { hash: h('c') }), edited, 'conflict', 'conflict'],
    ['two equal edits are not', v({ A: 2 }, { hash: h('b') }), edited, 'join', 'join'],
    ['a removal travels', v({ A: 1 }), gone, 'take', 'behind'],
    ['a removal is not undone by an old copy', gone, v({ A: 1 }), 'behind', 'take'],
    ['a removal against an edit is a question', gone, edited, 'conflict', 'conflict'],
    ['a removal means nothing to a computer without the skill', undefined, gone, 'none', 'none'],
    ['the end of syncing loses nothing, so it joins an edit', v({ A: 2 }, { state: 'stopped' }), edited, 'join', 'join'],
    ['who left neither gives nor gets', v({ A: 1 }, { state: 'left' }), edited, 'none', 'none'],
    ['equal counters with different content are never taken for the same', v({ A: 1 }), v({ A: 1 }, { hash: h('b') }), 'conflict', 'conflict'],
  ];
  for (const [what, mine, theirs, here, there] of cases) {
    assert.equal(decide(mine, theirs, 'B', 'A'), here, what);
    assert.equal(decide(theirs, mine, 'A', 'B'), there, `${what} (seen from the other side)`);
  }
  // Taken off the list, with an edit of its own: it keeps its copy and leaves; the others do not ask about it.
  const without = v({ A: 2 }, { computers: ['A', 'C'] });
  assert.equal(decide(edited, without, 'B', 'A'), 'take');
  assert.equal(decide(without, edited, 'A', 'B'), 'none');
});

test('two versions that join become the same one on both computers', () => {
  const a = v({ A: 2 }, { hash: h('b'), computers: ['A', 'B'], harnesses: ['claude'], at: 5 });
  const b = v({ A: 1, B: 1 }, { hash: h('b'), computers: ['B', 'C'], harnesses: ['codex'], by: 'B', at: 5 });
  assert.deepEqual(joinVersions(a, b), joinVersions(b, a));
  assert.deepEqual(joinVersions(a, b), { ...b, version: { A: 2, B: 1 }, computers: ['A', 'B', 'C'], harnesses: ['claude', 'codex'] });
});
