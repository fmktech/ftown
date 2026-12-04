"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

export function ServiceWorkerRegister() {
  const workspace = usePathname() === "/workspace/connect";
  useEffect(() => {
    if (workspace) return;
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // SW registration failed silently
      });
    }
  }, [workspace]);

  return null;
}
