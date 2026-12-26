/** A computer that is about to restart for its update refuses changes for a moment. It answers as a starting one does, plus this reason. */
export function isUpdating(data: unknown): boolean {
  return !!data && typeof data === "object" && "reason" in data && data.reason === "updating";
}
export const UPDATING_MESSAGE = "The computer is updating ftown. Try again in a minute.";
