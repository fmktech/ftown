"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { loadManagement, managementHere, type Management } from "@/lib/management-loader";

/** The parts that load after the first terminal. Nearly always they are here already. `wanted`: somebody looks at the place of one. */
export function useManagement(wanted = true): { parts: Management | undefined; failed: boolean; again: () => void } {
  const [come, setCome] = useState<Management>(), parts = come ?? managementHere(), [failed, setFailed] = useState(false), alive = useRef(false);
  const again = useCallback(() => {
    setFailed(false);
    loadManagement().then(file => { if (alive.current) setCome(file); }, () => { if (alive.current) setFailed(true); });
  }, []);
  const missing = wanted && !parts;
  useEffect(() => {
    if (!missing) return;
    alive.current = true; again();
    window.addEventListener("online", again);
    return () => { alive.current = false; window.removeEventListener("online", again); };
  }, [missing, again]);
  return { parts, failed, again };
}
