"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { loadManagement, managementHere } from "@/lib/management-loader";

/** A part that loads after the first terminal. Nearly always it is here already. `wanted`: somebody looks at its place. */
export function useLatePart<T extends object>(load: () => Promise<T>, here: () => T | undefined, wanted = true): { parts: T | undefined; failed: boolean; again: () => void } {
  const [come, setCome] = useState<T>(), parts = come ?? here(), [failed, setFailed] = useState(false), alive = useRef(false);
  const again = useCallback(() => {
    setFailed(false);
    load().then(file => { if (alive.current) setCome(file); }, () => { if (alive.current) setFailed(true); });
  }, [load]);
  const missing = wanted && !parts;
  useEffect(() => {
    if (!missing) return;
    alive.current = true; again();
    window.addEventListener("online", again);
    return () => { alive.current = false; window.removeEventListener("online", again); };
  }, [missing, again]);
  return { parts, failed, again };
}
export const useManagement = (wanted?: boolean) => useLatePart(loadManagement, managementHere, wanted);
