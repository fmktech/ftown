import { securityErrorMessage } from '../security-presentation';

/** An error whose text is written for the person who reads it. */
export class ConnectionProblem extends Error { name = 'ConnectionProblem'; }

const WRITTEN_FOR_PEOPLE = new Set(['ConnectionProblem', 'DeviceStoreError', 'InactiveWorkspaceDevice', 'RosterQuarantinedError', 'SavedDataError']);

/** What a dialog shows when a connection could not be made or ended. Texts of the transport are for the console. */
export function connectionProblem(error: unknown, otherwise: string): string {
  if (error instanceof Error && WRITTEN_FOR_PEOPLE.has(error.name)) return error.message;
  if (error instanceof Error) {
    if (/^passkey_|^secure_context_required$/.test(error.message)) return securityErrorMessage(error);
    if (error.message === 'Unlock refused') return 'The computer did not accept this passkey. Try again.';
    if (/; (?:remove this device and pair|pair this browser) again$/.test(error.message)) return error.message;
  }
  console.debug('Connection problem', error);
  return otherwise;
}
