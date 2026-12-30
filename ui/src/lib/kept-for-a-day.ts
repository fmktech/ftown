/** How long this browser keeps what was typed and did not arrive, or was not sent yet. */
export const KEPT_MS = 24 * 60 * 60_000;
/** A device corrects its clock now and then: what was written just before then seems to come from the future. */
const CLOCK_BACK_MS = 5 * 60_000;
/** Not older than a day. A time far in the future counts as old, else it would stay for ever. */
export const stillKept = (at: number): boolean => at - Date.now() <= CLOCK_BACK_MS && Date.now() - at < KEPT_MS;
