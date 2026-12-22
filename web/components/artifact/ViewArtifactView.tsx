import Link from "next/link";
import { SeveralCounted, severalAmong } from "@/components/SeveralAssessments";
import type { ClaimDetail, ViewArtifactDetail } from "@/lib/types";
import { mcpAddress } from "@/lib/mcp-address";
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
import styles from "./artifact.module.css";
import { ArtifactProvenance } from "@/components/artifact/ArtifactProvenance";

// The page of a view (constitution §II.6, #1807): under its title, its
// judgment in a line; then what it holds, set out plainly, since the view is
// made to be shown elsewhere, with each node as a link and its judgment; then
// the address another site reads it at, its schema and the ones it has
// carried; then its judgment in full and its specification.

function fmtDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "–" : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

/** A node as a view's content holds it, once filled in (GET /claims/:id/view). */
interface FilledNode {
  id: string;
  text: string | null;
  state: string;
  status: string | null;
  standing: string | null;
  fidelity: string | null;
}
function filledNode(v: object): FilledNode | null {
  return "id" in v && "resolved_from" in v && "text" in v && "url" in v ? (v as unknown as FilledNode) : null;
}

/** A view's content, set out as nested lists: the page does not know what a value is for, so it shows its name and it. */
function Value({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className={styles.viewNone}>none</span>;
  if (typeof value !== "object") return <>{String(value)}</>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className={styles.viewNone}>none</span>;
    return (
      <ol className={styles.viewList}>
        {value.map((v, i) => (
          <li key={i}>
            <Value value={v} />
          </li>
        ))}
      </ol>
    );
  }
  const node = filledNode(value);
  if (node) {
    const judged = node.status ?? node.standing ?? node.fidelity;
    return (
      <>
        <a href={`/claims/${node.id}`}>{node.text ?? "A node this page cannot show"}</a>
        {judged && <span className={styles.viewJudged}> {judged.replace(/_/g, " ")}</span>}
        {node.state !== "active" && <span className={styles.viewJudged}> ({node.state.replace(/_/g, " ")})</span>}
      </>
    );
  }
  return (
    <dl className={styles.viewFields}>
      {Object.entries(value).map(([k, v]) => (
        <div key={k}>
          <dt>{k.replace(/_/g, " ")}</dt>
          <dd>
            <Value value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Where another site reads the view, and in what form. The addresses name the
 * version, so that what a person copies goes on answering in the form they
 * built for. The API's public address is read as the pages that tell people
 * how to connect read it (lib/mcp-address.ts); where it cannot be read, the
 * schema is shown and no address is given.
 */
async function Reading({ claimId, art }: { claimId: string; art: ViewArtifactDetail }) {
  const { apiBase } = await mcpAddress();
  const at = (path: string) => `${apiBase}/claims/${claimId}/${path}?version=${art.schema_version}`;
  return (
    <section id="reading">
      <h2>Reading it from another site</h2>
      {apiBase && (
        <>
          <dl className={styles.viewFields}>
            <div>
              <dt>The content, as JSON</dt>
              <dd><a href={at("view")}><code>{at("view")}</code></a></dd>
            </div>
            <div>
              <dt>The JSON Schema it matches</dt>
              <dd><a href={at("view/schema")}><code>{at("view/schema")}</code></a></dd>
            </div>
          </dl>
          <p>
            Each node&rsquo;s judgment is the graph&rsquo;s at the moment of reading. Both addresses name schema version{" "}
            {art.schema_version}: if the view moves to another schema, they go on returning this one, with its last content, marked as
            superseded. Where the graph or the view is private, a request carries an API key of someone who reads the view:{" "}
            <Link href={`/account?key_for=${claimId}#keys`}>make a key that reads this view and nothing else</Link>.
          </p>
        </>
      )}
      <details>
        <summary>The schema as its Steward writes it</summary>
        <pre className={styles.viewJson}>{JSON.stringify(art.schema, null, 2)}</pre>
      </details>
      {art.versions.length > 1 && (
        <>
          <h3>Its schemas</h3>
          <ul>
            {art.versions.map((v) => (
              <li key={v.version}>
                Version {v.version}, {fmtDate(v.created_at)}
                {v.superseded_at ? `, superseded ${fmtDate(v.superseded_at)}` : ", current"}.{v.reason ? ` ${v.reason}` : ""}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function ViewArtifactView({ detail, fixture = false }: { detail: ClaimDetail; fixture?: boolean }) {
  const { claim } = detail;
  const art = detail.view!;
  const a = art.assessment;
  const texts = buildClaimTextMap(detail.tree);
  for (const n of art.nodes) texts.set(n.id, n.text);

  return (
    <article className="col">
      <PageHead
        back={{ href: "/graph", label: "the graph" }}
        kicker="View"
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

      <div className="claim-assess" style={{ margin: "0.2rem 0 1.4rem" }}>
        <span className="verdict-pair">
          {a ? <FidelityBadge fidelity={art.fidelity} size="lg" of="view" /> : null}
        </span>
        <span className="assess-when">
          {a ? (
            <>
              last judged {fmtDate(a.assessed_at)}
              {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
              {art.stale ? " · stale" : ""} · <a href="#assessment">the assessment ↓</a>
            </>
          ) : (
            "not yet judged"
          )}
        </span>
      </div>

      <section id="content" aria-label="The content">
        {art.revision > 0 ? (
          <>
            <Value value={art.data} />
            <p className={styles.revision}>
              Schema version {art.schema_version} · revision {art.revision} · {fmtDate(art.written_at ?? "")}
            </p>
          </>
        ) : (
          <p className={listStyles.empty}>Its Steward has not yet written it.</p>
        )}
      </section>

      {art.schema_version !== null && <Reading claimId={claim.id} art={art} />}

      <section id="assessment">
        <h2>Assessment</h2>
        {art.stale && (
          <p className={listStyles.stale} role="status">
            <span className="sc">Stale</span>{" "}
            {art.changed_nodes === 1
              ? "One node the view draws on has changed since it was judged."
              : `${art.changed_nodes} nodes the view draws on have changed since it was judged.`}{" "}
            The judgment below was made against the graph as it was.
          </p>
        )}
        {a ? (
          <div className="claim-assess">
            <span className="verdict-pair">
              <FidelityBadge fidelity={art.fidelity} size="lg" of="view" />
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

      {art.spec && (
        <section id="specification">
          <h2>Specification</h2>
          <p>{art.spec.statement}</p>
        </section>
      )}

      <ArtifactProvenance detail={detail} noun="view" />
      <div className="page-exits">
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={listStyles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="An artifact holds knowledge not best held as a single claim, quantity or question. Its Steward writes it and judges how far it can be relied on (constitution §II.6)."
          href={DEFINED_IN.artifact}
        >
          What an artifact is
        </Term>
        .
      </p>
    </article>
  );
}

export function ViewArtifactRail({ detail }: { detail: ClaimDetail }) {
  const art = detail.view!;
  const f = isFidelity(art.fidelity) ? LIST_FIDELITY[art.fidelity] : null;
  return (
    <aside className={listStyles.rail} aria-label="View">
      <span className="sc">View</span>
      <p className={listStyles.railFidelity}>
        {f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {art.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        <li><a href="#content">the content</a></li>
        {art.schema_version !== null && <li><a href="#reading">reading it elsewhere</a></li>}
        <li><a href="#assessment">assessment</a></li>
      </ul>
      <SeveralCounted n={severalAmong(art.nodes)} of="nodes presented" />
    </aside>
  );
}
