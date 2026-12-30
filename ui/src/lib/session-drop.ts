import type { Session } from "@/types";

export interface DraggedSession {
  id: string;
  bridgeId: string;
  hasChildren?: boolean;
  parentSessionId?: string;
}

export type SessionDropZone = "above" | "inside" | "below";
type EdgeDropZone = Exclude<SessionDropZone, "inside">;

export type SessionDropTarget =
  | {
      kind: "session";
      id: string;
      bridgeId: string;
      parentSessionId?: string;
      zone: SessionDropZone;
    }
  | {
      kind: "bridge";
      bridgeId: string;
    };

export type SessionDropAction =
  | {
      type: "set-parent";
      sessionId: string;
      parentSessionId: string | null;
    }
  | {
      type: "reorder";
      sessionId: string;
      targetSessionId: string;
      zone: EdgeDropZone;
      parentSessionId: string | null;
    };

export function getSessionDropZone(offsetY: number, height: number): SessionDropZone {
  if (offsetY < height / 3) return "above";
  if (offsetY > (height * 2) / 3) return "below";
  return "inside";
}

export function resolveSessionDrop(
  dragged: DraggedSession,
  target: SessionDropTarget,
): SessionDropAction | null {
  if (dragged.bridgeId !== target.bridgeId && (target.kind === "bridge" || target.zone !== "inside")) return null;
  if (target.kind === "bridge") {
    return {
      type: "set-parent",
      sessionId: dragged.id,
      parentSessionId: null,
    };
  }
  if (dragged.id === target.id) return null;
  if (target.zone === "inside" && (dragged.hasChildren || target.parentSessionId)) return null;
  if (target.zone !== "inside") {
    if (dragged.hasChildren && dragged.parentSessionId !== target.parentSessionId) return null;
    return {
      type: "reorder",
      sessionId: dragged.id,
      targetSessionId: target.id,
      zone: target.zone,
      parentSessionId: target.parentSessionId ?? null,
    };
  }
  return {
    type: "set-parent",
    sessionId: dragged.id,
    parentSessionId: target.id,
  };
}

type Movable = Pick<Session, "id" | "bridgeId" | "parentSessionId" | "lastKnownOnly">;
/** Who can become the manager of an agent, by the rules for dropping it onto another one; and whether it can be without one. */
export function managersFor<T extends Movable>(agent: Movable, sessions: readonly T[], away: (bridgeId: string) => boolean): { managers: T[]; free: boolean } {
  const still = (session: Movable) => !session.lastKnownOnly && !away(session.bridgeId);
  if (!still(agent)) return { managers: [], free: false };
  const dragged = { id: agent.id, bridgeId: agent.bridgeId, parentSessionId: agent.parentSessionId, hasChildren: sessions.some(session => session.parentSessionId === agent.id) };
  return { free: !!agent.parentSessionId, managers: sessions.filter(session => still(session) && session.id !== agent.parentSessionId
    && resolveSessionDrop(dragged, { kind: "session", id: session.id, bridgeId: session.bridgeId, parentSessionId: session.parentSessionId, zone: "inside" }) !== null) };
}
