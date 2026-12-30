"use client";

import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { CloudConnectionNotice } from "./CloudConnectionNotice";
import { CopyModeSetting } from "./TerminalClipboardNotices";
import { CopyStartDetails } from "./StartGuard";
import { HeaderTooltip } from "./HeaderTooltip";
import { SecurityLockIcon } from "./SecurityLockIcon";
import { StatusDot } from "@/lib/StatusDot";

function NavigationIcon({ kind }: { kind: "bridge" | "local" | "p2p" | "cloud" | "menu" | "switch" }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {kind === "bridge" || kind === "local" ? <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" />{kind === "local" && <path d="M7 10h10" />}</>
      : kind === "p2p" ? <><circle cx="5" cy="7" r="3" /><circle cx="19" cy="7" r="3" /><circle cx="12" cy="19" r="3" /><path d="m7 10 3 6m7-6-3 6M8 7h8" /></>
      : kind === "cloud" ? <path d="M7 18a5 5 0 0 1-1-10 6 6 0 0 1 11-2 5 5 0 1 1 1 12H7Z" />
      : kind === "menu" ? <path d="M4 6h16M4 12h16M4 18h16" /> : <path d="M4 7h16m-4-4 4 4-4 4M20 17H4m4-4-4 4 4 4" />}
  </svg>;
}

