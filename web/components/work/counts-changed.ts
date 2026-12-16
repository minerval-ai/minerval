import { useEffect, useRef } from "react";

// The sidebar reads its counts (app/api/work/counts) when the page changes.
// A decision made in a form leaves the page where it is, so the form says it
// was answered and the sidebar reads the counts again (components/work/Sidebar.tsx).

export const COUNTS_CHANGED = "minerval:work-counts-changed";

/** Tells the sidebar to read its counts again each time a form's action answers. */
export function useCountsAfter(state: unknown): void {
  const first = useRef(state);
  useEffect(() => {
    if (state === first.current) return;
    window.dispatchEvent(new Event(COUNTS_CHANGED));
  }, [state]);
}
