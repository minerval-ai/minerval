import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { StatusBadge, Credence } from "@/components/Assessment";
import { HeldPart } from "@/components/claim/HeldPart";
import {
  OtherVerdict,
  PublicationRecord,
  PublishedAssessment,
  PublishedCaseStructure,
  PublishedDecomposition,
  PublishedGaps,
  PublishedProvenance,
  PublishedSaidBack,
  TakenOut,
  hasCaseStructure,
} from "@/components/claim/PublishedPage";
import { ChallengePublishedPage } from "@/components/claim/ChallengePublishedPage";
import { apiConfigured } from "@/lib/api";
import { loadPublishedPage } from "@/lib/data";
import { SEALED_TAB, day, stateWords } from "@/lib/published";
import { modelDisplayName } from "@/lib/model-names";

// One published page, on a page of its own (docs/published-pages.md, "On the
// public graph"). A page another graph publishes is that graph's own record,
// public whether or not the public graph holds its node or admits it. It is
// drawn with the components of the claim page's second tab, under a head that
// says plainly whose assessment it is: never the public graph's.

export const dynamic = "force-dynamic";

const quiet = { color: "var(--muted)", fontFamily: "var(--sans)", fontSize: ".84rem" } as const;

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const view = await loadPublishedPage((await params).id);
  const words = view?.page?.wording && !view.page.wording.held ? view.page.wording.text : (view?.node ?? null);
  return {
    title: view ? `${words ?? "A published page"} · published by ${view.publisher.name} · Minerval` : "Published page · Minerval",
    description: view ? `An assessment published by ${view.publisher.name} from its own graph, on evidence that is not public. It is not the public graph's judgment.` : undefined,
  };
}

export default async function PublishedPagePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!apiConfigured()) {
    return (
      <div className="col">
        <PageHead title="Published page" />
        <p>
          The frontend is not connected to a Minerval API (set <code>MINERVAL_API_URL</code>), so published pages are unavailable.
        </p>
      </div>
    );
  }
  const { id } = await params;
  const query = await searchParams;
  const view = await loadPublishedPage(id, Number(query.package) || undefined);
  if (!view) notFound();

  const shape = view.page;
  const onANode = view.on_a_public_node ?? view.node_id !== null;
  const wording = shape?.wording ?? null;
  const title = wording && !wording.held ? wording.text : (view.node ?? `A node of ${view.publisher.name}’s graph`);
  const verdict = (shape?.verdict ?? null) as { status?: string; credence?: number | null } | null;

  return (
    <article className="col claim-page published-standalone">
      <PageHead
        back={{ href: `/published/graph/${view.publisher.account_id}`, label: `${view.publisher.name}’s published graph` }}
        kicker={<>Published page · {SEALED_TAB.toLowerCase()}</>}
        variant="statement"
        title={title}
      />

      {/* Whose page this is, before anything it says: the publisher's graph's assessment, never the public graph's. */}
      <div className="published-intro published-owner">
        <p style={{ ...quiet, margin: 0 }}>
          Published by <Link href={`/published/graph/${view.publisher.account_id}`}>{view.publisher.name}</Link> from its own graph. It is the page that
          graph&rsquo;s Steward wrote of this node, on evidence that is not public, under the same constitution as the public graph&rsquo;s, and shown
          after redaction under that graph&rsquo;s published policy. It is {view.publisher.name}&rsquo;s graph&rsquo;s assessment, not the public
          graph&rsquo;s.
        </p>
        <p style={{ ...quiet, margin: ".45rem 0 0" }}>
          {onANode && view.node_id ? (
            <>
              The public graph holds this node:{" "}
              <Link href={`/claims/${view.node_id}`}>{view.node ?? "its page"}</Link>
              {view.on_the_node.on_the_nodes_page ? (
                <>
                  . This page is among its sources, and is also its{" "}
                  <Link href={`/claims/${view.node_id}?published=${view.published_page_id}`}>second tab</Link>. The public assessment there weighs it
                  and is not bound by it.
                </>
              ) : view.on_the_node.review === "not admitted" ? (
                <>. The page was submitted to it and the public graph&rsquo;s review did not admit it; the review&rsquo;s reasons are on its record.</>
              ) : view.on_the_node.taken_off_by_the_nodes_steward ? (
                <>. The node&rsquo;s Steward took this page off its sources: {view.on_the_node.taken_off_by_the_nodes_steward}.</>
              ) : (
                <>. The page was submitted to it and waits for the public graph&rsquo;s review.</>
              )}
            </>
          ) : (
            <>
              The public graph does not hold this node and has not assessed it. The page is on its publisher&rsquo;s record here, and is submitted to
              no node.
            </>
          )}
        </p>
        {wording && view.node && wording.held && (
          <div className="published-wording">
            <span className="sc">Assessed there in words that are held</span>
            <HeldPart held={wording.held} />
          </div>
        )}
        {wording && !wording.held && onANode && view.node && wording.text !== view.node && (
          <div className="published-wording">
            <span className="sc">The public graph&rsquo;s wording of the node</span>
            <p>{view.node}</p>
          </div>
        )}
        {!shape && <p style={quiet}>No page has been released. {stateWords(view)}.</p>}
      </div>

      {verdict && typeof verdict.status === "string" && (
        <div className="claim-assess">
          <span className="verdict-pair">
            <StatusBadge status={verdict.status} size="lg" />
          </span>
          <Credence value={verdict.credence ?? null} />
          <span className="assess-when">
            version of {day(view.released_version_of)}
            {shape?.assessed_by_model ? ` · ${modelDisplayName(shape.assessed_by_model)}` : ""} · in {view.publisher.name}&rsquo;s graph
          </span>
        </div>
      )}
      <OtherVerdict view={view} />
      <TakenOut view={view} />

      {shape && (
        <section>
          <h2>Assessment</h2>
          <PublishedAssessment view={view} />
        </section>
      )}
      {shape && <PublishedGaps view={view} />}
      {shape && <PublishedCaseStructure view={view} />}
      {shape && !(hasCaseStructure(view) && shape.arguments.length === 0 && shape.subclaims.length === 0) && (
        <section>
          <h2>Decomposition</h2>
          <p style={{ ...quiet, fontSize: ".8rem", marginTop: "-.3rem" }}>
            The arguments and subclaims the publishing graph&rsquo;s Steward recorded for this node, each as written.
          </p>
          <PublishedDecomposition view={view} />
        </section>
      )}
      {shape && (shape.sources.length > 0 || shape.readings.length > 0 || shape.stated_views.length > 0) && (
        <section>
          <h2>Provenance</h2>
          <p style={{ ...quiet, fontSize: ".8rem", marginTop: "-.3rem" }}>
            The sources read in the publishing graph. Each is listed by kind and by who supplied it; what it says is not shown beyond the passages its
            readings quote.
          </p>
          <PublishedProvenance view={view} />
        </section>
      )}

      <PublishedSaidBack view={view} claimId={onANode ? view.node_id : null} />
      <PublicationRecord view={view} />
      {!onANode && <ChallengePublishedPage publishedPageId={view.published_page_id} publisher={view.publisher.name} />}

      <hr className="thin" />
      <p style={{ fontFamily: "var(--sans)", fontSize: ".74rem", color: "var(--faint)" }}>
        Each page is one node of its publisher&rsquo;s <Link href="/published">published graph</Link>. A publisher is an account that registered its
        deployment&rsquo;s signing key; that says who publishes under the key and nothing about how far a page is to be believed.
      </p>
    </article>
  );
}
