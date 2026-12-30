"use client";

import { type CSSProperties, useEffect, useRef, useState } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { buildBridgeCommand, buildBridgeStartCommand } from "@/lib/bridge-command";

async function writeToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
}

/** How to add a computer: the two commands to copy. */
export function ConnectComputerBar({ c, onClose }: { c: DashboardController; /** Where the button that opened it does not close it too. */ onClose?: () => void }) {
  const { localMode, showToken } = c;
  const connectCommand = buildBridgeCommand({ apiUrl: typeof window !== "undefined" ? window.location.origin : "" });
  const startCommand = buildBridgeStartCommand({ apiUrl: typeof window !== "undefined" ? window.location.origin : "" });
  const [copiedCommand, setCopiedCommand] = useState<"setup" | "start" | null>(null);
  const copiedResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedResetRef.current) clearTimeout(copiedResetRef.current);
  }, []);
  const copyCommand = async (kind: "setup" | "start", text: string) => {
    await writeToClipboard(text);
    setCopiedCommand(kind);
    if (copiedResetRef.current) clearTimeout(copiedResetRef.current);
    copiedResetRef.current = setTimeout(() => setCopiedCommand(null), 2000);
  };
  const copiedStyle = (kind: "setup" | "start"): CSSProperties =>
    copiedCommand === kind ? { color: "var(--accent)", borderColor: "var(--accent-dim)" } : {};

  return showToken && !localMode && (
      <div
        className="shrink-0 px-4 py-3 fade-in"
        style={{
          borderBottom: "1px solid var(--border-subtle)",
          background: "var(--bg-surface)",
        }}
      >
        <div className="mb-2" style={{ fontSize: 12, color: "var(--text-muted)" }}>
          Connect a computer:{onClose && <button type="button" className="btn-ghost float-right min-h-11" onClick={onClose}>Close</button>}
        </div>
        <div className="flex items-center justify-between mb-2">
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            1. First time on this computer — install and start
          </span>
          <button
            className="btn-ghost"
            aria-label="Copy setup command"
            onClick={() => copyCommand("setup", connectCommand)}
            style={copiedStyle("setup")}
          >
            {copiedCommand === "setup" ? "✓ Copied" : "Copy"}
          </button>
        </div>
        <code
          style={{
            display: "block",
            fontSize: 12,
            color: "var(--text-muted)",
            background: "var(--bg-void)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 4,
            padding: "6px 10px",
            fontFamily: "var(--font-mono)",
            letterSpacing: "0.02em",
          }}
        >
          {connectCommand}
        </code>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
          Setup copies ftown into ~/.ftown and adds the ftown command to your PATH.
        </div>
        <div className="flex items-center justify-between mb-2" style={{ marginTop: 12 }}>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            2. Every start after that
          </span>
          <button
            className="btn-ghost"
            aria-label="Copy start command"
            onClick={() => copyCommand("start", startCommand)}
            style={copiedStyle("start")}
          >
            {copiedCommand === "start" ? "✓ Copied" : "Copy"}
          </button>
        </div>
        <code
          style={{
            display: "block",
            fontSize: 12,
            color: "var(--text-muted)",
            background: "var(--bg-void)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 4,
            padding: "6px 10px",
            fontFamily: "var(--font-mono)",
            letterSpacing: "0.02em",
          }}
        >
          {startCommand}
        </code>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
          Use this instead of npx — the installed copy is what lets ftown install updates from this dashboard. Open a new terminal if ftown isn't found.
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
          After the first start, approve the computer here:{" "}
          <a href="/pair" style={{ color: "var(--accent)" }}>
            Approve a device
          </a>
        </div>
      </div>
    );
}
