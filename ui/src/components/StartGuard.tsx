"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { startGuard } from "@/lib/start-guard";

/** Tells the script in the page that the app is on the screen. */
export function AppStarted() {
  useEffect(() => { startGuard()?.started(); }, []);
  return null;
}

/** Counts only seconds that someone looks at the page: a page that slept has not waited. */
export function useVisibleSeconds(limit: number): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    let seconds = 0;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden" && ++seconds >= limit) { setOver(true); clearInterval(timer); }
    }, 1000);
    return () => clearInterval(timer);
  }, [limit]);
  return over;
}

export function ReloadButton() {
  const [state, setState] = useState<"" | "checking" | "offline">("");
  const reload = async () => {
    const guard = startGuard();
    if (!guard) { window.location.reload(); return; }
    setState("checking");
    if (!await guard.reload()) setState("offline");
  };
  return <>
    <button type="button" className="btn-accent min-h-11 px-4" disabled={state === "checking"} onClick={() => void reload()}>Reload</button>
    {state === "offline" && <p role="status" className="text-sm">No connection. Check the network, then try again.</p>}
  </>;
}

/** The note about the last starts, also after a restart that worked. */
export function CopyStartDetails({ className = "" }: { className?: string }) {
  const [status, setStatus] = useState("");
  const [text, setText] = useState("");
  const copy = async () => {
    const details = startGuard()?.details() ?? "[]";
    try { await navigator.clipboard.writeText(details); setText(""); setStatus("Copied."); }
    catch { setText(details); setStatus("Could not copy. Select the text below."); }
  };
  return <div className={className}>
    <button type="button" className="btn-ghost min-h-11" onClick={() => void copy()}>Copy start details</button>
    <p className="text-xs text-[var(--text-muted)]">The last starts: times, steps, version, browser or installed app, and the kind and place of errors in ftown. No names or content. They stay on this device until you paste them.</p>
    {status && <p role="status" className="text-xs">{status}</p>}
    {text && <pre className="max-h-40 select-text overflow-auto whitespace-pre-wrap text-xs">{text}</pre>}
  </div>;
}

/** What a screen shows while it waits. It never stays without a way out. */
export function Opening({ children }: { children: string }) {
  const slow = useVisibleSeconds(10);
  return <div className="space-y-4">
    <p role="status" className="text-sm">{children}</p>
    {slow && <><p className="text-sm">This takes longer than usual. You can wait, or load the page again.</p><ReloadButton /></>}
  </div>;
}

/** For error.tsx and global-error.tsx. The script in the page shows the sentence, so it looks the same without styles. */
export function AppCrashed({ error }: { error: Error }) {
  const [plain, setPlain] = useState(true);
  useLayoutEffect(() => {
    const guard = startGuard();
    if (!guard) return;
    guard.crashed(error);
    setPlain(false);
    return () => guard.hide();
  }, [error]);
  if (!plain) return null;
  return <main style={{ padding: "max(24px, env(safe-area-inset-top)) 24px" }}>
    <h1>ftown has stopped</h1>
    <p>Something went wrong in the app. Your sessions keep running on your computers.</p>
    <button type="button" style={{ minHeight: 44 }} onClick={() => window.location.reload()}>Reload</button>
  </main>;
}
