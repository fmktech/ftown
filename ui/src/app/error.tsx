"use client";

import { AppCrashed } from "@/components/StartGuard";

export default function ErrorPage({ error }: { error: Error }) { return <AppCrashed error={error} />; }
