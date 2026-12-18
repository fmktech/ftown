import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findProject, projectDirectory, suggestProjects, unknownProjectMessage } from './session-project.js';

const directory = projectDirectory(
  [{ id: 'proj-app', name: 'App' }, { id: 'proj-web', name: 'Website' }],
  ['app', 'Infra', 'Unassigned', undefined, 'infra'],
);

test('directory merges boards and session names without case duplicates or Unassigned', () => {
  assert.deepEqual(directory, [{ id: 'proj-app', name: 'App' }, { id: 'proj-web', name: 'Website' }, { name: 'Infra' }]);
});

test('findProject matches by ID, then case-insensitive exact name', () => {
  assert.deepEqual(findProject(directory, 'proj-web'), { id: 'proj-web', name: 'Website' });
  assert.deepEqual(findProject(directory, ' APP '), { id: 'proj-app', name: 'App' });
  assert.deepEqual(findProject(directory, 'infra'), { name: 'Infra' });
  assert.equal(findProject(directory, 'App v2'), undefined);
  assert.equal(findProject(directory, ''), undefined);
});

test('suggestions rank close names and the error lists every project', () => {
  assert.deepEqual(suggestProjects(directory, 'Webiste'), ['Website']);
  assert.deepEqual(suggestProjects(directory, 'app-v2'), ['App']);
  assert.deepEqual(suggestProjects(directory, 'zzzzzz'), []);
  const message = unknownProjectMessage(directory, 'Ap');
  assert.match(message, /Did you mean: App\?/);
  assert.match(message, /Existing projects: App \(proj-app\), Infra, Website \(proj-web\)/);
});
