import { expect, it } from 'vitest';
import { SecurityError } from '@security/crypto';
import { commandFailure, idInUse, outcomeOfAnswer, outcomeOfError, INTERRUPTED, markNeverSent, NO_ANSWER_IN_TIME, NOT_SENT } from './command-failure';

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

it.each([
  [{ success: true }, 'saved'], [{ success: false }, 'refused'], [{ success: false, data: { code: 'a_new_code' } }, 'refused'], [{ success: false, data: { code: 'bridge_starting' } }, 'refused'],
  [{ success: false, data: { code: 'outcome_unknown' } }, 'unknown'], [{ success: false, data: { code: 'bridge_offline' } }, 'unknown'], [{ success: false, data: { code: 'epoch_changed' } }, 'unknown'],
  [{ success: false, data: { code: 'unsent' } }, 'unsent'], [{ success: false, data: { code: 'no_data_connection' } }, 'unsent'],
])('an answer without a known code is a refusal: %j', (answer, outcome) => { expect(outcomeOfAnswer(answer)).toBe(outcome); });

it.each([[new Error('x'), 'unknown'], [Object.assign(new Error('x'), { code: 'a_new_code' }), 'unknown'], [undefined, 'unknown'], [Object.assign(new Error('x'), { code: 'unsent' }), 'unsent']])(
  'an error without a known code is not known: %s', (error, outcome) => { expect(outcomeOfError(error)).toBe(outcome); });

it.each([['Comment ID is already in use', true], ['Post ID already in use', true], ['Thread ID already in use', true], ['Channel name already in use', false], [undefined, false]])(
  'knows that something was saved under this ID: %s', (text, used) => { expect(idInUse(text)).toBe(used); });
