import { SeveralCounted, severalAmong } from "@/components/SeveralAssessments";
import type { ClaimDetail, PresentedNode } from "@/lib/types";
import { DEFINED_IN, LIST_FIDELITY, isFidelity } from "@/lib/ontology";
import { buildClaimTextMap } from "@/lib/claim-links";
import { modelDisplayName } from "@/lib/model-names";
import { Importance } from "@/components/Assessment";
import { AssessmentText } from "@/components/AssessmentText";
import { Term } from "@/components/Term";
import { Contribute } from "@/components/claim/Contribute";
import { CiteClaim } from "@/components/claim/CiteClaim";
import { PageHead } from "@/components/PageHead";
import { FidelityBadge } from "@/components/list/FidelityBadge";
import listStyles from "@/components/list/list.module.css";
import { ArtifactDocumentBody } from "./ArtifactDocument";
import styles from "./artifact.module.css";

// The page of an artifact of no recurring kind (constitution §II.6, #1324):
// the artifact first, then how far it can be relied on. Its specification is
// in the rail.

function fmtDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "–" : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

export function OtherArtifactView({ detail, fixture = false }: { detail: ClaimDetail; fixture?: boolean }) {
  const { claim } = detail;
  const art = detail.artifact!;
  const a = art.assessment;
  const texts = buildClaimTextMap(detail.tree);
  const nodes = new Map<string, PresentedNode>(art.nodes.map((n) => [n.id, n]));
  for (const n of art.nodes) texts.set(n.id, n.text);
  const words = art.spec?.statement && art.spec.statement.trim() !== claim.text.trim() ? art.spec.statement : null;

  return (
    <article className="col">
      <PageHead
        back={{ href: "/claims", label: "claims" }}
        kicker="Artifact"
        tags={
          <>
            {claim.state !== "active" && <span className="tag">{claim.state.replace(/_/g, " ")}</span>}
            {fixture && (
              <span className="tag" title="The API is not connected; showing a design fixture.">
                fixture data
              </span>
            )}
            {typeof claim.importance === "number" && (
              <span style={{ marginLeft: "auto" }}>
                <Importance value={claim.importance} />
              </span>
            )}
          </>
        }
        variant="statement"
        title={claim.text}
      />

      <section id="document" aria-label="The artifact">
        {art.document ? (
          <>
            <ArtifactDocumentBody document={art.document} nodes={nodes} noun="artifact" />
            <p className={styles.revision}>
              Revision {art.document.revision} · {fmtDate(art.document.updated_at)}
            </p>
          </>
        ) : (
          <>
            {words && <p className="lede">{words}</p>}
            <p className={listStyles.empty}>Its Steward has not yet written it.</p>
          </>
        )}
      </section>

      <section id="assessment">
        <h2>Assessment</h2>
        {art.stale && (
          <p className={listStyles.stale} role="status">
            <span className="sc">Stale</span>{" "}
            {art.changed_nodes === 1
              ? "One node the artifact draws on has changed since it was judged."
              : `${art.changed_nodes} nodes the artifact draws on have changed since it was judged.`}{" "}
            The judgment below was made against the graph as it was.
          </p>
        )}
        {a ? (
          <div className="claim-assess">
            <span className="verdict-pair">
              <FidelityBadge fidelity={art.fidelity} size="lg" of="artifact" />
            </span>
            <span className="assess-when">
              last judged {fmtDate(a.assessed_at)}
              {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
            </span>
          </div>
        ) : (
          <p className={listStyles.empty}>Not yet judged.</p>
        )}
        {a?.summary && (
          <div className="assessment-body">
            <AssessmentText content={a.summary} texts={texts} />
          </div>
        )}
        {a?.gaps && (
          <p className={listStyles.gaps}>
            <span className="sc">Known to be missing</span> {a.gaps}
          </p>
        )}
        {a?.reasoning_trace && a.reasoning_trace !== a.summary && (
          <details className="reasoning-detail">
            <summary>Full reasoning</summary>
            <div className="reasoning">
              <AssessmentText content={a.reasoning_trace} texts={texts} />
            </div>
          </details>
        )}
      </section>

      <div className="page-exits">
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={listStyles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="An artifact holds knowledge not best held as a single claim, quantity or question. Its Steward writes it under its specification and judges how far it can be relied on (constitution §II.6)."
          href={DEFINED_IN.artifact}
        >
          What an artifact is
        </Term>
        .
      </p>
    </article>
  );
}

export function OtherArtifactRail({ detail }: { detail: ClaimDetail }) {
  const art = detail.artifact!;
  const f = isFidelity(art.fidelity) ? LIST_FIDELITY[art.fidelity] : null;
  const words = art.spec?.statement && art.spec.statement.trim() !== detail.claim.text.trim() ? art.spec.statement : null;
  return (
    <aside className={listStyles.rail} aria-label="Artifact">
      <span className="sc">Artifact</span>
      <p className={listStyles.railFidelity}>
        {f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {art.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        <li><a href="#document">the artifact</a></li>
        <li><a href="#assessment">assessment</a></li>
      </ul>
      <SeveralCounted n={severalAmong(art.nodes)} of="nodes presented" />
      {(words || art.spec?.not_covered) && (
        <dl id="specification" className={listStyles.railSpec} aria-label="What the artifact is">
          {words && (<><dt>Specification</dt><dd>{words}</dd></>)}
          {art.spec?.not_covered && (<><dt>Not covered</dt><dd>{art.spec.not_covered}</dd></>)}
        </dl>
      )}
    </aside>
  );
}
