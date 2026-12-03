"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAuthMode } from "@/lib/auth-mode";
import { useCentrifugo } from "@/hooks/useCentrifugo";
import { useAccountIdentity, useBrowserIdentity } from "@/hooks/useBrowserIdentity";
import type { ApprovedBridge, EndpointIdentity } from "@security/protocol";
import type { LedgerClient } from "@/lib/ledger-client";
import { SecureEndpointRuntime } from "@/lib/secure-endpoint-runtime";
import { Dashboard } from "@/components/Dashboard";
import { detachPushSubscription } from "./PushNotificationsControl";
import { securityErrorMessage } from "@/lib/security-presentation";
import { useLedger } from "@/hooks/useLedger";
import { UnsavedRemovalRetryButton, unsavedRemovalState } from "./UnsavedRemovalRetry";

interface DashboardClientProps {
  ownerId: string;
  userId: string;
  token: string;
  centrifugoUrl: string;
  tokenRefresher?: () => Promise<string>;
  onUnauthorized?: () => void;
}

export function BrowserSecurityUnavailable({ code }: { code: string }) {
  return <main className="flex min-h-dvh items-center justify-center p-4"><section className="max-w-md space-y-4 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">
    <h1 className="text-xl font-semibold">Encrypted browser access</h1>
    <p role="alert" className="text-sm text-[var(--text-secondary)]">{code === "secure_context_required"
      ? "Open FTown over HTTPS or trustworthy localhost. Plain LAN HTTP cannot enable encrypted controls."
      : code.startsWith("account_") || code === "invalid_account_trust" ? securityErrorMessage({ code })
      : "This browser could not open its private key storage. Enable IndexedDB, close older FTown tabs, and try again. Lost or cleared keys require approval from an existing device."}</p>
    <p className="text-xs text-[var(--text-muted)]">No plaintext connection is enabled. Keep access to the bridge's local CLI for recovery.</p>
    <button className="btn-ghost min-h-11" onClick={() => window.location.reload()}>Try again</button>
  </section></main>;
}

function OpeningIdentity() {
  return <main className="flex min-h-dvh items-center justify-center p-4"><p role="status" className="text-sm text-[var(--text-muted)]">Opening this browser's encryption identity…</p></main>;
}

/** Solo owners (`solo:<bridgeId>`) keep invitation pins; every other owner is a passkey-ledger account. */
export function DashboardClient(props: DashboardClientProps) {
  return props.ownerId.startsWith("solo:") ? <SoloDashboardClient {...props} /> : <AccountDashboardClient {...props} />;
}

/** Solo: unchanged invitation-based trust (this browser's identity plus the bridge pins its invitations stored). */
function SoloDashboardClient(props: DashboardClientProps) {
  const state = useBrowserIdentity(props.ownerId);
  if (state.status === "checking") return <OpeningIdentity />;
  if (state.status === "error") return <BrowserSecurityUnavailable code={state.code} />;
  return <EncryptedDashboardClient {...props} identity={state.identity} pins={state.bridges} />;
}

/** Account: this browser's endpoint for the accountId, trusted only while the ledger lists it; bridges come from the ledger alone. */
function AccountDashboardClient(props: DashboardClientProps) {
  const state = useAccountIdentity(props.ownerId);
  if (state.status === "checking") return <OpeningIdentity />;
  if (state.status === "error") return <BrowserSecurityUnavailable code={state.code} />;
  if (state.status !== "ready") return <AccountAccessEnded removed={state.status === "removed"} endpointId={state.identity.endpoint.id} />;
  return <EncryptedDashboardClient {...props} identity={state.identity} ledger={state.ledger} accountId={props.userId} />;
}

/**
 * This browser is not (or no longer) a trusted device of the signed-in account: no encrypted resources exist on this screen.
 * A removal is only reported as final once the server has it: while it is unsaved the server still accepts this browser, so the screen
 * says so (and retries, or the owner discards it) instead of offering to sign in again; while nothing is confirmed it says "not
 * confirmed". A removal of this browser that was signed here and not saved (dropped or discarded) is enforced here only: the owner can
 * keep this browser instead.
 */
