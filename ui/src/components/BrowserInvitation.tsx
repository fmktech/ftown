"use client";

import { useEffect, useRef, useState } from "react";
import type { BridgeInvitation, BridgeSecurityInfo } from "@security/protocol";
import { captureInvitation, loadBrowserIdentity, parseInvitation, readPinnedBridges } from "@/lib/browser-identity";
import { SecureEndpointRuntime, type SecureTransmit } from "@/lib/secure-endpoint-runtime";
import { securityErrorMessage } from "@/lib/security-presentation";

export function BrowserInvitation() {
  const raw = useRef<{ value?: unknown; failed?: boolean } | null>(null);
  const [invitation, setInvitation] = useState<BridgeInvitation | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    if (!raw.current) {
      try { raw.current = { value: captureInvitation() }; } catch { raw.current = { failed: true }; }
    }
    let active = true;
    if (raw.current.failed) { setError("Open a fresh invitation from the computer's local CLI or an approved administrator browser."); setChecking(false); }
    else void parseInvitation(raw.current.value).then(invite => {
      if (!invite.ownerId.startsWith("solo:")) throw new Error("Expected a Solo invitation");
      if (!active) return;
      setInvitation(invite); setChecking(false);
    }).catch(() => { if (active) { setError("This invitation is invalid or expired. Create a fresh one on the computer."); setChecking(false); } });
    return () => { active = false; alive.current = false; };
  }, []);

  async function approve() {
    if (!invitation) return;
    setBusy(true); setError(null);
    let runtime: SecureEndpointRuntime | null = null;
    try {
      const response = await fetch("/api/security/info", { credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw { code: "bridge_offline" };
      const info = await response.json() as BridgeSecurityInfo;
      if (info.bridgeId !== invitation.bridgeId || info.endpoint.id !== invitation.bridge.id || info.ownerId !== invitation.ownerId) {
        throw { code: "approval_required" };
      }
      const identity = await loadBrowserIdentity(invitation.ownerId);
      const pins = await readPinnedBridges(invitation.ownerId);
      const endpointRuntime = new SecureEndpointRuntime(identity, pins);
      runtime = endpointRuntime;
      const channel = `local-http:${invitation.bridgeId}`;
      const transmit: SecureTransmit = async packet => {
        const reply = await fetch("/api/security/envelope", { method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify(packet), signal: AbortSignal.timeout(30_000) });
        if (!reply.ok) throw { code: "approval_required" };
        await endpointRuntime.receive(await reply.json(), channel);
      };
      await endpointRuntime.enroll(invitation, label.trim() || "Browser", channel, transmit);
      if (alive.current) {
        raw.current = null; setInvitation(null);
        window.location.replace("/local");
      }
    } catch (failure) { if (alive.current) setError(securityErrorMessage(failure)); }
    finally { runtime?.dispose(); if (alive.current) setBusy(false); }
  }

  return <main className="flex min-h-dvh items-center justify-center bg-[var(--bg-base)] p-4">
    <section className="w-full max-w-xl space-y-5 rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-5 sm:p-8">
      <h1 className="text-2xl font-semibold">Approve this browser</h1>
      <p className="text-sm leading-relaxed text-[var(--text-muted)]">An invitation establishes encrypted trust with one computer. Verify the account and computer fingerprint before granting this browser administrator access.</p>
      {checking && <p role="status">Checking invitation…</p>}
      {error && <p role="alert" className="break-words text-sm text-[var(--status-error)]">{error}</p>}
      {invitation && <dl className="space-y-3 rounded-lg border border-[var(--border-muted)] p-4 text-xs">
        <div><dt className="text-[var(--text-muted)]">Account identity</dt><dd className="break-all font-mono">{invitation.ownerId}</dd></div>
        <div><dt className="text-[var(--text-muted)]">Computer</dt><dd className="break-all font-mono">{invitation.bridgeId}</dd></div>
        <div><dt className="text-[var(--text-muted)]">Pinned fingerprint</dt><dd className="break-all font-mono">{invitation.bridge.id}</dd></div>
        <div><dt className="text-[var(--text-muted)]">Invitation expires</dt><dd>{new Date(invitation.expiresAt).toLocaleTimeString()}</dd></div>
      </dl>}
      {invitation && <div className="space-y-3">
        <label className="flex flex-col gap-1 text-sm">Name this browser<input maxLength={80} value={label} onChange={event => setLabel(event.target.value)} placeholder="e.g. My phone" className="min-h-11 rounded border border-[var(--border-muted)] bg-[var(--bg-base)] px-3" /></label>
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">Only approve an invitation you requested. This stores a non-extractable private key in this browser. Keep local CLI access for recovery if you clear browser storage.</p>
        <button type="button" className="btn-accent min-h-11 w-full" disabled={busy} onClick={() => void approve()}>{busy ? "Establishing encrypted trust…" : "Approve browser and connect"}</button>
      </div>}
      <a href="/local" className="inline-flex min-h-11 items-center text-sm text-[var(--text-muted)]">Cancel invitation</a>
    </section>
  </main>;
}
