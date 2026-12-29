"use client";

import { useEffect } from "react";
import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { managementSoon } from "@/lib/management-loader";
import { BridgeUpdatesDialog } from "./BridgeUpdatesDialog";
import { BridgesDialog } from "./BridgesDialog";
import { InstructionsDialog } from "./InstructionsDialog";
import { Later } from "./Later";
import { NewSessionModal } from "./NewSessionModal";
import { SecurityPanel } from "./SecurityPanel";
import { SessionConfirmDialog } from "./SessionConfirmDialog";
import { SessionJump } from "./SessionJump";
import { computerName } from "@/lib/computer-name";

const NOBODY_OPENED_MS = 1_000;

/** Every dialog of the page. They belong to no view, so each view can open them. */
export function DashboardDialogs({ c }: { c: DashboardController }) {
  const {
    accountId, activeBridgeIds, bridgeIdentities, bridges, canReply, commandReadyIds, confirmLive, confirmOpen, confirmTarget, confirming, connectionStatus,
    currentComputerIds, directlyReachableBridgeIds, executeSecurity, handleCreateSession, handleCreateSessionOnBridge, handleRemoveSession,
    handleSelectSession, hasBridges, inboxOpen, instructionBridge, jumpIds, listing, modelRoutingBridgeId, offlineBridges, onConnectWorkspaceBridge, openBoard, openSecurity,
    peerLastSeen, peerRoutes, projectBridges, projectDirectory, projectOf, projectSessions, readyBridges, resourcesByBridge, rpc, 
    securityBridgeId, securityBridges, securityRuntime, selectedSessionId, sessionActivity, sessionDefaults, sessions, setConfirming, setInboxOpen, setInstructionBridge,
    setLaunchTicket, setModelRoutingBridgeId, setOpenBoard, setSessionDefaults, setShowBridges, setShowNewSession, setShowSecurity, setShowSkills, setUpdateBridgeId,
    showBridges, showNewSession, showSecurity, showSkills, stopSession, updateBridgeId, updates, upgradedBridges, workspaceById, workspaceComputers,
    workspaceDeviceActions, workspaceEndpointId, workspaceRoster,
  } = c;
  // With an agent open its terminal comes first, and says itself when it is drawn. The page opens one only after its list has come.
  const free = commandReadyIds.size > 0 && listing !== "waiting" && !selectedSessionId;
  useEffect(() => { if (free) { const timer = setTimeout(managementSoon, NOBODY_OPENED_MS); return () => clearTimeout(timer); } }, [free]);
  return <>
    {showBridges && <BridgesDialog computers={securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => {
      const workspaceComputer = workspaceById?.get(b.bridgeId);
      const gateway = peerRoutes.get(b.bridgeId)?.gateway;
      return {
        id: b.bridgeId, number: bridgeIdentities.get(b.bridgeId)?.number, label: workspaceComputer?.label || bridgeIdentities.get(b.bridgeId)?.name || b.label || b.bridgeId,
        connection: commandReadyIds.has(b.bridgeId) ? "ready" : b.security.status, update: updates.get(b.bridgeId),
        via: gateway && (bridgeIdentities.get(gateway)?.name || gateway), lastSeen: peerLastSeen?.get(b.bridgeId),
        workspaceComputer,
        online: workspaceComputer ? workspaceComputer.online || null : directlyReachableBridgeIds.has(b.bridgeId) || gateway ? true : connectionStatus === "connected" ? activeBridgeIds.has(b.bridgeId) : null,
        ready: commandReadyIds.has(b.bridgeId),
        noDataConnection: !!accountId && activeBridgeIds.has(b.bridgeId) && !directlyReachableBridgeIds.has(b.bridgeId) && !commandReadyIds.has(b.bridgeId),
      };
    })} resources={resourcesByBridge} close={() => setShowBridges(false)}
      sessions={projectSessions} activity={sessionActivity} openSession={id => { setShowBridges(false); handleSelectSession(id); }}
      connect={onConnectWorkspaceBridge}
      create={id => { setShowBridges(false); handleCreateSessionOnBridge(id); }}
      skills={() => setShowSkills(true)} instructions={setInstructionBridge} updates={setUpdateBridgeId} security={openSecurity}
      routing={setModelRoutingBridgeId} />}
    <SecurityPanel open={showSecurity} onClose={() => setShowSecurity(false)} bridges={securityBridges}
      currentEndpointId={securityRuntime?.identity.endpoint.id ?? null} currentComputerIds={currentComputerIds} execute={executeSecurity}
      initialBridgeId={securityBridgeId} workspaceDeviceActions={workspaceDeviceActions}
      workspaceAccess={workspaceRoster && workspaceComputers && workspaceEndpointId ? { roster: workspaceRoster, computers: workspaceComputers, currentEndpointId: workspaceEndpointId } : undefined} />
    {showSkills && <Later name="Skills" close={() => setShowSkills(false)}>{({ SkillsPage }) => <SkillsPage send={rpc.sendCommand} close={() => setShowSkills(false)}
      computers={securityBridges.filter(b => workspaceById?.has(b.bridgeId) || b.security.status !== "revoked").map(b => ({ id: b.bridgeId, ready: commandReadyIds.has(b.bridgeId), control: canReply(b.bridgeId),
        name: workspaceById?.get(b.bridgeId)?.label || bridgeIdentities.get(b.bridgeId)?.name || b.label || b.bridgeId, version: updates.get(b.bridgeId)?.status?.currentVersion }))} />}</Later>}
    {instructionBridge && <InstructionsDialog bridgeId={instructionBridge} name={bridgeIdentities.get(instructionBridge)?.name || instructionBridge}
      send={rpc.sendCommand} close={() => setInstructionBridge(null)} />}
    {updateBridgeId && <BridgeUpdatesDialog open name={computerName(updateBridgeId, bridgeIdentities, bridges)}
      view={updates.get(updateBridgeId)} onClose={() => setUpdateBridgeId(null)} onCheck={() => void updates.check(updateBridgeId, true)} onUpdate={() => void updates.update(updateBridgeId)} />}
    {modelRoutingBridgeId && <Later name="Model routing" close={() => setModelRoutingBridgeId(null)}>{({ ModelRoutingDialog }) => <ModelRoutingDialog open bridgeId={modelRoutingBridgeId} name={computerName(modelRoutingBridgeId, bridgeIdentities, bridges)}
      send={rpc.sendCommand} onClose={() => setModelRoutingBridgeId(null)} />}</Later>}
    {confirming && confirmTarget && confirmOpen && <SessionConfirmDialog key={`${confirming.action}:${confirming.sessionId}`} action={confirming.action} sessionId={confirmTarget.id}
      name={confirmTarget.name || confirmTarget.prompt?.slice(0, 36) || "Session"} running={confirmLive}
      working={["thinking", "tool_use"].includes(sessionActivity.get(confirmTarget.id)?.activity ?? "")}
      offlineComputer={offlineBridges.has(confirmTarget.bridgeId) ? bridgeIdentities.get(confirmTarget.bridgeId)?.name || confirmTarget.bridgeId : undefined}
      onConfirm={() => (confirming.action === "stop" ? stopSession : handleRemoveSession)(confirmTarget.id)} onClose={() => setConfirming(null)} />}
    <SessionJump sessions={projectSessions} activity={sessionActivity} offlineBridges={offlineBridges} selectedSessionId={openBoard || inboxOpen ? null : selectedSessionId}
      waitingIds={jumpIds}
      projects={projectDirectory.projects} projectOf={projectOf} computerOf={session => bridgeIdentities.get(session.bridgeId)?.name || session.bridgeId}
      canBeside={c.canBeside} onSelect={(id, beside) => handleSelectSession(id, beside, side => { side.focusAfterMove(); side.scheduleTerminalRenderAdjustment(); })}
      onNewSession={hasBridges ? () => setShowNewSession(true) : undefined}
      onOpenInbox={() => { setOpenBoard(null); setInboxOpen(true); }}
      onOpenBoard={id => { setInboxOpen(false); setOpenBoard(projectDirectory.projects.find(project => project.id === id) ?? null); }} />
    <NewSessionModal
      isOpen={showNewSession}
      onClose={() => { setShowNewSession(false); setSessionDefaults(undefined); setLaunchTicket(null); }}
      onSubmit={handleCreateSession}
      bridges={readyBridges} upgradedBridges={upgradedBridges}
      hostedProjects={projectDirectory.projects.map(p => p.name)} createProjectBoard={projectDirectory.ensureForSession}
      projectBridges={projectBridges}
      resourcesByBridge={resourcesByBridge}
      sessions={sessions}
      defaults={sessionDefaults}
      sendCommand={rpc.sendCommand}
    />
  </>;
}
