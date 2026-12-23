import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

/** What the composition does is tested on real bridges (peer-forward-integration.test.ts); this checks that the bridge uses it. */
test('the bridge attaches forwarding with its own environment, and its timers use the periodic paths', () => {
  const tree = ts.createSourceFile('bridge-runtime.ts', readFileSync(new URL('./bridge-runtime.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls = new Map<string, string[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(tree);
      calls.set(name, [...calls.get(name) ?? [], node.arguments.map(argument => argument.getText(tree)).join(', ')]);
    }
    ts.forEachChild(node, child => visit(child));
  };
  visit(tree);
  assert.deepEqual(calls.get('attachPeerForwarding'), ['security, peerLinks, peerControl, localApiServer, process.env']);
  assert.deepEqual(calls.get('localApiServer.managerStillAnswers'), ['child']);
  assert.equal(calls.get('localApiServer.managerCanAnswer'), undefined);
  // In source order: the 30 s check, then the start-up one that `ready` waits for.
  assert.deepEqual(calls.get('coordination.escalateOrphanedParentItems'), ['', '{ remote: false }']);
  assert.deepEqual(calls.get('deliverProject'), ['id, true', 'payload.projectId']);
  assert.equal(calls.get('deliverTicketNotifications')?.[0].split(', ').at(-1), 'periodic');
  assert.equal(calls.get('deliverDiscussionMail')?.[0].split(', ').at(-1), 'periodic');
});
