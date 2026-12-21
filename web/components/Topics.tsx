import Link from "next/link";
import type { ClaimTag, TagRef } from "@/lib/types";

// Topic tags (#272) as they appear across the site: a chip is a link to the
// topic's own view on the graph (/graph?tag=). Tags say what a claim is ABOUT and
// nothing about whether it is true, so they are styled as navigation, never
// as a badge.

export function topicHref(slug: string): string {
  return `/graph?tag=${encodeURIComponent(slug)}`;
}

// How a tagging came to be, for the hover title on a claim page.
function provenance(t: ClaimTag): string {
  const who =
    t.source === "tagger"
      ? "attached by the tagger"
      : t.source === "cluster_seed"
        ? "seeded from the claim clusters"
        : `attached by the ${t.source}`;
  const conf = t.confidence != null ? `, confidence ${Math.round(t.confidence * 100)}%` : "";
  return `${t.description ? `${t.description} — ` : ""}${who}${conf}`;
}

export function TopicChips({
  tags, limit, withProvenance = false,
}: {
  tags: Array<TagRef | ClaimTag>;
  // Show at most this many (cards); the claim page shows all.
  limit?: number;
  withProvenance?: boolean;
}) {
  const shown = typeof limit === "number" ? tags.slice(0, limit) : tags;
  if (shown.length === 0) return null;
  return (
    <span className="topic-chips">
      {shown.map((t) => (
        <Link
          key={t.id}
          href={topicHref(t.slug)}
          className="tag topic"
          title={withProvenance && "source" in t ? provenance(t) : `Claims about ${t.name}`}
        >
          {t.name}
        </Link>
      ))}
    </span>
  );
}
