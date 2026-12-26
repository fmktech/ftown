import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skillComputersText, skillGoesToLines,  compareSkills, installedReaders, newestVersion, skillSyncPlanText, type SkillComputer } from './skills-matrix.js';
import type { Skill, SkillChangeAnswer, SkillInventory } from './skills-protocol.js';

const skill = (name: string, hash: string | null, extra: Partial<Skill> = {}): Skill => ({ name, description: `About ${name}`, source: 'user', state: 'ok',
  hash: hash && hash.repeat(64), files: 1, bytes: 10, modifiedAt: 1, places: [{ path: `~/.claude/skills/${name}`, readers: [{ harness: 'claude' }, { harness: 'grok' }] }], ...extra });
const inventory = (skills: Skill[], incomplete = false): SkillInventory => ({ bridgeId: 'b', takenAt: 1, incomplete, issues: [], skills,
  harnesses: [{ id: 'claude', known: true, installed: true }, { id: 'grok', known: true, installed: false }] });
const ready = (id: string, skills: Skill[], incomplete = false): SkillComputer => ({ id, name: id, status: 'ready', inventory: inventory(skills, incomplete) });
const states = (computers: SkillComputer[]) => Object.fromEntries(compareSkills(computers).map(row => [row.name, row.cells.map(cell => cell.state + cell.versions.join('')).join(' ')]));

test('a row says where copies match, differ, are missing, broken or unknown', () => {
  const offline: SkillComputer = { id: 'c', name: 'c', status: 'offline' };
  assert.deepEqual(states([
    ready('a', [skill('same', '1'), skill('differs', '1'), skill('alone', '1'), skill('bad', null, { state: 'broken-link' }), skill('big', null, { state: 'too-large' })]),
    ready('b', [skill('same', '1'), skill('differs', '2'), skill('bad', '1')]), offline]),
  { same: 'same same unknown', differs: 'differsA differsB unknown', alone: 'single missing unknown', bad: 'broken single unknown', big: 'unchecked missing unknown' });
});

test('an incomplete list never claims that a skill is missing', () => {
  assert.deepEqual(states([ready('a', [skill('x', '1')]), ready('b', [], true)]), { x: 'single unknown' });
});

test('two different copies on one computer differ, and the most common content is version A', () => {
  const rows = compareSkills([ready('a', [skill('x', '9'), skill('x', '1')]), ready('b', [skill('x', '9')])]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].cells.map(cell => cell.versions), [['A', 'B'], ['A']]);
  assert.equal(rows[0].versions[0].hash, '9'.repeat(64));
});

test('skills of plugins, claude.ai and projects are not compared with the user skill of that name', () => {
  const rows = compareSkills([ready('a', [skill('pdf', '1'), skill('pdf', '2', { source: 'claude.ai' }), skill('pdf', '3', { source: 'plugin', plugin: 'docs@m' })]),
    ready('b', [skill('pdf', '1', { source: 'ftown' })])]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => !row.differs));
});

test('equal copies on one computer are not the same as another computer, and the version changed last is named', () => {
  assert.deepEqual(states([ready('a', [skill('x', '1'), skill('x', '1')]), ready('b', [])]), { x: 'single missing' });
  const newest = (a: number | null, b: number | null) => newestVersion(compareSkills([ready('a', [skill('x', '1', { modifiedAt: a })]), ready('b', [skill('x', '2', { modifiedAt: b })])])[0]);
  assert.deepEqual([newest(1, 5), newest(5, 1), newest(null, 1), newest(3, 3), newest(null, null)], ['B', 'A', 'B', undefined, undefined]);
});

test('only harnesses whose program is there count as having the skill', () => {
  const list = inventory([skill('x', '1')]);
  assert.deepEqual(installedReaders(list.skills, list), ['claude']);
});

test('the plan of a removal names who keeps a copy', () => {
  const lines = (keeps?: string[]) => skillSyncPlanText({ action: 'remove', name: 'pdf', sync: { computers: null, before: ['a', 'b'], everywhere: true, ...(keeps && { keeps }) } } as SkillChangeAnswer, id => id.toUpperCase());
  assert.equal(lines().length, 1);
  assert.deepEqual(lines(['c'])[1], 'C keeps its copy as its own: it is not on the list of this skill.');
  assert.deepEqual(lines(['c', 'd'])[1], 'C, D keep their copies as their own: they are not on the list of this skill.');
});

test('a plan for all computers does not promise a skill to later ones that get nothing', () => {
  const plan = (harnesses: 'all' | string[]) => ({ action: 'share', name: 'pdf', bridgeId: 'a', goesTo: { rest: { harnesses, accounts: {} }, on: [] }, sync: { computers: 'all', before: null, everywhere: false } }) as unknown as Parameters<typeof skillSyncPlanText>[0];
  assert.equal(skillSyncPlanText(plan([]), id => id)[0], 'Computers: all your computers.');
  assert.deepEqual(skillGoesToLines(plan([]), { nameOf: id => id }).at(-1), { name: 'Computers added later', text: 'nobody, until you choose there' });
  assert.equal(skillSyncPlanText(plan('all'), id => id)[0], 'Computers: all your computers, also ones you add later.');
  assert.equal(skillComputersText('all', id => id), 'all your computers, also ones you add later');
});
