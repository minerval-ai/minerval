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
import { ArtifactDocumentBody, DraftNotice } from "./ArtifactDocument";
import styles from "./artifact.module.css";

// The page of an artifact of no recurring kind (constitution §II.6, #1324):
// its specification in words, how far it can be relied on, and the document
// its Steward keeps, with each node it presents shown as the graph holds it.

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

      {(words || art.spec?.not_covered) && (
        <section id="specification" className={listStyles.spec} aria-label="What the artifact is">
          <dl>
            {words && (
              <>
                <dt>Specification</dt>
                <dd>{words}</dd>
              </>
            )}
            {art.spec?.not_covered && (
              <>
                <dt>Not covered</dt>
                <dd>{art.spec.not_covered}</dd>
              </>
            )}
          </dl>
        </section>
      )}

      <div className="claim-assess">
        <span className="verdict-pair">
          <FidelityBadge fidelity={art.fidelity} size="lg" of="artifact" />
        </span>
        {a && (
          <span className="assess-when">
            last judged {fmtDate(a.assessed_at)}
            {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
          </span>
        )}
      </div>

      {art.stale && (
        <p className={listStyles.stale} role="status">
          <span className="sc">Stale</span>{" "}
          {art.changed_nodes === 1
            ? "One node the artifact draws on has changed since it was judged."
            : `${art.changed_nodes} nodes the artifact draws on have changed since it was judged.`}{" "}
          The judgment below was made against the graph as it was; the document shows each node as it is now.
        </p>
      )}

      {a?.summary ? (
        <section>
          <h2>Assessment</h2>
          <div className="assessment-body">
            <AssessmentText content={a.summary} texts={texts} />
          </div>
          {a.gaps && (
            <p className={listStyles.gaps}>
              <span className="sc">Known to be missing</span> {a.gaps}
            </p>
          )}
          {a.reasoning_trace && a.reasoning_trace !== a.summary && (
            <details className="reasoning-detail">
              <summary>Full reasoning</summary>
              <div className="reasoning">
                <AssessmentText content={a.reasoning_trace} texts={texts} />
              </div>
            </details>
          )}
        </section>
      ) : (
        !a && <p className={listStyles.empty}>Not yet judged.</p>
      )}

      <section id="document">
        <h2>The artifact</h2>
        {art.document ? (
          <>
            <DraftNotice document={art.document} noun="artifact" />
            <ArtifactDocumentBody document={art.document} nodes={nodes} noun="artifact" />
            <p className={styles.revision}>
              {art.document.draft ? "Draft" : `Revision ${art.document.revision}`} · {fmtDate(art.document.updated_at)}
            </p>
          </>
        ) : (
          <p className={listStyles.empty}>Nothing is written yet.</p>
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
          gloss="An artifact of no recurring kind is a document its Steward keeps under a specification in words, presenting each node it draws on as the graph holds it. It is judged for how far it can be relied on, not for truth (constitution §II.6)."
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
  return (
    <aside className={listStyles.rail} aria-label="Artifact">
      <span className="sc">Artifact</span>
      <p className={listStyles.railFidelity}>
        {f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {art.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        <li><a href="#document">the artifact</a></li>
        {art.nodes.length > 0 && (
          <li>
            <span className={listStyles.railN}>{art.nodes.length}</span> {art.nodes.length === 1 ? "node" : "nodes"} presented
          </li>
        )}
      </ul>
      <SeveralCounted n={severalAmong(art.nodes)} of="nodes presented" />
    </aside>
  );
}
