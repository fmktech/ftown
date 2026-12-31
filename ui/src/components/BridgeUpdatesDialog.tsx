"use client";

import { nameComputer } from "@/lib/computer-name";
import { useEffect, useId, useRef, useState } from "react";
import { installedSince, type UpdateView } from "@/hooks/useBridgeUpdates";

const manual = (value: string | undefined): string => value && /^npx ftown@(?:latest|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)) setup(?: --repair)?$/.test(value) ? value : "npx ftown@latest setup";
const reason: Record<string, string> = {
  busy: "Waiting for sessions to be safe to restart. Direct sessions must finish first.",
  permission_denied: "This device does not have control permission for the selected computer.",
  not_enabled: "Updates are disabled on the selected computer or its ftown version uses an older default. Start with ftown start; older versions may require ftown start --allow-updates.",
  unsupported_launch: "Automatic updates aren’t available for this installation. Use your service manager or manual setup.",
  setup_record: "The selected computer was set up by a newer version than the latest release, or its setup record says so. The update would be refused. Run the manual setup below first.",
  in_progress: "Another update is already in progress.",
  release_unavailable: "The latest release could not be checked. Try again later.",
  node_incompatible: "Upgrade Node on the selected computer to a version supported by the latest release before updating ftown.",
};
/** All that ftown up to 0.30.136 says when an update did not start. Its next try often fails the same way: agents that wait for mail stop it. */
const oldNotStarted = new Set(["Update could not be started", "Automatic update could not be started"]);
const phaseLabel = { staging: "Preparing", prepared: "Ready to restart", restarting: "Restarting", failed: "Failed" } as const;
const button = "min-h-11 rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-10";
const code = "block select-all break-all rounded bg-[var(--bg-base)] p-2 font-[family-name:var(--font-mono)] text-xs text-[var(--text-primary)]";

/** Made by the computer from the name of its own unit; anything else is not shown as a command. */
const restartOf = (value: string | undefined): string | null => value && /^(?:sudo systemctl|systemctl --user) restart [A-Za-z0-9][A-Za-z0-9.@_-]{0,210}$/.test(value) ? value : null;

function CommandLine({ command }: { command: string }) {
  const [copied, setCopied] = useState("");
  const unavailable = () => setCopied("Copy unavailable; select the command above.");
  return <>
    <code className={code}>{command}</code>
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button type="button" className={`${button} border border-[var(--border-muted)] hover:bg-[var(--bg-elevated)]`}
        onClick={() => { if (!navigator.clipboard?.writeText) return unavailable(); void navigator.clipboard.writeText(command).then(() => setCopied("Copied."), unavailable); }}>Copy command</button>
      {copied && <span role="status">{copied}</span>}
    </div>
  </>;
}

