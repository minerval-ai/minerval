import { OnThePublicGraph } from "@/components/outside/OnThePublicGraph";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { loadClaim, loadFeatures, loadMergedFrom, loadNodeAtLayer, loadPublishedLayers, loadPublishedPage, loadPublishedPages } from "@/lib/data";
import { membersOnly } from "@/lib/members";
import { ReadingBar } from "@/components/published/ReadingBar";
import { loadInsideNode } from "@/lib/inside-node";
import { mergedFromParam, mergedRedirectPath } from "@/lib/merged";
import { claimPreview, describePreview, truncateText } from "@/lib/preview";
import { ClaimMargins } from "@/components/claim/ClaimMargins";
import { MergedFromNote } from "@/components/claim/MergedFromNote";
import { GraphUnread } from "@/components/GraphUnread";
import { PageHead } from "@/components/PageHead";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What a pasted link to this page unfurls into: the claim as the title, and
// the graph's judgment of it, whole, as the description (lib/preview.ts). The
// card image is drawn by ./opengraph-image.tsx, which Next attaches to both
// the Open Graph and the Twitter tags. loadClaim is memoized per render, so
// this and the page read the claim once.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const { detail, failed } = await loadClaim(id);
  if (failed) return { title: "The graph could not be read · Minerval" };
  if (!detail) return { title: "Claim not found · Minerval" };
  const preview = claimPreview(detail);
  const description = describePreview(preview);
  const url = `/claims/${detail.claim.id}`;
  // Social titles run longer than a tab title before a platform cuts them.
  const socialTitle = truncateText(preview.text, 200);
  return {
    title: `${truncateText(preview.text, 80)} · Minerval`,
    description,
    alternates: { canonical: url },
    openGraph: { type: "article", siteName: "Minerval", url, title: socialTitle, description },
    twitter: { card: "summary_large_image", title: socialTitle, description },
  };
}

export default async function ClaimPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    merged_from?: string | string[]; published?: string | string[]; package?: string | string[];
    at?: string | string[]; released?: string | string[];
  }>;
}) {
  const { id } = await params;
  const { detail, source, failed } = await loadClaim(id);
  if (failed) return <GraphUnread />;
  // A claim that was merged into another keeps its address (#884): the
  // reader lands on the survivor's page, which says where they came from.
  const survivorPath = mergedRedirectPath(detail, id);
  if (survivorPath) redirect(survivorPath);
  if (!detail) {
    // Reader-facing, so plain language either way; the fixture case (no API
    // configured, e.g. a local design preview) gets one extra sentence of
    // explanation instead of internal vocabulary (#195).
    return (
      <div className="col">
        <PageHead back={{ href: "/graph", label: "the graph" }} title="Claim not found." />
        {source === "fixture" ? (
          <>
            <p style={{ color: "var(--muted)" }}>
              This preview is not connected to the live graph, so only a sample claim is
              available.
            </p>
            <p><Link href="/claims/inflation-2022">→ open the sample claim</Link></p>
          </>
        ) : (
          <>
            <p style={{ color: "var(--muted)" }}>
              There is no claim at this address. The link may be mistyped or out of date.
            </p>
            <p><Link href="/graph">→ search the graph</Link></p>
          </>
        )}
      </div>
    );
  }
  const mergedFrom = await loadMergedFrom(
    detail.claim.id,
    mergedFromParam((await searchParams).merged_from),
  );
  // Pages other graphs publish of this node (docs/published-pages.md). One
  // that is on the node's page is a second tab, read at ?published=<id>.
  const publishedPages = source === "live" ? await loadPublishedPages(detail.claim.id) : [];
  const query = await searchParams;
  // On the public graph, ?at=<account> reads the node at that publisher's layer (docs/published-pages.md,
  // "A publisher's layer"): its newest page of the node, where that page is on the node's page. Inside a
  // deployment `at` names a label, and lib/inside-node.ts reads it.
  const atLayer = !membersOnly() && typeof query.at === "string" && UUID.test(query.at) ? query.at : null;
  const ofLayer = atLayer ? publishedPages.find((p) => p.publisher.account_id === atLayer) : undefined;
  const wanted = typeof query.published === "string" ? query.published : (ofLayer?.published_page_id ?? null);
  const onPage = wanted ? publishedPages.find((p) => p.published_page_id === wanted && p.on_the_node.on_the_nodes_page) : undefined;
  const published = onPage ? await loadPublishedPage(onPage.published_page_id, Number(query.package) || undefined) : null;
  // The reading bar: shown on the public graph only once a reader has chosen a publisher's layer.
  const readingAt = atLayer ?? (published ? published.publisher.account_id : null);
  const layers = readingAt ? await loadPublishedLayers() : null;
  // The node's subclaims read at that layer: the public graph's, with the publisher's judgment of each where it
  // has one, and those its page adds (docs/published-pages.md, "Reading a node at a layer").
  const atNode = readingAt && source === "live" ? await loadNodeAtLayer(readingAt, detail.claim.id) : null;
  const readingName =
    layers?.find((l) => l.account_id === readingAt)?.publisher?.name ?? publishedPages.find((p) => p.publisher.account_id === readingAt)?.publisher.name;
  // Inside a private deployment that holds material at more than one label:
  // the node's assessment at each label this reader reads, and the pages of
  // it released to a label they read (lib/inside-node.ts). Null on the public
  // graph, where the page is as it always was.
  const inside =
    source === "live"
      ? await loadInsideNode(detail, {
          at: typeof query.at === "string" ? query.at : null,
          released: typeof query.released === "string" ? query.released : null,
        })
      : null;
  return (
    <>
      {mergedFrom && <MergedFromNote from={mergedFrom} />}
      {readingAt && readingName && (
        <div className="col-wide">
          <ReadingBar
            current={{ account_id: readingAt, name: readingName }}
            layers={(layers ?? []).map((l) => ({ account_id: l.account_id, name: l.publisher?.name ?? "A publisher" }))}
            path={`/claims/${detail.claim.id}`}
          />
          {ofLayer && !onPage && (
            <p className="layer-whose" style={{ margin: "-.4rem 0 1rem" }}>
              {readingName}&rsquo;s page of this node is on its published graph and not on this node&rsquo;s page:{" "}
              <Link href={`/published/${ofLayer.published_page_id}`}>read it there</Link>.
            </p>
          )}
          {atLayer && !ofLayer && (
            <p className="layer-whose" style={{ margin: "-.4rem 0 1rem" }}>
              {readingName}&rsquo;s published graph does not judge this node. The public graph&rsquo;s assessment is below.
            </p>
          )}
        </div>
      )}
      <ClaimMargins detail={detail} source={source} features={await loadFeatures()} publishedPages={publishedPages} published={published} inside={inside} atLayer={atNode} />
      {/* In a private deployment, for a node the mirror holds: paying for its public assessment (docs/outward-acts.md). */}
      {source === "live" && !published && <OnThePublicGraph nodeId={detail.claim.id} />}
    </>
  );
}
