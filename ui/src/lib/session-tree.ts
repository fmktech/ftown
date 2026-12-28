import type { Session } from "@/types";

export interface SessionTreeNode {
  session: Session;
  children: SessionTreeNode[];
}

export interface FlatSessionRow {
  session: Session;
  depth: number;
  hasChildren: boolean;
  descendantCount: number;
}

/**
 * Build a parent→child forest from a pre-sorted list of sessions.
 *
 * A session nests under another only when its parentSessionId points to another
 * session present in the account-wide list.
 * Sessions with a missing, self-referential, or out-of-list parent become roots.
 * Ancestor cycles (A→B→A) are detected via a per-node walk and demoted to roots
 * so no node is lost and traversal can never loop. Sibling order mirrors the
 * incoming order because we iterate the list once in place.
 */
export function buildSessionTree(orderedSessions: Session[]): SessionTreeNode[] {
  const byId = new Map<string, Session>();
  const nodeById = new Map<string, SessionTreeNode>();
  for (const s of orderedSessions) {
    byId.set(s.id, s);
    nodeById.set(s.id, { session: s, children: [] });
  }

  const hasAncestorCycle = (startId: string): boolean => {
    const seen = new Set<string>();
    let current: string | undefined = startId;
    while (current !== undefined) {
      if (seen.has(current)) return true;
      seen.add(current);
      const row = byId.get(current);
      const parent = row?.parentSessionId && byId.get(row.parentSessionId);
      current = parent && (!row?.parentBridgeId || row.parentBridgeId === parent.bridgeId) ? parent.id : undefined;
    }
    return false;
  };

  const roots: SessionTreeNode[] = [];
  for (const s of orderedSessions) {
    const node = nodeById.get(s.id);
    if (node === undefined) continue;
    const parentId = s.parentSessionId;
    const parentNode =
      parentId !== undefined && parentId !== s.id ? nodeById.get(parentId) : undefined;
    if (parentNode !== undefined && (!s.parentBridgeId || s.parentBridgeId === parentNode.session.bridgeId) && !hasAncestorCycle(s.id)) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function countTreeDescendants(node: SessionTreeNode): number {
  let total = 0;
  for (const child of node.children) {
    total += 1 + countTreeDescendants(child);
  }
  return total;
}

/** Depth-first flatten that skips the subtree of any collapsed parent. */
export function flattenSessionTree(
  roots: SessionTreeNode[],
  collapsedSessions: Set<string>,
): FlatSessionRow[] {
  const rows: FlatSessionRow[] = [];
  const walk = (nodes: SessionTreeNode[], depth: number): void => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      rows.push({
        session: node.session,
        depth,
        hasChildren,
        descendantCount: hasChildren ? countTreeDescendants(node) : 0,
      });
      if (hasChildren && !collapsedSessions.has(node.session.id)) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(roots, 0);
  return rows;
}

/** All sessions of a subtree, children before their parent. */
export function treeMembers(node: SessionTreeNode): Session[] {
  return [...node.children.flatMap(treeMembers), node.session];
}
