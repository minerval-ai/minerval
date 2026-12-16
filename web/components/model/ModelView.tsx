import Link from "next/link";
import type { ClaimDetail, ModelDetail, ModelHeadline, PresentedNode } from "@/lib/types";
import {
  DEFINED_IN,
  LIST_FIDELITY,
  MODEL_ADEQUACY,
  MODEL_COHERENCE,
  MODEL_RELATION,
  isFidelity,
  isModelAdequacy,
} from "@/lib/ontology";
import { buildClaimTextMap } from "@/lib/claim-links";
import { modelDisplayName } from "@/lib/model-names";
import { Importance } from "@/components/Assessment";
import { AssessmentText } from "@/components/AssessmentText";
import { ArgumentText } from "@/components/ArgumentText";
import { Term } from "@/components/Term";
import { Contribute } from "@/components/claim/Contribute";
import { CiteClaim } from "@/components/claim/CiteClaim";
import { PageHead } from "@/components/PageHead";
import { FidelityBadge } from "@/components/list/FidelityBadge";
import { ArtifactDocumentBody } from "@/components/artifact/ArtifactDocument";
import listStyles from "@/components/list/list.module.css";
import docStyles from "@/components/artifact/artifact.module.css";
import styles from "./model.module.css";
import { ArtifactProvenance } from "@/components/artifact/ArtifactProvenance";

// A model's page (constitution §II.6, #488). Under its title, the judgment
// in brief, as a claim's page gives its verdict there: the headline or the
// description's fidelity, whether the model coheres, who judged it when, and
// how it fares in each regime. Then the model itself, as its Steward
// describes it; then the assessment in full and how it stands to other
// models. A model is identified by its title (§II.6): it has no
// specification to show.

function fmtDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "–" : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

export function AdequacyMark({ value, size = "sm" }: { value: ModelHeadline | string | null; size?: "sm" | "lg" }) {
  if (!isModelAdequacy(value)) return null;
  const a = MODEL_ADEQUACY[value];
  return (
    <Term gloss={a.def} href={DEFINED_IN.artifact} className={`${styles.mark} ${styles[`a_${value}`] ?? ""}${size === "lg" ? ` ${styles.lg}` : ""}`}>
      {a.label}
    </Term>
  );
}

function CoherenceMark({ value }: { value: NonNullable<ModelDetail["assessment"]>["coherence"] }) {
  if (!value) return null;
  return (
    <Term gloss={MODEL_COHERENCE[value].def} href={DEFINED_IN.artifact} className={`${styles.mark} ${styles[`c_${value}`] ?? ""}`}>
      {MODEL_COHERENCE[value].label}
    </Term>
  );
}

/**
 * The judgment in brief, under the title: what a reader looks for first, as
 * a claim's page gives its verdict and who reached it before anything else.
 */
