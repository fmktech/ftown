import type { BridgeSecurityState, SecurityCommand, SecurityCommandResults } from "@security/protocol";

export interface SecurityBridge {
  bridgeId: string;
  label: string;
  security: BridgeSecurityState;
}

export type SecurityCommandExecutor = <C extends SecurityCommand>(command: C) => Promise<SecurityCommandResults[C["type"]]>;

/** A fixed allowlist prevents transport/server error text from becoming UI content. */
export function securityErrorMessage(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? String(error.code)
    : error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(error.message) ? error.message : "";
  const messages: Record<string, string> = {
    invalid_account_trust: "Account trust could not be verified. Access is paused; use an approved device or explicit recovery.",
    account_trust_conflict: "Account devices changed. Refresh and review this action again.",
    account_trust_rollback: "The server returned older or conflicting account trust. Access is paused; no keys were replaced.",
    account_approval_required: "Approve this device using an existing approved device first.",
    account_device_revoked: "This account device was revoked or its signing key is unavailable. Use another approved device for recovery.",
    account_bridge_revoked: "The selected computer was removed from account trust.",
    account_offline_expired: "Account access paused: reconnect to refresh trust and check this device's clock.",
    account_last_admin: "Approve another device before revoking the last account administrator.",
    account_capacity_exceeded: "Account trust reached its supported capacity. Contact your administrator for explicit recovery or rotation.",
    account_enrollment_expired: "This approval request expired. Create a new request on the device you want to add.",
    account_enrollment_invalid: "This approval request or response could not be verified. Start again from the requesting device, or reopen its original private link.",
    account_storage_unavailable: "Account trust could not be refreshed or stored. Check the connection and browser storage, then try again.",
    permission_denied: "This device does not have permission for this action.",
    approval_required: "Approve this browser on the computer first.", endpoint_revoked: "This device's access to the computer was revoked.",
    bridge_offline: "The computer is offline. Reconnect it and try again.", key_changed: "The computer key changed. Verify it with a fresh invitation.",
    upgrade_required: "Upgrade ftown on the selected computer and pair it to use encrypted access.", audit_unavailable: "The security log is unavailable. Try again shortly.",
    security_setup_required: "Security storage needs setup before this view is available.", invalid_cursor: "This page has expired. Refresh the log.",
    outcome_unknown: "Delivery is uncertain. Refresh before repeating this action.",
    account_managed: "The selected computer belongs to your account. Manage its browsers from your account, not with invitations.",
    // Passkey ledger (account mode).
    passkey_cancelled: "The passkey prompt was cancelled. Nothing was changed.",
    passkey_choice_required: "Choose the passkey on this device first, then confirm the change.",
    passkey_wrong_credential: "That passkey does not match. Use the passkey registered for this account.",
    passkey_not_authority: "That passkey is not registered for this account.",
    passkey_no_handle: "That passkey did not identify an account. Use the passkey registered for this account.",
    passkey_already_registered: "This authenticator already holds a passkey for this account. Use a different authenticator.",
    passkey_not_p256: "This authenticator's key type is not supported. Use a different passkey provider.",
    passkey_key_unavailable: "This authenticator did not share its public key. Use a different passkey provider.",
    passkey_unsupported: "This browser does not support passkeys.",
    passkey_embedded: "Passkeys cannot be used inside an embedded frame. Open FTown in its own tab.",
    secure_context_required: "Passkeys need a secure (HTTPS) connection. Open FTown over HTTPS and try again.",
    signed_out: "Sign in with your passkey to manage your account.",
    sign_in_failed: "Sign-in failed. Try again.",
    ledger_append_lost: "Another change to your account was saved first, so this one was not kept. Review it and sign it again.",
    ledger_not_stored: "The server has not stored this change yet. It is kept on this browser and sent again automatically.",
    ledger_rejected: "The server did not accept this change. If it is listed as not saved, it is sent again automatically.",
    ledger_revoked: "That browser or computer was already removed from your account.",
    ledger_limit: "Your account reached its size limit for this kind of change.",
    ledger_other_account: "That passkey or record belongs to a different account.",
    ledger_invalid: "The server returned an account record that could not be verified. Nothing was changed.",
    invalid_ledger: "This change no longer applies to your account. Refresh and review it again.",
    ledger_replica_corrupt: "This browser's copy of your account could not be read. Sign in again with your passkey.",
    ledger_replica_conflict: "This browser's copy of your account changed in another tab. Refresh and try again.",
    account_not_found: "Your account was not found on the server.",
    write_conflict: "Something else changed first. Confirm again.",
    write_pending: "Finish saving the previous change first.",
    ledger_diverged: "Two different histories of this account exist. Choose one before making changes.",
    resolution_outdated: "The other history changed. Review it again.",
    no_divergence: "There is nothing to resolve.",
    no_pending_write: "There is no unsaved change to discard.",
    resolution_incomplete: "This history cannot be kept yet. Review it again.",
    network_unavailable: "Could not reach the server. Check the connection and try again.",
    server_unavailable: "The server is unavailable. Try again shortly.",
    storage_unavailable: "Browser storage is unavailable. Allow site storage and try again.",
    authority_not_started: "Start adding the passkey again.",
    authority_consent_required: "Confirm the new passkey before approving it.",
    device_rotation_failed: "Could not create new keys for this browser. Try again.",
    rate_limited: "Too many changes in a short time. Wait a few minutes and try again.",
  };
  return Object.hasOwn(messages, code) ? messages[code] : "This security action could not be completed. Refresh and try again.";
}
