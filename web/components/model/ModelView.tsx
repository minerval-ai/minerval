import Link from "next/link";
import { SeveralCounted, severalAmong } from "@/components/SeveralAssessments";
import type { ClaimDetail, ModelComponentRole, ModelDetail, ModelHeadline, PresentedNode } from "@/lib/types";
import {
  DEFINED_IN,
  LIST_FIDELITY,
  MODEL_ADEQUACY,
  MODEL_COHERENCE,
  MODEL_ORIENTATION,
  MODEL_RELATION,
  MODEL_ROLE,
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
import { ArtifactDocumentBody, ChangedSince, DraftNotice, NodeJudgment } from "@/components/artifact/ArtifactDocument";
import listStyles from "@/components/list/list.module.css";
import docStyles from "@/components/artifact/artifact.module.css";
import styles from "./model.module.css";

// A model's page (constitution §II.6, #488). It leads with which model this
// is (the phenomenon it accounts for, whether it describes or prescribes,
// whose it is), then the model's own judgment: how faithful its description
// is, whether its gears cohere, how it does in each regime it is used for,
// and how it stands among its rivals. Then the description, the gears by
// role, each with the graph's own verdict on it, and the related models.
// None of the model's judgment is a verdict on a component.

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

function Spec({ m, title }: { m: ModelDetail; title: string }) {
  const spec = m.spec;
  if (!spec) return null;
  const words = spec.statement && spec.statement.trim() !== title.trim() ? spec.statement : null;
  return (
    <section id="specification" className={listStyles.spec} aria-label="Which model this is">
      <dl>
        {words && (
          <>
            <dt>Specification</dt>
            <dd>{words}</dd>
          </>
        )}
        {spec.phenomenon ? (
          <>
            <dt>Accounts for</dt>
            <dd>{spec.phenomenon}</dd>
          </>
        ) : (
          <>
            <dt>Accounts for</dt>
            <dd className={listStyles.unwritten}>Not yet written out from the specification.</dd>
          </>
        )}
        {spec.orientation && (
          <>
            <dt>Orientation</dt>
            <dd>{MODEL_ORIENTATION[spec.orientation]}</dd>
          </>
        )}
        {spec.held_by && (
          <>
            <dt>Held by</dt>
            <dd>{spec.held_by}</dd>
          </>
        )}
        {spec.not_covered && (
          <>
            <dt>Not covered</dt>
            <dd>{spec.not_covered}</dd>
          </>
        )}
      </dl>
    </section>
  );
}

function Judgments({ m }: { m: ModelDetail }) {
  const a = m.assessment;
  return (
    <section id="judgment" aria-label="The model's judgment">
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
    </section>
  );
}

function Regimes({ m }: { m: ModelDetail }) {
  const regimes = m.assessment?.regimes ?? [];
  if (regimes.length === 0) return null;
  return (
    <section id="regimes">
      <h2>
        Where it holds <span className={listStyles.count}>{regimes.length}</span>
      </h2>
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

const ROLE_ORDER: ModelComponentRole[] = ["mechanism", "assumption", "prediction", "scope_condition"];

function Components({ m }: { m: ModelDetail }) {
  if (m.components.length === 0) {
    return (
      <section id="components">
        <h2>Components</h2>
        <p className={listStyles.empty}>No gears are recorded yet.</p>
      </section>
    );
  }
  return (
    <section id="components">
      <h2>
        Components <span className={listStyles.count}>{m.components.length}</span>
      </h2>
      {ROLE_ORDER.map((role) => {
        const items = m.components.filter((c) => c.role === role);
        if (items.length === 0) return null;
        return (
          <div key={role} className={styles.roleGroup} id={`role-${role}`}>
            <h3>
              <Term gloss={MODEL_ROLE[role].def} href={DEFINED_IN.artifact}>
                {MODEL_ROLE[role].plural}
              </Term>
            </h3>
            <ul className={styles.components}>
              {items.map((c) => (
                <li key={c.id} className={styles.component}>
                  {c.node ? (
                    <>
                      <p className={styles.componentText}>
                        <Link href={`/claims/${c.node.id}`}>{c.node.text}</Link>
                      </p>
                      <div className={styles.componentMeta}>
                        <NodeJudgment node={c.node} />
                        {c.node.kind !== "claim" && <span className={docStyles.kind}>{c.node.kind}</span>}
                        <ChangedSince node={c.node} noun="model" />
                      </div>
                    </>
                  ) : (
                    <p className={docStyles.missing}>A node no longer active in the graph.</p>
                  )}
                  <p className={styles.needs}>
                    <span className="sc">In the model</span>
                    {c.statement}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}

function Relations({ m }: { m: ModelDetail }) {
  if (m.relations.length === 0) return null;
  return (
    <section id="related">
      <h2>
        Related models <span className={listStyles.count}>{m.relations.length}</span>
      </h2>
      <ul className={styles.relations}>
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
      </ul>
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
  for (const c of m.components) if (c.node) nodes.set(c.node.id, c.node);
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

      <Spec m={m} title={claim.text} />
      <Judgments m={m} />

      {m.stale && (
        <p className={listStyles.stale} role="status">
          <span className="sc">Stale</span>{" "}
          {m.changed_nodes === 1
            ? "One node the model draws on has changed since it was judged."
            : `${m.changed_nodes} nodes the model draws on have changed since it was judged.`}{" "}
          The judgment below was made against the graph as it was; each component shows its verdict as it is now.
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
        </section>
      ) : (
        !a && <p className={listStyles.empty}>Not yet judged.</p>
      )}

      <Regimes m={m} />

      {a?.comparison && (
        <section id="rivals">
          <h2>Among its rivals</h2>
          <div className="assessment-body">
            <AssessmentText content={a.comparison} texts={texts} />
          </div>
        </section>
      )}

      {a?.reasoning_trace && a.reasoning_trace !== a.summary && (
        <details className="reasoning-detail">
          <summary>Full reasoning</summary>
          <div className="reasoning">
            <AssessmentText content={a.reasoning_trace} texts={texts} />
          </div>
        </details>
      )}

      <section id="description">
        <h2>The model</h2>
        {m.document ? (
          <>
            <DraftNotice document={m.document} noun="model" />
            <ArtifactDocumentBody document={m.document} nodes={nodes} noun="model" />
            <p className={docStyles.revision}>
              {m.document.draft ? "Draft" : `Revision ${m.document.revision}`} · {fmtDate(m.document.updated_at)}
            </p>
          </>
        ) : (
          <p className={listStyles.empty}>No description is written yet.</p>
        )}
      </section>

      <Components m={m} />
      <Relations m={m} />

      <div className="page-exits">
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={listStyles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="A model is a gears-level account of how something works, held by a field, school or tradition. Its Steward describes it as its holders would recognise it and judges how it fares, regime by regime; each gear is an ordinary node with its own assessment (constitution §II.6)."
          href={DEFINED_IN.artifact}
        >
          What a model is
        </Term>
        .
      </p>
    </article>
  );
}

// The left margin of a model's page: its headline or fidelity, and a jump-list.
export function ModelRail({ detail }: { detail: ClaimDetail }) {
  const m = detail.model!;
  const f = isFidelity(m.fidelity) ? LIST_FIDELITY[m.fidelity] : null;
  const components = m.components.map((c) => c.node).filter((n): n is PresentedNode => !!n);
  return (
    <aside className={listStyles.rail} aria-label="Model">
      <span className="sc">Model</span>
      <p className={listStyles.railFidelity}>
        {m.headline ? MODEL_ADEQUACY[m.headline].label.toLowerCase() : f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {m.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        <li><a href="#specification">specification</a></li>
        {(m.assessment?.regimes.length ?? 0) > 0 && (
          <li><a href="#regimes"><span className={listStyles.railN}>{m.assessment!.regimes.length}</span> regimes</a></li>
        )}
        <li><a href="#description">the model</a></li>
        {ROLE_ORDER.map((role) => {
          const n = m.components.filter((c) => c.role === role).length;
          return n > 0 ? (
            <li key={role}>
              <a href={`#role-${role}`}>
                <span className={listStyles.railN}>{n}</span> {(n === 1 ? MODEL_ROLE[role].label : MODEL_ROLE[role].plural).toLowerCase()}
              </a>
            </li>
          ) : null;
        })}
        {m.relations.length > 0 && (
          <li><a href="#related"><span className={listStyles.railN}>{m.relations.length}</span> related models</a></li>
        )}
      </ul>
      <SeveralCounted n={severalAmong(components)} of="components" />
    </aside>
  );
}