function InBrief({ m }: { m: ModelDetail }) {
  const a = m.assessment;
  const regimes = a?.regimes ?? [];
  return (
    <div className={styles.inBrief}>
      <div className="claim-assess">
        <span className="verdict-pair">
          {m.headline ? <AdequacyMark value={m.headline} size="lg" /> : <FidelityBadge fidelity={m.fidelity} size="lg" of="model" />}
          {a?.coherence && <CoherenceMark value={a.coherence} />}
        </span>
        {a ? (
          <span className="assess-when">
            last judged {fmtDate(a.assessed_at)}
            {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
            {m.stale ? " · stale" : ""}
          </span>
        ) : (
          <span className="assess-when">not yet judged</span>
        )}
      </div>
      {regimes.length > 0 && (
        <ul className={styles.briefRegimes} aria-label="How it fares, regime by regime">
          {regimes.map((r) => (
            <li key={r.regime}>
              <AdequacyMark value={r.adequacy} />
              <span>{r.regime}</span>
            </li>
          ))}
        </ul>
      )}
      {a && (
        <p className={styles.briefMore}>
          <a href="#assessment">the assessment in full ↓</a>
        </p>
      )}
    </div>
  );
}

function Judgments({ m, texts }: { m: ModelDetail; texts: Map<string, string> }) {
  const a = m.assessment;
  return (
    <>
      {a && (
        <dl className={styles.judgments}>
          <dt>Description</dt>
          <dd>
            <FidelityBadge fidelity={m.fidelity} of="model" />
          </dd>
          {a.coherence && (
            <>
              <dt>Coherence</dt>
              <dd>
                <CoherenceMark value={a.coherence} />
                {a.coherence_basis && (
                  <span className={styles.basis}>
                    <ArgumentText content={a.coherence_basis} texts={texts} />
                  </span>
                )}
              </dd>
            </>
          )}
          {m.headline && (
            <>
              <dt>Headline</dt>
              <dd>
                <AdequacyMark value={m.headline} />
                <span className={styles.basis}>
                  {m.headline === "superseded"
                    ? "Another model does what this one does, and better."
                    : "The adequacy of the regime that dominates how the model is used."}
                </span>
              </dd>
            </>
          )}
        </dl>
      )}
    </>
  );
}

// A regime's basis is assessment prose like the summary, so its [[claim:]]
// and [[source:]] references are links here too.
function Regimes({ m, texts }: { m: ModelDetail; texts: Map<string, string> }) {
  const regimes = m.assessment?.regimes ?? [];
  if (regimes.length === 0) return null;
  return (
    <section id="regimes">
      <h3 className={styles.h3}>Where it holds</h3>
      <table className={styles.regimes}>
        <thead>
          <tr>
            <th>Regime</th>
            <th>Adequacy</th>
            <th>Why</th>
          </tr>
        </thead>
        <tbody>
          {regimes.map((r) => (
            <tr key={r.regime}>
              <td>{r.regime}</td>
              <td>
                <AdequacyMark value={r.adequacy} />
              </td>
              <td>
                <ArgumentText content={r.basis} texts={texts} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Relations({ m, texts }: { m: ModelDetail; texts: Map<string, string> }) {
  const comparison = m.assessment?.comparison;
  if (m.relations.length === 0 && !comparison) return null;
  return (
    <section id="related">
      <h2>Other models</h2>
      {comparison && (
        <div className="assessment-body">
          <AssessmentText content={comparison} texts={texts} />
        </div>
      )}
      {m.relations.length > 0 && <ul className={styles.relations}>
        {m.relations.map((r) => (
          <li key={r.id}>
            <span>
              <span className={styles.relWord}>{MODEL_RELATION[r.relation]}</span>
              <Link href={`/claims/${r.other.id}`}>{r.other.title}</Link>{" "}
              {r.other.headline ? <AdequacyMark value={r.other.headline} /> : <FidelityBadge fidelity={r.other.fidelity} of="model" />}
            </span>
            <span className={styles.relNote}>{r.note}</span>
          </li>
        ))}
      </ul>}
    </section>
  );
}

export function ModelView({ detail, fixture = false }: { detail: ClaimDetail; fixture?: boolean }) {
  const { claim } = detail;
  const m = detail.model!;
  const a = m.assessment;
  const texts = buildClaimTextMap(detail.tree);
  const nodes = new Map<string, PresentedNode>();
  for (const n of m.nodes) nodes.set(n.id, n);
  for (const [id, n] of nodes) texts.set(id, n.text);
  for (const r of m.relations) texts.set(r.other.id, r.other.title);

  return (
    <article className="col">
      <PageHead
        back={{ href: "/graph", label: "the graph" }}
        kicker="Model"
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

      <InBrief m={m} />

      <section id="description" aria-label="The model">
        {m.document ? (
          <>
            <ArtifactDocumentBody document={m.document} nodes={nodes} noun="model" />
            <p className={docStyles.revision}>
              Revision {m.document.revision} · {fmtDate(m.document.updated_at)}
            </p>
          </>
        ) : (
          <>
            <p className={listStyles.empty}>Its Steward has not yet described the model.</p>
          </>
        )}
      </section>

      <section id="assessment">
        <h2>Assessment</h2>
        {m.stale && (
          <p className={listStyles.stale} role="status">
            <span className="sc">Stale</span>{" "}
            {m.changed_nodes === 1
              ? "One node the model draws on has changed since it was judged."
              : `${m.changed_nodes} nodes the model draws on have changed since it was judged.`}{" "}
            The judgment below was made against the graph as it was.
          </p>
        )}
        {a ? <Judgments m={m} texts={texts} /> : <p className={listStyles.empty}>Not yet judged.</p>}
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
        <Regimes m={m} texts={texts} />
        {a?.reasoning_trace && a.reasoning_trace !== a.summary && (
          <details className="reasoning-detail">
            <summary>Full reasoning</summary>
            <div className="reasoning">
              <AssessmentText content={a.reasoning_trace} texts={texts} />
            </div>
          </details>
        )}
      </section>

      <Relations m={m} texts={texts} />

      <ArtifactProvenance detail={detail} noun="model" />
      <div className="page-exits">
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={listStyles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="A model is a gears-level account of how something works. Its Steward describes the model and judges how it fares, regime by regime (constitution §II.6)."
          href={DEFINED_IN.artifact}
        >
          What a model is
        </Term>
        .
      </p>
    </article>
  );
}

// The left margin of a model's page: its headline or fidelity and a
// jump-list. The map card and the history link follow it (ClaimMargins).
export function ModelRail({ detail }: { detail: ClaimDetail }) {
  const m = detail.model!;
  const f = isFidelity(m.fidelity) ? LIST_FIDELITY[m.fidelity] : null;
  return (
    <aside className={listStyles.rail} aria-label="Model">
      <span className="sc">Model</span>
      <p className={listStyles.railFidelity}>
        {m.headline ? MODEL_ADEQUACY[m.headline].label.toLowerCase() : f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {m.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        <li><a href="#description">the model</a></li>
        <li><a href="#assessment">assessment</a></li>
        {(m.assessment?.regimes.length ?? 0) > 0 && (
          <li><a href="#regimes"><span className={listStyles.railN}>{m.assessment!.regimes.length}</span> regimes</a></li>
        )}
        {m.relations.length > 0 && (
          <li><a href="#related"><span className={listStyles.railN}>{m.relations.length}</span> other models</a></li>
        )}
      </ul>
    </aside>
  );
}
