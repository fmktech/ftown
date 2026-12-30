"use client";

import { AppCrashed } from "@/components/StartGuard";

/** Replaces the whole page, so the script in it is the one that is already running. */
export default function GlobalError({ error }: { error: Error }) {
  return <html lang="en" suppressHydrationWarning><body><AppCrashed error={error} /></body></html>;
}
