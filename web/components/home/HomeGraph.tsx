"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { GraphEdges, GraphLayout, GraphTags } from "@/lib/graph";
import { WholeGraph } from "@/components/whole-graph/WholeGraph";
import styles from "./home.module.css";

// The home page's map: the whole graph as /graph draws it, set into the page
// (docs/graph-view.md). Its data is fetched once the page is up
// (/api/graph/whole), so the page's HTML stays small. A phone gets no map.

type Whole = { layout: GraphLayout | null; edges: GraphEdges | null; tags: GraphTags | null; failed: boolean };

export function HomeGraph({ emptyNote }: { emptyNote?: string | undefined }) {
  const [whole, setWhole] = useState<Whole | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/graph/whole")
      .then((r) => (r.ok ? (r.json() as Promise<Whole>) : { layout: null, edges: null, tags: null, failed: true }))
      .catch(() => ({ layout: null, edges: null, tags: null, failed: true }))
      .then((w) => live && setWhole(w));
    return () => {
      live = false;
    };
  }, []);

  const note = (text: string) => (
    <p className={styles.mapNote}>
      {text} <Link href="/graph">The graph →</Link>
    </p>
  );

  if (!whole) return <div className={styles.mapWait} aria-busy="true" />;
  if (whole.failed) return note("The graph could not be read just now.");
  if (!whole.layout || whole.layout.nodes.id.length === 0) return note(emptyNote ?? "There is no map to show yet.");
  return (
    <>
      <WholeGraph layout={whole.layout} edges={whole.edges} tags={whole.tags} embed />
      <p className={styles.mapPhone}>
        <Link href="/graph">The graph, by topic →</Link>
      </p>
    </>
  );
}
