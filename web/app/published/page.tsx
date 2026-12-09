import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { apiConfigured } from "@/lib/api";
import { loadPublishedIndex, loadPublishedLayers } from "@/lib/data";
import { day, stateWords, type PublishedPageSummary } from "@/lib/published";
import { claimsAt, type PublishedLayerSummary } from "@/lib/published-layers";
import { JudgmentWord, LayerName } from "@/components/published/LayerBits";

// Published graphs (docs/published-pages.md, "A publisher's layer"): one card
// per publisher, the graph its published pages make. "Recent" is every page
// another graph has published here, newest first, whoever published it. Each
// page is its publisher's own record, public whether or not the public graph
// holds its node or admits it, and each says so.

export const metadata: Metadata = {
  title: "Published graphs · Minerval",
  description:
    "What organizations published from their own graphs, on evidence that is not public. Each judgment is its publisher's, not the public graph's.",
};

const VIEWS = [
  { key: "graphs", label: "Published graphs" },
  { key: "recent", label: "Recent pages" },
] as const;

export const dynamic = "force-dynamic";

const FILTERS = [
  { key: "all", label: "All", onANode: undefined },
  { key: "on", label: "Of claims the public graph holds", onANode: true },
  { key: "off", label: "Of nodes it does not hold", onANode: false },
] as const;

function standing(p: PublishedPageSummary): string {
  if (!(p.on_a_public_node ?? p.node_id !== null)) return "The public graph does not hold this node; submitted to no node.";
  switch (p.on_the_node.review) {
    case "admitted":
      return p.on_the_node.on_the_nodes_page ? "Among the sources of the public graph's claim." : "Admitted to the public graph's claim, and since taken off its sources.";
    case "not admitted":
      return "Submitted to the public graph's claim and not admitted there.";
    default:
      return "Submitted to the public graph's claim, waiting for review.";
  }
}

function LayerCard({ layer }: { layer: PublishedLayerSummary }) {
  const name = layer.publisher?.name ?? "A publisher";
  const c = layer.counts;
  const meta = [
    layer.publisher?.domain,
    layer.publisher?.runs_on ? `runs on ${layer.publisher.runs_on}` : null,
    `last changed ${day(layer.last_received_at)}`,
  ].filter(Boolean);
  return (
    <li className="layer-card">
      <h2>
        <LayerName accountId={layer.account_id} name={name} />
      </h2>
      <p className="layer-meta">{meta.join(" · ")}</p>
      <div className="layer-counts">
        <Link href={claimsAt(layer.account_id)}>
          <strong>{c.nodes}</strong> {c.nodes === 1 ? "node" : "nodes"}
        </Link>
        <span>
          <strong>{c.on_the_public_graph}</strong> on the public graph
        </span>
        {c.differs > 0 && (
          <Link href={claimsAt(layer.account_id, { compared: "differs" })}>
            <strong>{c.differs}</strong> judged differently
          </Link>
        )}
        {c.not_on_the_public_graph > 0 && (
          <Link href={claimsAt(layer.account_id, { compared: "not_on_the_public_graph" })}>
            <strong>{c.not_on_the_public_graph}</strong> not on the public graph
          </Link>
        )}
      </div>
      {layer.recent.length > 0 && (
        <ul className="layer-rows">
          {layer.recent.map((n) => (
            <li key={n.key}>
              <JudgmentWord word={n.here} />
              <Link href={`/published/${n.published_page_id}`}>{n.wording ?? "A node whose wording is held"}</Link>
            </li>
          ))}
        </ul>
      )}
      <div className="layer-links">
        <Link href={`/published/graph/${layer.account_id}`}>Open →</Link>
        <Link href={claimsAt(layer.account_id)}>In Claims →</Link>
      </div>
    </li>
  );
}

