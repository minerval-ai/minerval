import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { WholeGraph } from "@/components/whole-graph/WholeGraph";
import { TagGraph } from "@/components/whole-graph/TagGraph";
import { loadGraphTag, loadWholeGraph } from "@/lib/graph-data";
import { TAG_LIMIT } from "@/lib/graph";
import styles from "@/components/whole-graph/whole-graph.module.css";

// The whole graph (docs/graph-view.md): every node the reader may read, on
// one map placed by meaning and named by its topics, and one topic of it
// laid out (?tag=). A node opens its claim's map view (/claims/:id/map),
// which shows one claim's neighbourhood. On a phone there is no map: the
// page is browsing by topic.

export const dynamic = "force-dynamic";

type Search = Promise<{ tag?: string; limit?: string; focus?: string }>;

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  const { tag } = await searchParams;
  return {
    title: tag ? `${tag.replace(/-/g, " ")} · the graph · Minerval` : "The graph · Minerval",
    description: "The whole claim graph on one map, by topic.",
  };
}

export default async function GraphPage({ searchParams }: { searchParams: Search }) {
  const { tag, limit: limitRaw, focus } = await searchParams;
  const slug = tag?.trim();

  if (slug) {
    const limit = Math.min(1000, Math.max(1, Number(limitRaw) || TAG_LIMIT));
    const { view, failed } = await loadGraphTag(slug, limit);
    if (!view) {
      return (
        <div className="col">
          <PageHead back={{ href: "/graph", label: "the whole graph" }} title="Topic not found." />
          <p style={{ color: "var(--muted)" }}>
            {failed ? "The graph could not be read just now. Try again in a moment." : "There is no topic at this address."}
          </p>
        </div>
      );
    }
    return (
      <div className={styles.bleed}>
        <PageHead
          back={{ href: "/graph", label: "the whole graph" }}
          kicker="Topic"
          title={view.tag.name}
          meta={`${view.count.toLocaleString()} ${view.count === 1 ? "node" : "nodes"}`}
        />
        <TagGraph view={view} limit={limit} focus={focus} />
      </div>
    );
  }

  const { layout, edges, tags, failed } = await loadWholeGraph();
  return (
    <div className={styles.bleed}>
      <PageHead
        title="The graph"
        lede={
          <>
            Every node on one map, placed by what it says, and named by its topics. Open a topic to see its
            nodes and how they are joined; a node opens its own map. <Link href="/claims">Search the claims</Link>{" "}
            to find one by what it says.
          </>
        }
      />
      {layout ? (
        <WholeGraph layout={layout} edges={edges} tags={tags} />
      ) : (
        <p style={{ color: "var(--muted)", fontFamily: "var(--sans)" }}>
          {failed
            ? "The graph could not be read just now. Try again in a moment."
            : "This preview is not connected to the live graph, so there is no map to show."}
        </p>
      )}
    </div>
  );
}
