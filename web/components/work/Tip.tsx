"use client";

import { useEffect, useRef, useState } from "react";

// An explanation behind a small "i", shown at once on hover, on focus from
// the keyboard, and on a tap, and hidden again on leaving, a tap elsewhere,
// Escape or a scroll. The browser's own title tooltip came late and often not
// at all. The bubble is placed against the window, so a table that scrolls
// sideways does not cut it off, and kept inside the window's width.

const HALF = 160;

export function Tip({ children }: { children: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [at, setAt] = useState<{ x: number; y: number; below: boolean } | null>(null);

  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const below = r.top < 140;
    const x = Math.min(Math.max(r.left + r.width / 2, HALF + 8), window.innerWidth - HALF - 8);
    setAt({ x, y: below ? r.bottom + 6 : r.top - 6, below });
  };
  const hide = () => setAt(null);

  useEffect(() => {
    if (!at) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && hide();
    window.addEventListener("scroll", hide, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [at]);

  return (
    <span
      ref={ref}
      className="w-tip"
      tabIndex={0}
      role="button"
      aria-label={children}
      aria-expanded={at !== null}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onClick={(e) => {
        // Inside a label, a tap on the "i" would also tick the box beside it.
        // A tap opens it (a mouse has already opened it on the way in); leaving, a tap elsewhere or Escape closes it.
        e.preventDefault();
        e.stopPropagation();
        show();
      }}
    >
      i
      {at && (
        <span
          role="tooltip"
          className="w-tip-pop"
          style={{ left: at.x, top: at.y, transform: at.below ? "translate(-50%, 0)" : "translate(-50%, -100%)" }}
        >
          {children}
        </span>
      )}
    </span>
  );
}
