import Link from "next/link";
import { SeveralCounted, severalAmong } from "@/components/SeveralAssessments";
import type { ClaimDetail, ListDetail, ListEntry, PresentedNode } from "@/lib/types";
import { DEFINED_IN, LIST_FIDELITY, isFidelity } from "@/lib/ontology";
import { FidelityBadge } from "./FidelityBadge";

export { FidelityBadge };
import { buildClaimTextMap } from "@/lib/claim-links";
import { modelDisplayName } from "@/lib/model-names";
import { Importance } from "@/components/Assessment";
import { ArtifactDocumentBody, NodeJudgment } from "@/components/artifact/ArtifactDocument";
import { AssessmentText } from "@/components/AssessmentText";
import { Term } from "@/components/Term";
import { Contribute } from "@/components/claim/Contribute";
import { CiteClaim } from "@/components/claim/CiteClaim";
import { PageHead } from "@/components/PageHead";
import styles from "./list.module.css";
import { ArtifactProvenance } from "@/components/artifact/ArtifactProvenance";

// A list's page (constitution §II.6). It leads with the entries in the
// Steward's order, each a node with its own verdict or a thing named with
// what the Steward wrote of it, its fields as columns where the list has
// fields, and why it is on the list; then how faithful the list is to its
// criteria, then what was considered and left out; the specification is in
// the rail. The list's
// judgment is never a verdict on its entries: those show beside each entry,
// in the status colour that is theirs, and the list's own marks are ink.

function fmtDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? "–"
    : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

type Nodes = Map<string, PresentedNode>;

function fieldText(v: ListEntry["fields"][string]): string {
  if (v === null || v === undefined || v === "") return "–";
  if (typeof v === "number") return v.toLocaleString("en-US");
  if (typeof v === "boolean") return v ? "yes" : "no";
  return v;
}

/** What an entry is called, and, for a node, its own judgment as the node's page shows it. */
export function EntryHead({ e, nodes, noun = "list" }: { e: ListEntry; nodes: Nodes; noun?: string }) {
  const node = e.node_id ? nodes.get(e.node_id) : undefined;
  return (
    <>
      <p className={styles.entryText}>
        {node ? (
          <Link href={`/claims/${node.id}`}>{e.name ?? node.text}</Link>
        ) : e.name ? (
          <span className={styles.entryName}>{e.name}</span>
        ) : (
          <span className={styles.gone}>A node no longer in the graph</span>
        )}
      </p>
      {(node || e.changed_since) && (
        <div className={styles.entryMeta}>
          {node && <NodeJudgment node={node} />}
          {node && node.kind !== "claim" && <span className={styles.kind}>{node.kind}</span>}
          {node && e.name && <span className={styles.kind}>{node.text}</span>}
          {e.changed_since && (
            <Term
              gloss={`This entry, or a node it presents, changed after the ${noun} was last judged, or it joined the ${noun} since. The ${noun}'s Steward has not yet looked at it as it stands.`}
              href={DEFINED_IN.list}
              className={styles.moved}
            >
              changed since judged
            </Term>
          )}
        </div>
      )}
    </>
  );
}

/** What the Steward wrote of an entry: its body, then why it is on the list. */
export function EntryWords({ e, nodes, noun = "list" }: { e: ListEntry; nodes: Nodes; noun?: string }) {
  return (
    <>
      {e.body && (
        <div className={styles.entryDoc}>
          <ArtifactDocumentBody document={{ body: e.body }} nodes={nodes} noun={noun} />
        </div>
      )}
      <p className={styles.note}>{e.note}</p>
    </>
  );
}

function Spec({ list, title }: { list: ListDetail; title: string }) {
  const spec = list.spec;
  if (!spec) return null;
  // The specification's words, unless they are the title above (a list
  // made before it had words of its own takes its title as them).
  const words = spec.statement && spec.statement.trim() !== title.trim() ? spec.statement : null;
  return (
    <dl id="criteria" className={styles.railSpec} aria-label="What the list is">
        {words && (
          <>
            <dt>Specification</dt>
            <dd>{words}</dd>
          </>
        )}
        {spec.purpose && spec.inclusion ? (
          <>
            <dt>For</dt>
            <dd>{spec.purpose}</dd>
            <dt>Includes</dt>
            <dd>{spec.inclusion}</dd>
          </>
        ) : (
          <>
            <dt>Criteria</dt>
            <dd className={styles.unwritten}>not yet written out</dd>
          </>
        )}
        {spec.exclusion && (
          <>
            <dt>Excludes</dt>
            <dd>{spec.exclusion}</dd>
          </>
        )}
        {spec.ordering && (
          <>
            <dt>Ordered by</dt>
            <dd>{spec.ordering}</dd>
          </>
        )}
        {spec.entry_description && (
          <>
            <dt>An entry is</dt>
            <dd>{spec.entry_description}</dd>
          </>
        )}
    </dl>
  );
}