/** The header of today's page with its menus. */
export function TodayHeader({ c, onMap }: { c: DashboardController; onMap: () => void }) {
  const {
    centrifugoUrl, closeNavigation, computerCount, connectionError, connectionStatus, directlyReachableBridgeIds, hasBridges, isDesktop, leaveLabel, localMode, navigationButtonRef,
    navigationRef, onDisconnect, onlineComputers, openSecurity, readyBridges, selectedTransportMode, sessionClipboard, setShowBridges, setShowNavigation,
    setShowNewSession, setShowToken, setShowUserMenu, showNavigation, showToken, showUserMenu, token, userId, userMenuRef, workspaceComputers, workspacePath,
    workspaceStatus,
  } = c;
  return (
    <header
      className="page-header classic-type shrink-0 flex items-center justify-between"
      style={{
        position: "relative", zIndex: 40,
        height: "calc(44px + var(--safe-top))",
        paddingTop: "var(--safe-top)",
        // Its ground reaches to both edges, beyond the room that the page leaves free there.
        marginLeft: "calc(-1 * var(--safe-left))", marginRight: "calc(-1 * var(--safe-right))",
        paddingLeft: "max(var(--header-side), var(--safe-left))",
        paddingRight: "max(var(--header-side), var(--safe-right))",
        borderBottom: "1px solid var(--border-muted)",
        background: "linear-gradient(180deg, var(--bg-surface) 0%, var(--bg-base) 100%)",
      }}
    >
      {/* Left cluster */}
      <div className="flex shrink-0 items-center gap-3 max-[399px]:gap-2">
        {/* Wordmark */}
        <div className="flex items-center gap-1.5" style={{ userSelect: "none" }}>
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="20" height="20">
            <defs>
              <linearGradient id="ng" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#33ffaa" />
                <stop offset="100%" stopColor="#00ff88" />
              </linearGradient>
            </defs>
            <rect x="4" y="4" width="56" height="56" rx="12" fill="#0a0a0d"/>
            <path d="M20 16 L20 48 M20 16 L40 16 M20 32 L34 32" stroke="#00ff88" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" fill="none"/>
            <circle cx="48" cy="16" r="4" fill="url(#ng)"/>
            <circle cx="48" cy="32" r="4" fill="url(#ng)"/>
            <circle cx="48" cy="48" r="4" fill="url(#ng)"/>
            <line x1="40" y1="16" x2="44" y2="16" stroke="#00ff88" strokeWidth="2" opacity="0.6"/>
            <line x1="34" y1="32" x2="44" y2="32" stroke="#00ff88" strokeWidth="2" opacity="0.6"/>
            <line x1="20" y1="48" x2="44" y2="48" stroke="#00ff88" strokeWidth="2" opacity="0.6"/>
          </svg>
          <span
            style={{
              fontSize: 12,
              fontWeight: 800,
              letterSpacing: "0.15em",
              color: "var(--accent)",
              textTransform: "uppercase",
              textShadow: "0 0 12px var(--accent-glow)",
            }}
          >
            ftown
          </span>
        </div>

        <span className="max-[399px]:hidden" style={{ width: 1, height: 16, background: "var(--border-muted)" }} />

        <HeaderTooltip label={hasBridges ? "Create a new session" : "No computers connected — start ftown on one first"} focusable={!hasBridges}>
        <button
          className="btn-accent header-new"
          aria-label="Create a new session"
          onClick={() => setShowNewSession(true)}
          disabled={!hasBridges}
          style={{ padding: "4px 8px", lineHeight: 1, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <line x1="8" y1="3" x2="8" y2="13" />
            <line x1="3" y1="8" x2="13" y2="8" />
          </svg>
        </button>
        </HeaderTooltip>

        <HeaderTooltip label="Reconnect and refresh this page" className="hidden md:inline-flex">
        <button
          type="button"
          className="btn-ghost inline-flex"
          onClick={() => window.location.reload()}
          aria-label="Reconnect and refresh"
          style={{ padding: "4px 8px", lineHeight: 1, alignItems: "center", justifyContent: "center" }}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M1 1v5h5" />
            <path d="M3.51 10a5 5 0 1 0 .49-5.38L1 6" />
          </svg>
        </button>
        </HeaderTooltip>

        {!localMode && <button
          className="btn-ghost hidden md:inline-flex"
          onClick={() => setShowToken(!showToken)}
          style={showToken ? { color: "var(--accent)", borderColor: "var(--accent-dim)" } : {}}
        >
          Connect a computer
        </button>}

      </div>

      <div className="ml-auto flex min-w-0 items-center gap-1.5 md:gap-2">
        <div role="group" aria-label="Connection overview" className={`flex items-center gap-1.5 text-[var(--text-muted)] min-w-0`}>
          {/* The row ends at the right: what changes stands left of everything that can be pressed, else it moves it under the finger. */}
          {workspaceStatus ? <span role="status" title={workspaceStatus} className="min-w-0 truncate text-[11px] max-md:sr-only">{workspaceStatus}</span> : <>
          <HeaderTooltip label={selectedTransportMode === "local" ? "Local: this computer" : localMode && connectionStatus === "connected" ? "Local: controller connected" : "Local: not in use"} focusable className={`${selectedTransportMode === "local" || localMode ? "flex" : "hidden md:flex"} items-center`}>
            <span role="img" aria-label={selectedTransportMode === "local" ? "Selected terminal: Local" : localMode && connectionStatus === "connected" ? "Local controller connected" : "No selected Local terminal"} style={{ color: selectedTransportMode === "local" || localMode && connectionStatus === "connected" ? "var(--status-running)" : "var(--text-faint)" }}><NavigationIcon kind="local" /></span>
          </HeaderTooltip>
          <HeaderTooltip label={selectedTransportMode === "direct" ? "Peer-to-peer: direct connection" : "Peer-to-peer: not in use"} focusable className={`${selectedTransportMode === "direct" ? "flex" : "hidden md:flex"} items-center`}>
            <span role="img" aria-label={selectedTransportMode === "direct" ? "Selected terminal: P2P" : "No selected P2P terminal"} style={{ color: selectedTransportMode === "direct" ? "var(--status-running)" : "var(--text-faint)" }}><NavigationIcon kind="p2p" /></span>
          </HeaderTooltip>
          </>}
          <HeaderTooltip label={workspaceComputers ? `Computers: ${onlineComputers} online · ${computerCount} total` : `Computers: ${computerCount} connected`} className="flex min-w-0 items-center md:shrink-0">
            <button type="button" className="btn-ghost min-h-11 min-w-11" aria-label="Computers" aria-haspopup="dialog" onClick={() => setShowBridges(true)}><span role="img" aria-label={`${computerCount} computers; ${readyBridges.length} encrypted connections ready`} className="flex min-w-0 items-center gap-1 text-[11px]">
              <span className="hidden items-center gap-1 md:flex"><NavigationIcon kind="bridge" /><span>{computerCount}</span></span>
              <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap md:hidden"><StatusDot kind={onlineComputers > 0 ? "running" : "disconnected"} pulse={false} />
                <span className="header-count"><span>{workspaceComputers ? `${onlineComputers} of ${computerCount}` : computerCount}</span><span className="max-[374px]:hidden">{" "}computer{computerCount === 1 ? "" : "s"}</span></span></span>
            </span></button>
          </HeaderTooltip>
          {!workspaceStatus && (localMode ? <HeaderTooltip label="Cloud: not in use" focusable className="flex items-center text-[var(--text-faint)]"><span role="img" aria-label="Cloud not in use"><NavigationIcon kind="cloud" /></span></HeaderTooltip>
            : <div role="group" aria-label={`Cloud ${connectionStatus}`} className="[&>div>button]:min-h-11 [&>div>button]:min-w-11 [&>div>button]:justify-center md:[&>div>button]:min-h-8 md:[&>div>button]:min-w-8">
              <CloudConnectionNotice connectionStatus={connectionStatus} connectionError={connectionError} centrifugoUrl={centrifugoUrl} token={token} onRetry={() => window.location.reload()} directBridgeCount={directlyReachableBridgeIds.size}>
                <span role="img" aria-label={`Cloud ${connectionStatus}${selectedTransportMode === "centrifugo" ? "; selected terminal: Cloud" : ""}`} style={{ color: connectionStatus === "connected" ? "var(--text-muted)" : "var(--status-pending)" }}><NavigationIcon kind="cloud" /></span>
              </CloudConnectionNotice>
            </div>)}
        </div>
        <HeaderTooltip label="Dashboard menu" className="flex shrink-0 md:hidden">
        <button ref={navigationButtonRef} type="button" className="btn-ghost flex min-h-11 min-w-11 items-center justify-center" aria-label={showNavigation ? "Close navigation menu" : "Open navigation menu"} aria-expanded={showNavigation} aria-controls="dashboard-navigation" onClick={() => setShowNavigation(value => !value)}><NavigationIcon kind="menu" /></button>
        </HeaderTooltip>
        <nav id="dashboard-navigation" ref={navigationRef} aria-label="Dashboard actions" hidden={!isDesktop && !showNavigation}
          className={`${isDesktop || showNavigation ? "flex" : "hidden"} absolute right-2 top-full z-50 mt-1 max-h-[calc(100dvh_-_60px)] w-[min(288px,calc(100vw_-_16px))] flex-col gap-2 overflow-y-auto rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] p-3 shadow-xl md:static md:mt-0 md:w-auto md:max-h-none md:flex-row md:items-center md:overflow-visible md:rounded-none md:border-0 md:bg-transparent md:p-0 md:shadow-none`}>
          <button type="button" className="btn-ghost flex min-h-11 items-center gap-2 text-left md:hidden" aria-label="Reconnect and refresh" title="Reconnect and refresh (reload this page)" onClick={() => window.location.reload()}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M1 1v5h5" /><path d="M3.51 10a5 5 0 1 0 .49-5.38L1 6" /></svg>
            <span>Reconnect and refresh</span>
          </button>
          <HeaderTooltip label="Security: computer and browser access" className="flex"><button type="button" className="btn-ghost flex min-h-11 items-center gap-2 md:min-h-8 md:w-8 md:justify-center" style={{ padding: "4px 6px" }} aria-label="Open security" onClick={() => openSecurity()}><SecurityLockIcon state="unknown" /><span className="md:sr-only">Security</span></button></HeaderTooltip>
          {localMode && !workspaceComputers && process.env.NEXT_PUBLIC_SOLO !== "1" && <HeaderTooltip label="Open workspaces" className="flex">
            <a href="/workspace/connect" onClick={() => closeNavigation()} className="btn-ghost flex min-h-11 items-center gap-2 px-2 md:min-h-8 md:w-8 md:justify-center" aria-label="Open workspaces">
              <NavigationIcon kind="switch" /><span className="md:sr-only">Workspaces</span>
            </a>
          </HeaderTooltip>}
          <p className="text-xs text-[var(--text-muted)] md:hidden">{workspaceStatus ?? (localMode ? `This computer: ${connectionStatus}` : `Cloud: ${connectionStatus}`)} · Selected terminal: {workspacePath && selectedTransportMode === "local" ? "Workspace session" : selectedTransportMode === "local" ? "Local" : selectedTransportMode === "direct" ? "P2P" : selectedTransportMode === "centrifugo" ? "Solo hub" : selectedTransportMode === "unavailable" ? "no data connection" : "none / connecting"}{connectionError ? ` · ${connectionError}` : ""}</p>
          <CopyModeSetting clipboard={sessionClipboard} className="min-h-11 md:hidden" />
          <CopyStartDetails className="md:hidden" />
          <button type="button" className="btn-ghost min-h-11 px-2 text-left md:hidden" onClick={() => { closeNavigation(); onMap(); }}>Map view</button>
          <HeaderTooltip label="FTown on GitHub" className="hidden md:flex">          <a
          href="https://github.com/fmktech/ftown"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="View ftown on GitHub"
          style={{ color: "var(--text-faint)", display: "flex", alignItems: "center", transition: "color 0.15s" }}
          onMouseEnter={(e) => (e.currentTarget.style.color = "var(--text-primary)")}
          onMouseLeave={(e) => (e.currentTarget.style.color = "var(--text-faint)")}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/>
          </svg>
        </a></HeaderTooltip>
        {!isDesktop && workspaceComputers && onDisconnect && <button type="button" className="btn-ghost flex min-h-11 items-center gap-2 text-left" onClick={() => { closeNavigation(); onDisconnect(); }}>
          <NavigationIcon kind="switch" /><span>Return to computers</span>
        </button>}
        <div ref={userMenuRef} hidden={!isDesktop} style={{ position: "relative" }}>
          <HeaderTooltip label={`Account: ${userId}`}>
          <button
            aria-label={`Account: ${userId}`}
            onClick={() => setShowUserMenu((v) => !v)}
            style={{
              width: 24,
              height: 24,
              borderRadius: "50%",
              background: "var(--bg-hover)",
              border: "1px solid var(--border-muted)",
              color: "var(--text-primary)",
              fontSize: 10,
              fontFamily: "var(--font-mono)",
              fontWeight: 700,
              letterSpacing: "0.04em",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 0,
              lineHeight: 1,
              transition: "border-color 0.15s, color 0.15s",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = "var(--accent-dim)";
              e.currentTarget.style.color = "var(--text-primary)";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = "var(--border-muted)";
              e.currentTarget.style.color = "var(--text-muted)";
            }}
          >
            {userId.charAt(0).toUpperCase()}
          </button>
          </HeaderTooltip>
          {showUserMenu && (
            <div
              style={{
                position: "absolute",
                top: "calc(100% + 6px)",
                right: 0,
                background: "var(--bg-elevated)",
                border: "1px solid var(--border-muted)",
                borderRadius: 6,
                boxShadow: "var(--shadow-md)",
                padding: "4px 0",
                minWidth: 160,
                zIndex: 100,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div
                style={{
                  padding: "6px 12px",
                  fontSize: 11,
                  color: "var(--text-muted)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 200,
                }}
              >
                {userId}
              </div>
              <div style={{ height: 1, background: "var(--border-muted)", margin: "2px 0" }} />
              <CopyModeSetting clipboard={sessionClipboard} className="px-3 py-1.5" />
              <button type="button" className="block w-full px-3 py-1.5 text-left text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent)]" onClick={() => { setShowUserMenu(false); onMap(); }}>Map view</button>
              <button
                onClick={() => {
                  setShowUserMenu(false);
                  onDisconnect?.();
                }}
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  padding: "6px 12px",
                  fontSize: 11,
                  color: "var(--text-faint)",
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  fontFamily: "var(--font-mono)",
                  transition: "color 0.15s, background 0.15s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = "var(--status-error)";
                  e.currentTarget.style.background = "var(--bg-hover)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = "var(--text-faint)";
                  e.currentTarget.style.background = "none";
                }}
              >
                {leaveLabel}
              </button>
            </div>
          )}
        </div>

        </nav>
      </div>
    </header>
  );
}
