/*
 * What this browser keeps for an account. The rule: a stored key that belongs to an account has the account's id in its name. Then it goes
 * with the account without standing in any list. A key without an id serves every account of this browser: it is in SHARED, or it is a pure
 * look, the page itself or a way in, and stays. account-storage.test.ts knows every place that writes.
 */
const SHARED = new RegExp("^(?:" + [
  "ftown:(?:envVars|lastSessionDefaults|autoCompactWindow|fireworksModels|zaiModels|sessionOrder|seenParents|collapsedSessions|collapsedProjects|hiddenProjects)$",
  "ftown:paths:", "ftown-pair-attempts:", "ftown\\.prReview\\.viewed\\.",
  "ftown\\.(?:bridgeNames|bridgeLastSeen|bridgeLocalPorts|bridgeDirectAddresses|workspaceLocalWays|workspaceSeen|previewDismissed)\\.",
].join("|") + ")");
/** Saved ports of computers. Each has a button of its own, and "local" is also the account of every computer opened on /local. */
const PORTS = "ftown:local:";

const partOfId = (letter: string | undefined) => letter !== undefined && /[\w-]/.test(letter);
export function belongsTo(key: string, account: string): boolean {
  if (key.startsWith(PORTS) || SHARED.test(key)) return false;
  for (let at = key.indexOf(account); account && at >= 0; at = key.indexOf(account, at + 1)) {
    if (!partOfId(key[at - 1]) && !partOfId(key[at + account.length])) return true;
  }
  return false;
}
export class SavedDataError extends Error {
  name = "SavedDataError";
  constructor() { super("Saved data could not be cleared. Clear the data of this site in the settings of the browser."); }
}
function clear(goes: (key: string) => boolean): void {
  try { for (const store of [localStorage, sessionStorage]) for (const key of Object.keys(store)) if (goes(key)) store.removeItem(key); }
  catch { throw new SavedDataError(); }
}

/** Boards, lists, sessions and everything else saved for the account. Call it when nothing of the account is on the page: that would save it again. */
export const clearAccount = (account: string): void => clear(key => belongsTo(key, account));
/** What all accounts of this browser share. ClearSavedDialog says what that is: nothing may go that it does not name. */
export const clearShared = (): void => clear(key => SHARED.test(key));
