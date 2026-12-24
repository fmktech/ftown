"use client";

import { useEffect, useState } from "react";
import { formatAge, lastActivityAge, type LastActivity } from "@/lib/last-activity";

/** Time since the agent last did something. Renders nothing when that is not known. */
export function LastActivityAge({ activity }: { activity?: LastActivity }) {
  const [now, setNow] = useState(() => Date.now());
  const known = activity !== undefined;
  useEffect(() => {
    if (!known) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 30_000);
    return () => clearInterval(timer);
  }, [known, activity]);
  const age = lastActivityAge(activity?.at, activity?.offset, now);
  if (age === null) return null;
  const text = formatAge(age);
  const spoken = text === "now" ? "Last active just now" : `Last active ${text} ago`;
  return <span role="img" aria-label={spoken} title={`Last active ${new Date(now - age).toLocaleString()}`}
    className="tabular-nums text-[var(--text-faint)]">{text}</span>;
}
