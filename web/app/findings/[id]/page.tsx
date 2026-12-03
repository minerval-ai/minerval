import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  apiConfigured,
  fetchArgumentPage,
  fetchClaimCards,
  fetchFinding,
  fetchSourceFacts,
} from "../../../lib/api";
import { FindingRefs, FindingSightings, fmtDate } from "../../../components/Findings";
import { FindingAccount, type LinkedRecords } from "../../../components/findings/FindingAccount";
import { Standing } from "../../../components/findings/FindingParts";
import { StatusBadge } from "../../../components/Assessment";
import { PageHead } from "@/components/PageHead";
import { agentLabel, firstParagraph, isMajorFinding, nodesOf, numberAccount } from "@/lib/findings";
import type { ArgumentPage, SourceFacts } from "@/lib/types";

export const revalidate = 60;

// How many linked sources and arguments the margin reads, each a request of
// its own. An account is a few paragraphs, so this is far above what one
// links; past it a link still works and its card says only what kind it is.
const MARGIN_READS = 16;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const result = apiConfigured() ? await fetchFinding(id) : null;
  return {
    title: result ? `${result.finding.headline} · Minerval` : "Finding · Minerval",
    description: result ? firstParagraph(result.finding.account) : undefined,
  };
}

export default async function FindingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!apiConfigured()) {
    return (
      <div className="col">
        <PageHead back={{ href: "/findings", label: "findings" }} title="Finding" />
        <p>The frontend is not connected to a Minerval API, so this finding is unavailable.</p>
      </div>
    );
  }
  const result = await fetchFinding(id);
  if (!result) notFound();
  const { finding: f, sightings, cited_assessments: assessments } = result;

  const { paragraphs, targets } = numberAccount(f.account);
  const nodes = nodesOf(f);
  const sourceIds = targets.filter((t) => t.kind === "source").map((t) => t.id).slice(0, MARGIN_READS);
  const argumentIds = targets.filter((t) => t.kind === "argument").map((t) => t.id).slice(0, MARGIN_READS);
  const [claims, sources, argumentPages] = await Promise.all([
    fetchClaimCards([
      ...nodes,
      ...targets.filter((t) => t.kind === "claim").map((t) => t.id),
    ]),
    Promise.all(sourceIds.map((sid) => fetchSourceFacts(sid))),
    Promise.all(argumentIds.map((aid) => fetchArgumentPage(aid).catch(() => null))),
  ]);
  const records: LinkedRecords = {
    claims,
    sources: new Map(
      sources.flatMap((s, i): Array<[string, SourceFacts]> => (s ? [[sourceIds[i]!, s]] : []))
    ),
    arguments: new Map(
      argumentPages.flatMap((a, i): Array<[string, ArgumentPage]> => (a ? [[argumentIds[i]!, a]] : []))
    ),
  };

  // "Bears on" names every claim, question and quantity the finding cites,
  // with where each stands now; "Rests on" its evidence: the assessments,
  // arguments and other records it cites.
  const describedIds = new Set(assessments.map((a) => a.id));
  const otherRefs = f.refs.filter(
    (r) => r.kind !== "claim" && !(r.kind === "assessment" && describedIds.has(r.id))
  );

  return (
    <div className="fnd fnd-one">
      <PageHead
        back={{ href: "/findings", label: "findings" }}
        kicker={isMajorFinding(f.importance) ? "Major finding" : "Finding"}
        title={f.headline}
        variant="statement"
        meta={
          <>
            noted by the {agentLabel(f.agent)} · {fmtDate(f.first_noted_at)}
            {f.sighting_count > 1 && ` · met ${f.sighting_count} times`}
          </>
        }
      />

      {f.status === "withdrawn" && (
        <p className="finding-notice">
          <span className="sc">Withdrawn</span>
          {f.withdrawn_note ? ` · ${f.withdrawn_note}` : ""}
        </p>
      )}
      {f.stale && (
        <p className="finding-notice">
          <span className="sc">The graph has moved</span> · this note cites an assessment that is
          no longer the node&apos;s current one; read the node for the present verdict.
        </p>
      )}

      <FindingAccount paragraphs={paragraphs} targets={targets} records={records} />

      <div className="fnd-under">
        {nodes.length > 0 && (
          <section>
            <div className="acct-head">
              <h2>Bears on</h2>
              <span className="acct-note">as each stands now</span>
            </div>
            {nodes.map((id) => {
              const card = claims.get(id);
              const text = card?.text ?? (id === f.claim_id ? f.claim_text : null);
              return (
                <div className="acct-line" key={id}>
                  <div>
                    <Link href={`/claims/${id}`}>{text ?? `claim ${id.slice(0, 8)}`}</Link>
                  </div>
                  <div>
                    <Standing card={card} />
                  </div>
                </div>
              );
            })}
          </section>
        )}
        {(assessments.length > 0 || otherRefs.length > 0) && (
          <section>
            <div className="acct-head">
              <h2>Rests on</h2>
              <span className="acct-note">the records it cites, as they stand now</span>
            </div>
            {assessments.map((a) => (
              <div className="acct-line" key={a.id}>
                <div>
                  The assessment of <Link href={`/claims/${a.claim_id}`}>{a.claim_text}</Link>
                  <span className="acct-detail">
                    {a.current
                      ? "still the claim’s current one"
                      : "since superseded; the claim has been assessed again"}
                  </span>
                </div>
                <div className="fnd-standing">
                  <StatusBadge status={a.status} />
                </div>
              </div>
            ))}
            {otherRefs.length > 0 && (
              <p className="finding-footing">
                <span className="sc">{assessments.length > 0 ? "Also cites" : "Cites"}</span>{" "}
                <FindingRefs refs={otherRefs} claimId={f.claim_id} />
              </p>
            )}
          </section>
        )}
        <FindingSightings sightings={sightings} />
        {/* Kept out of the heading: the scale is set against everything known,
            so most findings score low (web/lib/findings.ts). */}
        <p className="finding-footing fnd-importance">
          Importance {f.importance} of 10; from 7, a major finding.
        </p>
      </div>
    </div>
  );
}