function AccountAccessEnded({ removed, endpointId }: { removed: boolean; endpointId: string }) {
  const { signOut } = useAuthMode();
  const { client, snapshot } = useLedger();
  const [leaving, setLeaving] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [working, setWorking] = useState(false);
  const unsaved = removed && (snapshot.unsaved?.deviceIds ?? []).includes(endpointId);
  const pendingSelf = unsaved && snapshot.pendingWrite?.operation === "revoke_device" && snapshot.pendingWrite.deviceId === endpointId;
  const blockedOnly = removed && !unsaved && (snapshot.blocked?.deviceIds ?? []).includes(endpointId);
  const unconfirmed = removed && !unsaved && !blockedOnly && snapshot.serverState === "unknown";
  function signInAgain() {
    if (leaving) return;
    setLeaving(true);
    void detachPushSubscription().catch(() => {}).finally(signOut);
  }
  function retry() {
    if (retrying) return;
    setRetrying(true);
    void client.retryNow().catch(() => {}).finally(() => setRetrying(false));
  }
  function act(run: () => Promise<unknown>) {
    if (working) return;
    setWorking(true);
    void run().catch(() => {}).finally(() => setWorking(false));
  }
  const records = snapshot.discarded.filter(record => record.payload.operation.type === "revoke_device" && record.payload.operation.endpointId === endpointId);
  const shell = (children: React.ReactNode) => <main className="flex min-h-dvh items-center justify-center p-4"><section className="max-w-md space-y-4 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-6">{children}</section></main>;
  if (unsaved) return shell(<>
    <h1 className="text-xl font-semibold">Removing this browser…</h1>
    <p role="status" className="text-sm text-[var(--text-secondary)]">{pendingSelf && snapshot.accountMissing ? SELF_ACCOUNT_MISSING : unsavedRemovalState(snapshot, true, endpointId).text}</p>
    <div className="flex flex-wrap gap-2">
      {!(pendingSelf && snapshot.accountMissing) && <UnsavedRemovalRetryButton snapshot={snapshot} busy={retrying || working} retrying={retrying} id={endpointId} onRetry={retry} />}
      {pendingSelf && <button type="button" className="btn-ghost min-h-11" disabled={working || retrying} onClick={() => act(() => client.discardPending())}>Discard this change</button>}
    </div>
    {pendingSelf && <p className="text-xs text-[var(--text-muted)]">If the server already received it, it can still apply until another change is saved.</p>}
  </>);
  if (blockedOnly) return shell(<>
    <h1 className="text-xl font-semibold">{SELF_NOT_SAVED_TITLE}</h1>
    <p role="status" className="text-sm text-[var(--text-secondary)]">{SELF_NOT_SAVED}</p>
    <button type="button" className="btn-ghost min-h-11" disabled={working || records.length === 0} onClick={() => act(() => client.dismissDiscarded(records))}>Keep this browser</button>
  </>);
  if (unconfirmed) return shell(<>
    <h1 className="text-xl font-semibold">This browser was removed</h1>
    <p role="status" className="text-sm text-[var(--text-secondary)]">Removed here. Not confirmed by the server yet.</p>
  </>);
  return shell(<>
    <h1 className="text-xl font-semibold">{removed ? "This browser was removed" : "Sign in again"}</h1>
    <p role="alert" className="text-sm text-[var(--text-secondary)]">{removed
      ? "This browser was removed from your account, so it can no longer open encrypted sessions. Sign in with your passkey to add it again."
      : "This browser does not hold your account's keys. Sign in with your passkey to continue."}</p>
    <button type="button" className="btn-ghost min-h-11" disabled={leaving} onClick={signInAgain}>{leaving ? "Signing out…" : "Sign in again"}</button>
  </>);
}
/** This browser's own removal, signed here, dropped without being saved: enforced on this browser only. */
export const SELF_NOT_SAVED_TITLE = "This browser's removal was not saved";
export const SELF_NOT_SAVED = "It is applied on this browser only: your account and your computers still list this browser. Keep this browser to use it again.";
export const SELF_ACCOUNT_MISSING = "Your account was not found on the server, so this browser's removal cannot be saved. You can discard it.";

function EncryptedDashboardClient({ identity, pins, ledger, accountId, ...props }: DashboardClientProps & { identity: EndpointIdentity; pins?: ApprovedBridge[]; ledger?: LedgerClient; accountId?: string }) {
  const { signOut } = useAuthMode();
  // Account: the ledger is the only bridge authority. Solo: invitation pins, refreshed below.
  const resource = useMemo(() => ({ runtime: new SecureEndpointRuntime(identity, ledger ? { ledger } : pins ?? []), leases: 0 }), [identity, ledger]);
  useEffect(() => { if (!ledger) resource.runtime.replacePins(pins ?? []); }, [resource, pins, ledger]);
  useEffect(() => {
    resource.leases++;
    return () => { resource.leases--; queueMicrotask(() => { if (resource.leases === 0) resource.runtime.dispose(); }); };
  }, [resource]);
  const { client, status, error, transport } = useCentrifugo(props.token, props.centrifugoUrl, props.userId, {
    securityRuntime: resource.runtime, tokenRefresher: props.tokenRefresher, onUnauthorized: props.onUnauthorized, ledger,
  });
  const handleDisconnect = useCallback(() => { resource.runtime.dispose(); signOut(); }, [resource, signOut]);
  return <Dashboard client={client} connectionStatus={status} connectionError={error} userId={props.userId}
    token={props.token} centrifugoUrl={props.centrifugoUrl} transport={transport} onDisconnect={handleDisconnect} accountId={accountId ?? null} />;
}
