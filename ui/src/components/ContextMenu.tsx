"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { safeArea } from "@/lib/safe-area";

/** What the menus share: where they stand, and when they close. */

export const menuButtonStyle = {
  display: "block" as const,
  width: "100%",
  textAlign: "left" as const,
  padding: "6px 12px",
  background: "transparent",
  border: "none",
  cursor: "pointer",
  fontSize: 14,
};

export const contextMenuPanelStyle = {
  position: "fixed" as const,
  zIndex: 9999,
  background: "var(--bg-surface)",
  border: "3px solid var(--m2-border)",
  borderRadius: "var(--radius-md)",
  padding: "4px 0",
  minWidth: 120,
  boxShadow: "0 5px 0 var(--m2-shadow)",
  fontSize: 14,
};

export function useDismissContextMenu(onClose: () => void, menuRef: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    function handleClickOutside(e: MouseEvent | TouchEvent): void {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    }
    function handleKeyDown(e: KeyboardEvent): void {
      if (e.key === "Escape") onClose();
    }
    function handleScroll(event: Event): void {
      // A menu that is higher than the screen scrolls itself.
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    }

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("touchstart", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    // A scroll that was already under way when the menu opened (the list settling after a section expanded, or the row being
    // brought into view for the very click that opened it) reports its event on the next frame. That event is not the user
    // scrolling away from the menu, so scrolls only dismiss from the frame after the one the menu opened in.
    const armed = requestAnimationFrame(() => window.addEventListener("scroll", handleScroll, true));
    return () => {
      cancelAnimationFrame(armed);
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("touchstart", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [onClose, menuRef]);
}

// Keep a context menu fully on screen: measure it after mount and clamp the
// desired (x, y) into the viewport with a small margin. Without this, menus
// opened on rows near the bottom of the list render partly off-screen.
export function useClampedMenuPosition(
  x: number,
  y: number,
  menuRef: React.RefObject<HTMLDivElement | null>,
): { top: number; left: number } {
  const [pos, setPos] = useState({ top: y, left: x });
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8, safe = safeArea();
    const maxLeft = window.innerWidth - safe.right - rect.width - margin;
    const maxTop = window.innerHeight - safe.bottom - rect.height - margin;
    setPos({
      top: Math.max(safe.top + margin, Math.min(y, maxTop)),
      left: Math.max(safe.left + margin, Math.min(x, maxLeft)),
    });
  }, [x, y, menuRef]);
  return pos;
}
