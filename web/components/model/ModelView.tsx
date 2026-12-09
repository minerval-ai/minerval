import Link from "next/link";
import type { ClaimDetail, ModelDetail, ModelHeadline, PresentedNode } from "@/lib/types";
import {
  DEFINED_IN,
  LIST_FIDELITY,
  MODEL_ADEQUACY,
  MODEL_COHERENCE,
  MODEL_ORIENTATION,
  MODEL_RELATION,
  isFidelity,
  isModelAdequacy,
} from "@/lib/ontology";
import { buildClaimTextMap } from "@/lib/claim-links";
import { modelDisplayName } from "@/lib/model-names";
import { Importance } from "@/components/Assessment";
import { AssessmentText } from "@/components/AssessmentText";
import { Term } from "@/components/Term";
import { Contribute } from "@/components/claim/Contribute";
import { CiteClaim } from "@/components/claim/CiteClaim";
import { PageHead } from "@/components/PageHead";
import { FidelityBadge } from "@/components/list/FidelityBadge";
import { ArtifactDocumentBody } from "@/components/artifact/ArtifactDocument";
import listStyles from "@/components/list/list.module.css";
import docStyles from "@/components/artifact/artifact.module.css";
import styles from "./model.module.css";

// A model's page (constitution §II.6, #488): the model itself first, as its
// Steward describes it, then its assessment (how faithful the description
// is, whether the model coheres, how it does in each regime it is used for)
// and how it stands to other models. Its specification is in the rail.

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

function Judgments({ m }: { m: ModelDetail }) {
  const a = m.assessment;
  return (
    <>
      <div className="claim-assess">
        <span className="verdict-pair">
          {m.headline ? <AdequacyMark value={m.headline} size="lg" /> : <FidelityBadge fidelity={m.fidelity} size="lg" of="model" />}
        </span>
        {a && (
          <span className="assess-when">
            last judged {fmtDate(a.assessed_at)}
            {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
          </span>
        )}
      </div>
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
                <Term
                  gloss={MODEL_COHERENCE[a.coherence].def}
                  href={DEFINED_IN.artifact}
                  className={`${styles.mark} ${styles[`c_${a.coherence}`] ?? ""}`}
                >
                  {MODEL_COHERENCE[a.coherence].label}
                </Term>
                {a.coherence_basis && <span className={styles.basis}>{a.coherence_basis}</span>}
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

function Regimes({ m }: { m: ModelDetail }) {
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
              <td>{r.basis}</td>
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
        back={{ href: "/claims", label: "claims" }}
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
            {m.spec?.statement && m.spec.statement.trim() !== claim.text.trim() && <p className="lede">{m.spec.statement}</p>}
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
        {a ? <Judgments m={m} /> : <p className={listStyles.empty}>Not yet judged.</p>}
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
        <Regimes m={m} />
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

// The left margin of a model's page: its headline or fidelity, a jump-list,
// and its specification.
export function ModelRail({ detail }: { detail: ClaimDetail }) {
  const m = detail.model!;
  const f = isFidelity(m.fidelity) ? LIST_FIDELITY[m.fidelity] : null;
  const spec = m.spec;
  const words = spec?.statement && spec.statement.trim() !== detail.claim.text.trim() ? spec.statement : null;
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
      {spec && (
        <dl id="specification" className={listStyles.railSpec} aria-label="Which model this is">
          {words && (<><dt>Specification</dt><dd>{words}</dd></>)}
          <dt>Accounts for</dt>
          {spec.phenomenon ? <dd>{spec.phenomenon}</dd> : <dd className={listStyles.unwritten}>not yet written out</dd>}
          {spec.orientation && (<><dt>Orientation</dt><dd>{MODEL_ORIENTATION[spec.orientation]}</dd></>)}
          {spec.held_by && (<><dt>Used by</dt><dd>{spec.held_by}</dd></>)}
          {spec.not_covered && (<><dt>Not covered</dt><dd>{spec.not_covered}</dd></>)}
        </dl>
      )}
    </aside>
  );
}
