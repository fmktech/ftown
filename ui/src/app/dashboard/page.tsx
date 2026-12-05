import { redirect } from "next/navigation";

export default async function DashboardBookmark({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (process.env.NEXT_PUBLIC_SOLO === "1") redirect("/local");
  const query = await searchParams;
  const target = new URLSearchParams();
  for (const key of ["session", "attention"]) {
    const value = query[key];
    if (typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value)) target.set(key, value);
  }
  redirect(target.size ? `/workspace/connect?${target}` : "/workspace/connect");
}
