import Link from "next/link";
import type { GraphLabel } from "@/lib/graph";
import { graphHref } from "@/lib/graph";
import styles from "./whole-graph.module.css";

// The "Reading at" bar (docs/graph-view.md, "Reading at a label"): the
// labels the reader may read the map at, each in its colour. Shown where
// the reader reads nodes at more than one label; on the public graph there
// is one, and no bar.

export function ReadingAt({
  labels,
  at,
  colours,
  names = {},
}: {
  labels: GraphLabel[];
  at: string | null;
  colours: Record<string, string>;
  /** What a private graph's label is called; a label not here is called its own name. Its graph's page opens on the list, so its link asks for the map. */
  names?: Record<string, string>;
}) {
  return (
    <nav className={styles.readingAt} aria-label="Reading at">
      <span className={styles.readingAtHead}>Reading at</span>
      <Link href={graphHref(null)} className={at === null ? styles.readingAtOn : undefined} aria-current={at === null ? "page" : undefined}>
        everything you read
      </Link>
      {labels.map((l) => (
        <Link
          key={l.name}
          href={names[l.name] ? `${graphHref(l.name)}&view=map` : graphHref(l.name)}
          className={at === l.name ? styles.readingAtOn : undefined}
          aria-current={at === l.name ? "page" : undefined}
        >
          <span className={styles.labelSquare} style={{ background: colours[l.name] }} aria-hidden />
          {names[l.name] ?? l.name}
          <span className={styles.railCount}>{l.nodes.toLocaleString()}</span>
        </Link>
      ))}
    </nav>
  );
}
