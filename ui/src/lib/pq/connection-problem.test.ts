import { expect, it } from 'vitest';
import { connectionProblem, ConnectionProblem } from './connection-problem';

const OTHERWISE = 'Could not connect to this computer. Try again.';
it.each(['Carrier closed', 'Session closed', 'TLS failed: 0x1234', 'Session refused: view', 'The relay broker is unavailable (503)', 'Bridge heartbeat timed out', 'Failed to fetch', 'words nobody knows yet'])(
  'never shows the text of the transport: %s', text => {
    expect(connectionProblem(new Error(text), OTHERWISE)).toBe(OTHERWISE);
    expect(connectionProblem(new TypeError(text), OTHERWISE)).toBe(OTHERWISE);
    expect(connectionProblem(text, OTHERWISE)).toBe(OTHERWISE);
  });
it.each([
  [new ConnectionProblem('The invitation does not match this workspace.'), 'The invitation does not match this workspace.'],
  [new Error('Unlock refused'), 'The computer did not accept this passkey. Try again.'],
  [new Error('passkey_cancelled'), 'The passkey prompt was cancelled. Nothing was changed.'],
  [new Error('Stored device key is invalid; pair this browser again'), 'Stored device key is invalid; pair this browser again'],
  [new Error('Stored workspace roster is invalid; remove this device and pair again'), 'Stored workspace roster is invalid; remove this device and pair again'],
])('shows what was written for people: %s', (error, shown) => { expect(connectionProblem(error, OTHERWISE)).toBe(shown); });
