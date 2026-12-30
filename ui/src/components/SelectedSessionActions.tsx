"use client";

import type { DashboardController } from "@/hooks/dashboard/useDashboardController";
import { OverviewButton } from "./OverviewButton";
import { SessionAccountBadge } from "./SessionList";
import { SessionHeaderActions } from "./SessionHeaderActions";

/** The icons for the open agent. */
export function SelectedSessionActions({ c }: { c: DashboardController }) {
  const { selectedSession, sessionActionProps, overviewOffer } = c;
  return selectedSession && sessionActionProps ? <div className="flex items-center gap-2">{overviewOffer && <OverviewButton offer={overviewOffer} />}<SessionAccountBadge account={selectedSession.account} /><SessionHeaderActions {...sessionActionProps} /></div> : null;
}
