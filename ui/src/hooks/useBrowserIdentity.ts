"use client";

import { useEffect, useState } from "react";
import type { ApprovedBridge, EndpointIdentity } from "@security/protocol";
import { loadBrowserIdentity, readPinnedBridges } from "@/lib/browser-identity";

function errorCode(error: unknown, fallback: string): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : fallback;
}

export type BrowserIdentityState = { status: "checking"; identity: null; bridges: ApprovedBridge[]; code: null }
  | { status: "ready"; identity: EndpointIdentity; bridges: ApprovedBridge[]; code: null }
  | { status: "error"; identity: null; bridges: ApprovedBridge[]; code: string };

export function useBrowserIdentity(ownerId: string | null): BrowserIdentityState {
  const [state, setState] = useState<BrowserIdentityState>({ status: "checking", identity: null, bridges: [], code: null });
  const solo = ownerId?.startsWith("solo:") ?? false;
  useEffect(() => {
    let active = true;
    setState({ status: "checking", identity: null, bridges: [], code: null });
    if (!ownerId) return;
    if (!solo) { setState({ status: "error", identity: null, bridges: [], code: "wrong_context" }); return; }
    void Promise.all([loadBrowserIdentity(ownerId), readPinnedBridges(ownerId)]).then(([identity, bridges]) => {
      if (active) setState({ status: "ready", identity, bridges, code: null });
    }).catch((error: unknown) => {
      if (active) setState({ status: "error", identity: null, bridges: [], code: errorCode(error, "storage_unavailable") });
    });
    return () => { active = false; };
  }, [ownerId, solo]);
  return state;
}
