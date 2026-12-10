import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { WholeGraph } from "@/components/whole-graph/WholeGraph";
import { TagGraph } from "@/components/whole-graph/TagGraph";
import { ReadingAt } from "@/components/whole-graph/ReadingAt";
import { labelColour } from "@/components/work/ui";
import { loadGraphTag, loadWholeGraph } from "@/lib/graph-data";
import { TAG_LIMIT, graphHref, type GraphLabel } from "@/lib/graph";
import { layersOf } from "@/lib/label-layers";
import { loadStanding } from "@/lib/standing";
import styles from "@/components/whole-graph/whole-graph.module.css";

// The whole graph (docs/graph-view.md): every node the reader may read, on
// one map placed by meaning and named by its topics, and one topic of it
// laid out (?tag=). A node opens its claim's map view (/claims/:id/map),
// which shows one claim's neighbourhood. On a phone there is no map: the
// page is browsing by topic.
//
// Inside a deployment the map may be read at one label (?at=): what that
// label's readers read, its own nodes drawn as squares and the nodes below
// that it judges ringed, the rest in grey.

export const dynamic = "force-dynamic";

type Search = Promise<{ tag?: string; limit?: string; focus?: string; at?: string }>;

/** Each label's colour, as every page of the deployment draws it. */
async function coloursOf(labels: GraphLabel[]): Promise<Record<string, string>> {
  const standing = await loadStanding();
  const layers = layersOf(standing.state === "signed_in" ? standing.mine : null);
  return Object.fromEntries(labels.map((l) => [l.name, labelColour(l.name, layers)]));
}

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  const { tag } = await searchParams;
  return {
    title: tag ? `${tag.replace(/-/g, " ")} · the graph · Minerval` : "The graph · Minerval",
    description: "The whole claim graph on one map, by topic.",
  };
}

export default async function GraphPage({ searchParams }: { searchParams: Search }) {
  const { tag, limit: limitRaw, focus, at: atRaw } = await searchParams;
  const slug = tag?.trim();
  const at = atRaw?.trim() || null;
  const back = { href: graphHref(at), label: at ? `the whole graph at ${at}` : "the whole graph" };

  if (slug) {
    const limit = Math.min(1000, Math.max(1, Number(limitRaw) || TAG_LIMIT));
    const { view, failed } = await loadGraphTag(slug, limit, at);
    if (!view) {
      return (
        <div className="col">
          <PageHead back={back} title="Topic not found." />
          <p style={{ color: "var(--muted)" }}>
            {failed
              ? "The graph could not be read just now. Try again in a moment."
              : at
                ? `There is no topic at this address that you read at ${at}.`
                : "There is no topic at this address."}
          </p>
        </div>
      );
    }
    const colour = at ? (await coloursOf([{ name: at, nodes: 0 }]))[at] : undefined;
    return (
      <div className={styles.bleed}>
        <PageHead
          back={back}
          kicker={at ? `Topic, read at ${at}` : "Topic"}
          title={view.tag.name}
          meta={`${view.count.toLocaleString()} ${view.count === 1 ? "node" : "nodes"}${
            at && view.own !== undefined ? ` · ${view.own.toLocaleString()} ${at}'s own` : ""
          }`}
        />
        <TagGraph view={view} limit={limit} focus={focus} at={at} atColour={colour} />
      </div>
    );
  }

  const { layout, edges, tags, failed } = await loadWholeGraph(at);
  const labels = layout?.labels ?? [];
  const colours = labels.length > 1 ? await coloursOf(labels) : {};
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
      {labels.length > 1 && <ReadingAt labels={labels} at={layout?.at ?? null} colours={colours} />}
      {layout ? (
        <WholeGraph layout={layout} edges={edges} tags={tags} atColour={layout.at ? colours[layout.at] : undefined} />
      ) : (
        <p style={{ color: "var(--muted)", fontFamily: "var(--sans)" }}>
          {failed ? (
            "The graph could not be read just now. Try again in a moment."
          ) : at ? (
            <>
              No node you read is at a label called “{at}”. <Link href="/graph">Read the whole graph</Link>.
            </>
          ) : (
            "This preview is not connected to the live graph, so there is no map to show."
          )}
        </p>
      )}
    </div>
  );
}
