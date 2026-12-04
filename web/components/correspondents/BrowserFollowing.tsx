"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { browserFollows } from "@/lib/correspondents";

// Signed out, follows are kept in this browser (#1281). This puts them in the
// page's address so the server can list their outputs, and keeps the address
// in step when the reader follows or unfollows.
export function BrowserFollowing({ ids }: { ids: string[] }) {
  const router = useRouter();
  useEffect(() => {
    const sync = () => {
      const kept = browserFollows();
      if (kept.join(",") === ids.join(",")) return;
      router.replace(kept.length > 0 ? `/correspondents?tab=following&ids=${kept.join(",")}` : "/correspondents?tab=following");
    };
    sync();
    window.addEventListener("minerval:follows", sync);
    return () => window.removeEventListener("minerval:follows", sync);
  }, [ids, router]);
  return null;
}