export function BridgeUpdatesDialog({ open, name, view, onClose, onCheck, onUpdate }: { open: boolean; name: string; view: UpdateView; onClose: () => void; onCheck: () => void; onUpdate: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!open) return;
    setConfirming(false);
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); previous?.focus(); };
  }, [open]);
  if (!open) return null;
  const status = view.status;
  // The words about a silent computer stand while it is asked again every few seconds.
  const loading = view.loading && !view.silent;
  const command = manual(status?.manualCommand);
  const eligible = Boolean(status?.canUpdate && status.blockedReason === null && status.availability === "available" && status.latestVersion && !view.operation && !view.loading);
  const last = status?.operation;
  const recorded = last?.phase === "failed" && installedSince(status!.currentVersion, last.targetVersion) ? null : last;
  const phase = !view.operation || (recorded?.id === view.operation.id && recorded.targetVersion === view.operation.target) ? recorded?.phase : undefined;
  const operationLabel = phase === "succeeded" ? (view.complete ? "Update completed" : view.operation ? "Update in progress" : null) : phase ? `Update ${phaseLabel[phase].toLowerCase()}` : view.operation && !view.silent ? "Update in progress" : null;
  const headline = loading ? "Checking for updates" : operationLabel ?? (!status ? (view.message ? "Couldn’t check for updates" : "Not checked yet") : status.availability === "current" ? "Up to date" : status.availability === "available" ? "Update available" : "Update status unavailable");
  const managed = status?.blockedReason === "unsupported_launch" && status.serviceManager === true;
  /** The one command for it, whatever the computer says. */
  const openFolder = status?.blockedReason === "setup_record" && status.openFolder === true;
  const restart = restartOf(status?.restartCommand);
  const steps = managed && status.availability === "available";
  // The same version again is worth a try after a network error, but nothing to recommend.
  const again = phase === "failed" && recorded?.targetVersion === status?.latestVersion;
  const failure = phase === "failed" ? recorded?.error : null;
  const warning = !loading && ((status?.blockedReason && (!managed || steps)) || phase === "failed" || (!status && view.message));
  const neutral = loading || (!status && !view.message) || status?.availability === "unknown";
  const byHand = Boolean(failure && oldNotStarted.has(failure) && status?.availability === "available" && status.blockedReason === null);
  const nodeBlocked = status?.blockedReason === "node_incompatible";
  const runtime = <>
    {status?.currentNodeVersion && <div className="flex flex-wrap justify-between gap-x-4"><dt>Current Node</dt><dd className="break-all font-[family-name:var(--font-mono)] text-[var(--text-primary)]">{status.currentNodeVersion}</dd></div>}
    {status?.requiredNodeEngine && <div className="flex flex-wrap justify-between gap-x-4"><dt>Required Node</dt><dd className="break-all font-[family-name:var(--font-mono)] text-[var(--text-primary)]">{status.requiredNodeEngine}</dd></div>}
  </>;
  return <dialog ref={ref} aria-labelledby={title} onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}
    className="fixed inset-0 m-auto max-h-[calc(var(--free-height)_-_32px)] w-[calc(var(--free-width)_-_32px)] max-w-[480px] overflow-y-auto rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-0 font-[family-name:var(--font-sans)] text-[var(--text-primary)] shadow-2xl backdrop:bg-black/70">
    <div className="p-5 text-sm leading-[1.5] sm:p-6">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0"><h2 id={title} className="text-lg font-semibold leading-6">ftown updates</h2><p className="mt-1 break-words text-xs text-[var(--text-muted)]">{name}</p></div>
        <button type="button" aria-label="Close ftown updates" className={`${button} window-close -mr-2 -mt-2 flex min-w-11 items-center justify-center text-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]`} onClick={onClose}>×</button>
      </header>
      <div className="mt-4" role="status" aria-live="polite">
        <p className="flex items-center gap-2 font-semibold"><span aria-hidden="true" {...warning && { "data-testid": "update-warning" }} className={`h-2 w-2 shrink-0 rounded-full ${warning ? "bg-[var(--status-pending)]" : neutral ? "bg-[var(--text-muted)]" : "bg-[var(--accent)]"}`} />{headline}</p>
        {loading && operationLabel && <p className="mt-1 text-[var(--text-secondary)]">{operationLabel}</p>}
        {failure && <p className="mt-1 break-words text-[var(--text-secondary)]">{nameComputer(failure, name)}</p>}
        {view.message && <p className="mt-1 text-[var(--text-secondary)]">{nameComputer(view.message, name)}</p>}
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-[var(--border-muted)] bg-[var(--bg-elevated)] p-3">
        <div className="min-w-0"><dt className="text-xs text-[var(--text-muted)]">Installed</dt><dd className="mt-1 break-all font-[family-name:var(--font-mono)]">{status?.currentVersion ?? "Unknown"}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-[var(--text-muted)]">Latest</dt><dd className="mt-1 break-all font-[family-name:var(--font-mono)]">{status?.latestVersion ?? "Unknown"}</dd></div>
      </dl>
      {byHand && <div className="mt-4 rounded-lg border border-[var(--status-pending)] bg-[var(--bg-elevated)] p-3">
        <p>If trying again does not help, update {name} by hand once. Sessions in tmux keep running.</p>
        <ol aria-label="Update by hand" className="mt-3 list-decimal space-y-3 pl-5">
          <li><p className="mb-1">On {name}, install the new version:</p><CommandLine key={command} command={command} /></li>
          <li><p className="mb-1">Restart ftown:</p><CommandLine command="ftown restart" /></li>
        </ol>
      </div>}
      {managed && <div className={`mt-4 rounded-lg border bg-[var(--bg-elevated)] p-3 ${steps ? "border-[var(--status-pending)]" : "border-[var(--border-muted)] text-[var(--text-secondary)]"}`}>
        <p>ftown on {name} does not update itself, because a service manager runs it or it has no terminal.{!steps && " New versions are shown here."}</p>
        {steps && <ol aria-label="Update by hand" className="mt-3 list-decimal space-y-3 pl-5">
          <li><p className="mb-1">On {name}, install the new version:</p><CommandLine key={command} command={command} /></li>
          {restart ? <li><p className="mb-1">Restart its service:</p><CommandLine command={restart} /></li>
            : <li>Restart the service that runs ftown, or stop ftown and start it as before.</li>}
        </ol>}
      </div>}
      {status?.blockedReason && !managed && <div className="mt-4 rounded-lg border border-[var(--status-pending)] bg-[var(--bg-elevated)] p-3 text-[var(--text-primary)]">
        {openFolder ? <><p className="mb-2">Other users of {name} can change ~/.ftown, so ftown does not update itself there. Run this on {name}, then check again:</p><CommandLine command="chmod 700 ~/.ftown" /></>
          : <p>{reason[status.blockedReason]&& nameComputer(reason[status.blockedReason], name)}</p>}
        {nodeBlocked && <dl className="mt-2 space-y-1 text-xs text-[var(--text-muted)]">{runtime}</dl>}
      </div>}
      <details open={view.byHand || undefined} className="mt-4 rounded-lg border border-[var(--border-muted)]">
        <summary className="cursor-pointer rounded-lg px-3 py-2 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">Setup &amp; runtime details</summary>
        <div className="space-y-3 border-t border-[var(--border-muted)] p-3 text-xs text-[var(--text-secondary)]">
          {!nodeBlocked && (status?.currentNodeVersion || status?.requiredNodeEngine) && <dl className="space-y-1">{runtime}</dl>}
          {!steps && !openFolder && !byHand && <div><p className="mb-1">Manual setup on {name}:</p><CommandLine key={command} command={command} /></div>}
          <p>For an unsupervised installation on one computer, start with <code className="font-[family-name:var(--font-mono)]">ftown start</code>. For managed installations, use the service manager.</p>
        </div>
      </details>
      {confirming && <div className="mt-4 rounded-lg border border-[var(--border-muted)] bg-[var(--bg-elevated)] p-3" role="group" aria-label="Confirm ftown update">
        <p>Running tmux sessions stay active while the computer briefly disconnects.</p>
        <div className="mt-3 flex flex-wrap gap-2"><button type="button" className={`${button} bg-[var(--accent)] text-[var(--on-accent)] hover:bg-[var(--accent-bright)]`} disabled={!eligible} onClick={() => { if (!eligible) return; setConfirming(false); onUpdate(); }}>Confirm update and restart</button><button type="button" className={`${button} border border-[var(--border-muted)] hover:bg-[var(--bg-hover)]`} onClick={() => setConfirming(false)}>Cancel</button></div>
      </div>}
      <footer className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--border-muted)] pt-4">
        <button type="button" className={`${button} border border-[var(--border-muted)] hover:bg-[var(--bg-elevated)]`} disabled={view.loading} onClick={onCheck}>Check again</button>
        <button type="button" className={`${button} text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]`} onClick={onClose}>Close</button>
        {eligible && <button type="button" className={`${button} ml-auto ${again ? "border border-[var(--border-muted)] hover:bg-[var(--bg-elevated)]" : "bg-[var(--accent)] text-[var(--on-accent)] hover:bg-[var(--accent-bright)]"}`} onClick={() => setConfirming(true)}>{again ? "Try again" : "Update and restart"}</button>}
      </footer>
    </div>
  </dialog>;
}
