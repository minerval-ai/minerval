"use client";

import Link from "next/link";
import { useId, useMemo, useState } from "react";

// The reading bar (docs/published-pages.md, "A publisher's layer"): which
// layer the page is read at. On the public graph it is shown only once a
// reader has chosen a publisher's layer, with the way back to the public
// graph alone. Its picker searches the layers, so it holds any number.

export interface LayerChoice {
  account_id: string;
  name: string;
}

function hrefWith(path: string, params: Record<string, string>, at: string | null): string {
  const q = new URLSearchParams(params);
  q.delete("at");
  if (at) q.set("at", at);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

export function ReadingBar({
  current,
  layers,
  path,
  params = {},
}: {
  current: LayerChoice;
  layers: LayerChoice[];
  /** The page the bar is on, and the query it keeps when the layer changes. */
  path: string;
  params?: Record<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const listId = useId();
  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return layers.filter((l) => l.account_id !== current.account_id && (!t || l.name.toLowerCase().includes(t))).slice(0, 12);
  }, [q, layers, current.account_id]);

  return (
    <div className="reading-bar" role="region" aria-label="Reading at">
      <span className="reading-head">Reading at</span>
      <span className="layer-name">
        <span className="layer-sq" aria-hidden />
        <Link href={`/published/graph/${current.account_id}`}>{current.name}</Link>
      </span>
      <span>over the public graph</span>
      {layers.length > 1 && (
        <button type="button" className="linklike" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
          Another published graph
        </button>
      )}
      <Link className="reading-back" href={hrefWith(path, params, null)}>
        Public graph only ×
      </Link>
      {open && (
        <div id={listId} style={{ flexBasis: "100%" }}>
          <input
            type="search"
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search published graphs"
            aria-label="Search published graphs"
            style={{ font: "inherit", padding: ".2rem .4rem", width: "min(22rem, 100%)", margin: "0 0 .4rem" }}
          />
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: ".25rem" }}>
            {matches.map((l) => (
              <li key={l.account_id}>
                <Link className="layer-name" href={hrefWith(path, params, l.account_id)}>
                  <span className="layer-sq" aria-hidden />
                  {l.name}
                </Link>
              </li>
            ))}
            {matches.length === 0 && <li style={{ color: "var(--muted)" }}>No published graph by that name.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