function ViewNav({ view }: { view: string }) {
  return (
    <nav className="w-row" aria-label="Which view" style={{ gap: ".9rem", fontFamily: "var(--sans)", fontSize: ".86rem", margin: "0 0 1rem" }}>
      {VIEWS.map((v) => (
        <Link key={v.key} href={v.key === "graphs" ? "/published" : `/published?view=${v.key}`} aria-current={v.key === view ? "page" : undefined}>
          {v.key === view ? <strong>{v.label}</strong> : v.label}
        </Link>
      ))}
    </nav>
  );
}

export default async function PublishedIndexPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  if (query.view !== "recent") {
    const layers = apiConfigured() ? await loadPublishedLayers() : null;
    return (
      <div className="col">
        <PageHead
          title="Published graphs"
          lede={
            <>
              What organizations published from their own graphs, each judgment made there on evidence that is not public. Every one is its
              publisher&rsquo;s, never the public graph&rsquo;s.
            </>
          }
        />
        <ViewNav view="graphs" />
        {layers === null ? (
          <p className="account-empty">The published graphs could not be read just now.</p>
        ) : layers.length === 0 ? (
          <p className="account-empty">No organization has published here yet.</p>
        ) : (
          <ul className="layer-cards">
            {layers.map((l) => (
              <LayerCard key={l.account_id} layer={l} />
            ))}
          </ul>
        )}
      </div>
    );
  }
  const filter = FILTERS.find((f) => f.key === query.show) ?? FILTERS[0];
  const before = typeof query.before === "string" ? query.before : undefined;
  const pages = apiConfigured() ? await loadPublishedIndex({ onANode: filter.onANode, before }) : null;

  return (
    <div className="col">
      <PageHead
        title="Published graphs"
        lede={
          <>
            Pages organizations published from their own graphs, newest first, each made there on evidence that is not public and shown after
            redaction under that graph&rsquo;s published policy. Each is its publisher&rsquo;s, never the public graph&rsquo;s. Where the public graph
            holds the node, the page may also be one of its sources, weighed by its Steward like any other.
          </>
        }
      />
      <ViewNav view="recent" />
      <nav className="w-row" aria-label="Which pages" style={{ gap: ".9rem", fontFamily: "var(--sans)", fontSize: ".86rem", margin: "0 0 1rem" }}>
        {FILTERS.map((f) => (
          <Link key={f.key} href={f.key === "all" ? "/published?view=recent" : `/published?view=recent&show=${f.key}`} aria-current={f.key === filter.key ? "page" : undefined}>
            {f.key === filter.key ? <strong>{f.label}</strong> : f.label}
          </Link>
        ))}
      </nav>
      {pages === null ? (
        <p className="account-empty">The published pages could not be read just now.</p>
      ) : pages.length === 0 ? (
        <p className="account-empty">No page has been published here{filter.key === "all" ? "" : " of this kind"} yet.</p>
      ) : (
        <>
          <ul className="record-list" style={{ listStyle: "none", padding: 0 }}>
            {pages.map((p) => {
              const status = stateWords(p);
              const words = p.wording ?? p.node ?? "A node whose wording is held";
              return (
                <li key={p.published_page_id} style={{ margin: "0 0 1.1rem" }}>
                  <Link href={`/published/${p.published_page_id}`} style={{ fontSize: "1.02rem" }}>
                    {words}
                  </Link>
                  <div style={{ fontFamily: "var(--sans)", fontSize: ".8rem", color: "var(--muted)", marginTop: ".2rem" }}>
                    Published by <Link href={`/published/graph/${p.publisher.account_id}`}>{p.publisher.name}</Link> from its own graph, first on{" "}
                    {day(p.first_received_at)}. {status}. {standing(p)}
                  </div>
                </li>
              );
            })}
          </ul>
          {pages.length === 50 && (
            <p style={{ fontFamily: "var(--sans)", fontSize: ".84rem" }}>
              <Link
                href={`/published?${new URLSearchParams({ view: "recent", ...(filter.key === "all" ? {} : { show: filter.key }), before: pages[pages.length - 1]!.first_received_at }).toString()}`}
              >
                Older pages →
              </Link>
            </p>
          )}
        </>
      )}
    </div>
  );
}
