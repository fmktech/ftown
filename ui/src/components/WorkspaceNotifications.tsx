"use client";

import { useEffect, useRef, useState } from "react";
import { inboxItemKey, isWithParent, type InboxEntry } from "./SessionInbox";

const icon = "/workspace/icon-192.png";

export function WorkspaceNotifications({ workspaceId, entries, waitingCount, openInbox }: {
  workspaceId: string;
  entries: readonly InboxEntry[];
  waitingCount: number;
  openInbox(): void;
}) {
  const preference = `ftown.workspace.notifications.v1.${workspaceId}`;
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(preference) === "1"; }
    catch { return false; }
  });
  const [message, setMessage] = useState("");
  const [requesting, setRequesting] = useState(false);
  const openedAt = useRef(Date.now());
  const seen = useRef(new Set<string>());

  useEffect(() => {
    if (waitingCount) void navigator.setAppBadge?.(waitingCount).catch(() => {});
    else void navigator.clearAppBadge?.().catch(() => {});
    return () => { void navigator.clearAppBadge?.().catch(() => {}); };
  }, [waitingCount]);

  useEffect(() => {
    const waiting = entries.filter(entry => !isWithParent(entry.notice));
    const next = new Set(waiting.map(inboxItemKey));
    const entry = waiting.find(item => !seen.current.has(inboxItemKey(item)) && item.notice.receivedAt >= openedAt.current);
    seen.current = next;
    if (!entry || !enabled || !document.hidden || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const title = "FTown attention";
    const options = { body: "A workspace session needs your attention.", icon, tag: `ftown-workspace-attention-${workspaceId}` };
    void (async () => {
      const worker = await navigator.serviceWorker?.getRegistration("/workspace/connect");
      if (worker?.active && new URL(worker.scope).pathname === "/workspace/") {
        await worker.showNotification(title, { ...options, data: {
          type: "ftown-workspace-attention", sessionId: entry.session.id, attentionId: entry.notice.attentionId ?? null,
        } });
      } else {
        const notification = new Notification(title, options);
        notification.onclick = () => { notification.close(); window.focus(); openInbox(); };
      }
    })().catch(() => {});
  }, [entries, enabled, workspaceId, openInbox]);

  if (typeof Notification === "undefined") return null;
  const active = enabled && Notification.permission === "granted";
  async function toggle() {
    setMessage("");
    setRequesting(true);
    try {
      if (active) {
        localStorage.removeItem(preference);
        setEnabled(false);
      } else if (await Notification.requestPermission() === "granted") {
        localStorage.setItem(preference, "1");
        setEnabled(true);
      } else {
        setMessage("Allow notifications for FTown in your browser settings.");
      }
    } catch {
      setMessage("Notification settings could not be saved.");
    } finally { setRequesting(false); }
  }

  return <div className="mb-3 space-y-1 text-xs text-[var(--text-muted)]">
    <button type="button" className="btn-ghost min-h-11 px-2" disabled={requesting} onClick={() => void toggle()}>
      {active ? "Turn off desktop notifications" : "Enable desktop notifications"}
    </button>
    <p>Notifications appear for new attention items while this workspace is open in the background.</p>
    {message && <p role="status">{message}</p>}
  </div>;
}
