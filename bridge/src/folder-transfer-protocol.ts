export const TRANSFER_LOCAL = '/api/transfer';
export const TRANSFER_WIRE = '/api/transfer/wire';
export const TRANSFER_REQUEST_TTL_MS = 20_000;

// Binary frames share the authenticated, ordered bridge DataChannel with the
// HPKE control messages. The receiver grants one bounded batch at a time.
export const TRANSFER_ID_BYTES = 16;
export const TRANSFER_FRAME_BYTES = 60 * 1024;
export const TRANSFER_CREDIT_BYTES = 16 * 1024 * 1024;

// The sender decides how much of that it uses: about what the link carries in a second, so that
// other requests on the same link, and its own, do not wait long behind the copy.
export const TRANSFER_PART_MS = 1_000;
export const TRANSFER_FIRST_PART_BYTES = 64 * 1024;
export const TRANSFER_MIN_PART_BYTES = 32 * 1024;
export const TRANSFER_PART_GROWTH = 4;
