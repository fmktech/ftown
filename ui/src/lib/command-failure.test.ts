import { expect, it } from 'vitest';
import { SecurityError } from '@security/crypto';
import { commandFailure, INTERRUPTED, markNeverSent, NO_ANSWER_IN_TIME, NOT_SENT } from './command-failure';

it.each(['Carrier closed', 'Session closed', 'TLS failed: 0x1234', 'Bridge heartbeat timed out', 'The relay lost a stream frame', 'Failed to fetch', 'Load failed', 'words nobody knows yet'])(
  'never shows the text of a failure on the way: %s', text => {
    expect(commandFailure(new Error(text))).toEqual({ error: INTERRUPTED, data: { code: 'outcome_unknown' } });
    expect(commandFailure(new TypeError(text))).toEqual({ error: INTERRUPTED, data: { code: 'outcome_unknown' } });
    expect(commandFailure(text)).toEqual({ error: INTERRUPTED, data: { code: 'outcome_unknown' } });
  });

it.each([
  ['permission_denied', 'This device does not have permission for this action.', 'permission_denied'],
  ['endpoint_revoked', "This device's access to the computer was revoked.", 'endpoint_revoked'],
  ['bridge_offline', NO_ANSWER_IN_TIME, 'bridge_offline'],
  ['epoch_changed', 'ftown was started again on this computer.', 'epoch_changed'],
  ['unsent', NOT_SENT, 'unsent'],
  ['outcome_unknown', INTERRUPTED, 'outcome_unknown'],
  ['replayed', INTERRUPTED, 'outcome_unknown'],
  ['a_new_code', INTERRUPTED, 'outcome_unknown'],
])('has a plain sentence for %s', (code, error, shown) => {
  expect(commandFailure(new SecurityError(code as 'expired', 'Encrypted technical words'))).toEqual({ error, data: { code: shown } });
});

it('tells what was never sent, but a lost permission keeps its own sentence', () => {
  const failure = new Error('Carrier closed'), revoked = new SecurityError('endpoint_revoked', 'x');
  markNeverSent(failure); markNeverSent(revoked);
  expect(commandFailure(failure)).toEqual({ error: NOT_SENT, data: { code: 'unsent' } });
  expect(commandFailure(revoked).data.code).toBe('endpoint_revoked');
});
