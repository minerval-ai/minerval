"use client";

import { useEffect, useRef, type ReactNode } from "react";

// A rail that sticks beside the reading column (margins.module.css). One
// taller than the window would stick with its foot out of reach, where the
// map card and the history link sit, and it cannot scroll on its own without
// clipping the glosses that open beside its words. So a tall rail sticks by
// its foot instead: it scrolls with the page until its last line is in view,
// then stays.
const TOP_REM = 4.6;
const FOOT_PX = 16;

export function StickyRail({ className, children }: { className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const top = TOP_REM * parseFloat(getComputedStyle(document.documentElement).fontSize || "16");
      const room = window.innerHeight - top - FOOT_PX;
      el.style.top = el.offsetHeight > room ? `${window.innerHeight - el.offsetHeight - FOOT_PX}px` : "";
    };
    place();
    const seen = new ResizeObserver(place);
    seen.observe(el);
    window.addEventListener("resize", place);
    return () => {
      seen.disconnect();
      window.removeEventListener("resize", place);
    };
  }, []);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
