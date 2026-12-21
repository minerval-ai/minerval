"use client";

import { useState } from "react";

/** Opens or closes every element's detail in the structure it is given by id. */
export function ExpandAll({ within, className }: { within: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      className={className}
      aria-pressed={open}
      onClick={() => {
        const next = !open;
        document.querySelectorAll<HTMLDetailsElement>(`#${within} details`).forEach((d) => {
          d.open = next;
        });
        setOpen(next);
      }}
    >
      {open ? "Collapse all" : "Expand all"}
    </button>
  );
}
