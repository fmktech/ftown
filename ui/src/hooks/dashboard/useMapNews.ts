import { useCallback, useEffect, useState } from "react";
import { mapNews, newsSeen } from "@/lib/map-loader";

/** The line about the first page, as long as this load shows it. `seen`: nothing covers its place. It counts only when somebody could read it. */
export function useMapNews(account: string, kind: "first" | "left", seen: boolean): { news: boolean; close: () => void } {
  const [news, setNews] = useState(() => mapNews(account) === kind), close = useCallback(() => setNews(false), []);
  useEffect(() => {
    if (!news || !seen) return;
    const look = () => { if (!document.hidden) newsSeen(); };
    look(); document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, [news, seen]);
  return { news: news && seen, close };
}
