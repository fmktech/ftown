"use client";

import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { SessionAccountBadge } from "./SessionList";
import { SessionHeaderActions } from "./SessionHeaderActions";

/** The icons for the open agent. */
export function SelectedSessionActions({ c }: { c: DashboardController }) {
  const { selectedSession, sessionActionProps } = c;
  return selectedSession && sessionActionProps ? <><SessionAccountBadge account={selectedSession.account} /><SessionHeaderActions {...sessionActionProps} /></> : null;
}