function Entries({ list, nodes }: { list: ListDetail; nodes: Nodes }) {
  const fields = list.spec?.entry_fields ?? [];
  return (
    <section id="entries">
      <h2>
        Entries <span className={styles.count}>{list.entries.length}</span>
      </h2>
      {list.entries.length === 0 ? (
        <p className={styles.empty}>Nothing is on the list yet.</p>
      ) : fields.length > 0 ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col" className={styles.tn}>
                  <span className="visually-hidden">Place</span>
                </th>
                <th scope="col">Entry</th>
                {fields.map((f) => (
                  <th scope="col" key={f}>
                    {f}
                  </th>
                ))}
              </tr>
            </thead>
            {list.entries.map((e, i) => (
              <tbody key={e.id} className={styles.row}>
                <tr>
                  <td className={styles.tn} rowSpan={2}>
                    {i + 1}
                  </td>
                  <th scope="row" className={styles.tEntry}>
                    <EntryHead e={e} nodes={nodes} />
                  </th>
                  {fields.map((f) => (
                    <td key={f} className={fieldText(e.fields[f]).length <= 14 ? `${styles.tField} ${styles.short}` : styles.tField}>
                      {fieldText(e.fields[f])}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td colSpan={fields.length + 1} className={styles.tWords}>
                    <EntryWords e={e} nodes={nodes} />
                  </td>
                </tr>
              </tbody>
            ))}
          </table>
        </div>
      ) : (
        <ol className={styles.entries}>
          {list.entries.map((e, i) => (
            <li key={e.id} className={styles.entry}>
              <span className={styles.n} aria-hidden>{i + 1}</span>
              <div className={styles.entryBody}>
                <EntryHead e={e} nodes={nodes} />
                <EntryWords e={e} nodes={nodes} />
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function LeftOut({ list }: { list: Pick<ListDetail, "left_out"> }) {
  if (list.left_out.length === 0) return null;
  return (
    <section id="left-out">
      <h2>Considered and left out</h2>
      <ul className={styles.leftOut}>
        {list.left_out.map((l, i) => (
          <li key={l.id ?? `${i}`}>
            {l.id && l.text ? (
              <Link href={`/claims/${l.id}`}>{l.text}</Link>
            ) : l.name ? (
              <span>{l.name}</span>
            ) : (
              <span className={styles.gone}>A node no longer in the graph</span>
            )}
            <span className={styles.reason}>{l.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** How faithful the list is, and why: the Steward's judgment, with what moved under it since. */
export function ListJudgment({
  list, texts, noun = "list", of = "list",
}: {
  list: Pick<ListDetail, "assessment" | "fidelity" | "stale" | "changed_entries">;
  texts: Map<string, string>;
  noun?: string;
  of?: "list" | "timeline";
}) {
  const a = list.assessment;
  return (
      <section id="assessment">
        <h2>Assessment</h2>
        {list.stale && (
          <p className={styles.stale} role="status">
            <span className="sc">Stale</span>{" "}
            {list.changed_entries === 1
              ? `One entry has changed since this ${noun} was judged.`
              : `${list.changed_entries} entries have changed since this ${noun} was judged.`}{" "}
            The judgment below was made against the graph as it was; the entries show their verdicts as they are now.
          </p>
        )}
        {a ? (
          <div className="claim-assess">
            <span className="verdict-pair">
              <FidelityBadge fidelity={list.fidelity} size="lg" of={of} />
            </span>
            <span className="assess-when">
              last judged {fmtDate(a.assessed_at)}
              {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
            </span>
          </div>
        ) : (
          <p className={styles.empty}>Not yet judged.</p>
        )}
        {a?.summary && (
          <div className="assessment-body">
            <AssessmentText content={a.summary} texts={texts} />
          </div>
        )}
        {a?.gaps && (
          <p className={styles.gaps}>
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
  );
}

export function ListView({ detail, fixture = false }: { detail: ClaimDetail; fixture?: boolean }) {
  const { claim } = detail;
  const list = detail.list!;
  const texts = buildClaimTextMap(detail.tree);
  const nodes: Nodes = new Map((list.nodes ?? []).map((n) => [n.id, n]));
  for (const n of list.nodes ?? []) texts.set(n.id, n.text);

  return (
    <article className="col">
      <PageHead
        back={{ href: "/graph", label: "the graph" }}
        kicker="List"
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

      <Entries list={list} nodes={nodes} />

      <ListJudgment list={list} texts={texts} />

      <LeftOut list={list} />

      <ArtifactProvenance detail={detail} noun="list" />
      <div className="page-exits">
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={styles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="A list's entries meet criteria a reader can check: nodes of the graph, shown with their own verdicts, or things the graph holds no node for. It is judged for fidelity to those criteria, not for truth, and carries no weight as evidence (constitution §II.6)."
          href={DEFINED_IN.list}
        >
          What a list is
        </Term>
        .
      </p>
    </article>
  );
}

// The left margin of a list's page: its fidelity, and a jump-list.
export function ListRail({ detail }: { detail: ClaimDetail }) {
  const list = detail.list!;
  const f = isFidelity(list.fidelity) ? LIST_FIDELITY[list.fidelity] : null;
  const items: [string, string, number][] = [
    ["entries", "entr", list.entries.length],
    ["left-out", "left out", list.left_out.length],
  ];
  return (
    <aside className={styles.rail} aria-label="List">
      <span className="sc">List</span>
      <p className={styles.railFidelity}>
        {f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {list.stale && <span className={styles.railStale}> · stale</span>}
      </p>
      <ul className={styles.railList}>
        {items.filter(([, , n]) => n > 0).map(([id, label, n]) => (
          <li key={id}>
            <a href={`#${id}`}>
              <span className={styles.railN}>{n}</span> {id === "entries" ? (n === 1 ? "entry" : "entries") : label}
            </a>
          </li>
        ))}
      </ul>
      <SeveralCounted n={severalAmong(list.nodes ?? [])} of="entries" />
      <Spec list={list} title={detail.claim.text} />
    </aside>
  );
}
