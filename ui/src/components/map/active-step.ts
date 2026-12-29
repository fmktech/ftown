import { lastActivityAge, type LastActivity } from "@/lib/last-activity";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** When an agent last did something, in coarse steps, so that its tile is seldom drawn again. Nothing below five minutes, or when it is not known. */
export function activeStep(activity: LastActivity | undefined, now: number): string | undefined {
  const age = lastActivityAge(activity?.at, activity?.offset, now);
  if (age === null || age < 5 * MINUTE) return undefined;
  if (age < HOUR) return `${[30, 15, 5].find(step => age >= step * MINUTE)} min ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)} h ago`;
  const days = Math.floor(age / DAY);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}
