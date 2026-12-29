import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const folder = join(import.meta.dirname, '../../.github/workflows');
const workflows = readdirSync(folder).filter(name => name.endsWith('.yml')).map(name => {
  const [, head] = /^([\s\S]*?)^jobs:/m.exec(readFileSync(join(folder, name), 'utf8'));
  return { name, head, forPulls: /^  pull_request:/m.test(head), group: /^concurrency:\n  group: (.*)\n  cancel-in-progress: (.*)$/m.exec(head) };
});
const [pulls, others] = [workflows.filter(({ forPulls }) => forPulls), workflows.filter(({ forPulls }) => !forPulls)];

test('a pull request has one run of each workflow, and other runs have a group of their own', () => {
  assert.ok(pulls.length >= 8, pulls.map(({ name }) => name).join());
  for (const { name, group } of pulls) {
    assert.ok(group, `${name} has no group`);
    assert.match(group[1], /^(\$\{\{ github\.workflow \}\}|[a-z0-9-]+)-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}$/, name);
    assert.equal(group[2], "${{ github.event_name == 'pull_request' }}", name);
  }
  const names = pulls.map(({ name, head, group }) => group[1].startsWith('$') ? /^name: (.*)$/m.exec(head)[1] : group[1].split('-$')[0]);
  assert.equal(new Set(names).size, names.length, `two workflows share a group: ${names}`);
});

test('nothing ends a run that publishes, deploys or migrates', () => {
  for (const name of ['publish-bridge.yml', 'migrate.yml', 'deploy-centrifugo.yml', 'release-ui.yml']) assert.ok(others.some(other => other.name === name), name);
  for (const { name, group } of others) assert.ok(!group || group[2] === 'false', `${name}: ${group?.[2]}`);
});
