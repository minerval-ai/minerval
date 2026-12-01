import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { apiConfigured } from "@/lib/api";
import { loadPublishedIndex } from "@/lib/data";
import { day, stateWords, type PublishedPageSummary } from "@/lib/published";

// The index of published pages (docs/published-pages.md, "On the public
// graph"): every page another graph has published here, newest first. Each is
// its publisher's own record, public whether or not the public graph holds
// its node or admits it, and each says so.

export const metadata: Metadata = {
  title: "Published pages · Minerval",
  description:
    "Assessments that organizations published from their own graphs, on evidence that is not public. Each is its publisher's, not the public graph's.",
};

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

export default async function PublishedIndexPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const filter = FILTERS.find((f) => f.key === query.show) ?? FILTERS[0];
  const before = typeof query.before === "string" ? query.before : undefined;
  const pages = apiConfigured() ? await loadPublishedIndex({ onANode: filter.onANode, before }) : null;

  return (
    <div className="col">
      <PageHead
        title="Published pages"
        lede={
          <>
            Assessments organizations published from their own graphs, each made there on evidence that is not public and shown after redaction under
            that graph&rsquo;s published policy. Each is its publisher&rsquo;s, never the public graph&rsquo;s. Where the public graph holds the node,
            the page may also be one of its sources, weighed by its Steward like any other.
          </>
        }
      />
      <nav className="w-row" aria-label="Which pages" style={{ gap: ".9rem", fontFamily: "var(--sans)", fontSize: ".86rem", margin: "0 0 1rem" }}>
        {FILTERS.map((f) => (
          <Link key={f.key} href={f.key === "all" ? "/published" : `/published?show=${f.key}`} aria-current={f.key === filter.key ? "page" : undefined}>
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
                    Published by <Link href={`/contributors/${p.publisher.account_id}`}>{p.publisher.name}</Link> from its own graph, first on{" "}
                    {day(p.first_received_at)}. {status}. {standing(p)}
                  </div>
                </li>
              );
            })}
          </ul>
          {pages.length === 50 && (
            <p style={{ fontFamily: "var(--sans)", fontSize: ".84rem" }}>
              <Link
                href={`/published?${new URLSearchParams({ ...(filter.key === "all" ? {} : { show: filter.key }), before: pages[pages.length - 1]!.first_received_at }).toString()}`}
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
