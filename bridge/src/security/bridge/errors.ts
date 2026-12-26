import type { SecurityErrorCode, SecurityFailure } from '../protocol.js';

/** Messages are deliberately fixed: underlying storage/crypto exceptions never cross this boundary. */
export class BridgeSecurityError extends Error implements SecurityFailure {
  readonly retryable: boolean;
  constructor(readonly code: SecurityErrorCode) {
    super(`Bridge security: ${code}`);
    this.name = 'BridgeSecurityError';
    this.retryable = code === 'storage_unavailable' || code === 'audit_unavailable';
  }
}

/** A change that comes while an update waits for the open ones to end. It has not run, so the same can be sent again. */
export class BridgeUpdatingError extends Error {
  constructor() {
    super('ftown is being updated on the computer that was asked; try again in a minute');
    this.name = 'BridgeUpdatingError';
  }
}

/** Raised only by the command dispatcher before it accepts work during startup. */
export class BridgeStartingError extends Error {
  constructor() {
    super('Bridge is starting');
    this.name = 'BridgeStartingError';
  }
}
