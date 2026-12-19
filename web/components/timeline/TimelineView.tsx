import { SeveralCounted, severalAmong } from "@/components/SeveralAssessments";
import type { ClaimDetail, PresentedNode, TimelineDetail, TimelineEntry } from "@/lib/types";
import { DEFINED_IN, LIST_FIDELITY, isFidelity } from "@/lib/ontology";
import { buildClaimTextMap } from "@/lib/claim-links";
import { whenWords, yearLabel, yearOf } from "@/lib/timeline-dates";
import { Importance } from "@/components/Assessment";
import { Term } from "@/components/Term";
import { Contribute } from "@/components/claim/Contribute";
import { CiteClaim } from "@/components/claim/CiteClaim";
import { PageHead } from "@/components/PageHead";
import { EntryHead, EntryWords, LeftOut, ListJudgment } from "@/components/list/ListView";
import listStyles from "@/components/list/list.module.css";
import styles from "./timeline.module.css";
import { ArtifactProvenance } from "@/components/artifact/ArtifactProvenance";

// A timeline's page (constitution §II.6, #1357). It leads with the events in
// the order of their dates, down a rule: each its date at the precision the
// Steward gave it and what qualifies it, a dot for a day or a month or a year
// and a bar for a period, then the event, a node with its own verdict or a
// thing named with what the Steward wrote of it. Then how faithful the
// timeline is, then what was considered and left out; the specification is in
// the rail. As on a list's page, the timeline's own marks are ink and the
// status colours are its entries'.

function fmtDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? "–"
    : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

type Nodes = Map<string, PresentedNode>;

function Event({ e, nodes }: { e: TimelineEntry; nodes: Nodes }) {
  const period = !!e.ends_on && e.ends_on !== e.starts_on;
  return (
    <li className={`${styles.event}${period ? ` ${styles.period}` : ""}`}>
      <p className={styles.when}>
        <time dateTime={e.starts_on.startsWith("-") ? undefined : e.starts_on}>{whenWords(e.starts_on, e.ends_on)}</time>
        {e.date_note && <span className={styles.dateNote}>{e.date_note}</span>}
      </p>
      <span className={styles.track} aria-hidden>
        <span className={styles.mark} />
      </span>
      <div className={styles.what}>
        <EntryHead e={e} nodes={nodes} noun="timeline" />
        <EntryWords e={e} nodes={nodes} noun="timeline" />
      </div>
    </li>
  );
}

function Events({ timeline, nodes }: { timeline: TimelineDetail; nodes: Nodes }) {
  const rows: React.ReactNode[] = [];
  let year: number | null = null;
  for (const e of timeline.entries) {
    const y = yearOf(e.starts_on);
    if (y !== null && y !== year) {
      rows.push(
        <li key={`y${y}`} className={styles.year} aria-hidden>
          <span className={styles.yearLabel}>{yearLabel(y)}</span>
          <span className={styles.track}>
            <span className={styles.yearTick} />
          </span>
          <span />
        </li>,
      );
      year = y;
    }
    rows.push(<Event key={e.id} e={e} nodes={nodes} />);
  }
  return (
    <section id="events">
      <h2>
        Events <span className={listStyles.count}>{timeline.entries.length}</span>
      </h2>
      {timeline.entries.length === 0 ? (
        <p className={listStyles.empty}>Nothing is on the timeline yet.</p>
      ) : (
        <ol className={styles.timeline}>{rows}</ol>
      )}
    </section>
  );
}

function Spec({ timeline, title }: { timeline: TimelineDetail; title: string }) {
  const spec = timeline.spec;
  if (!spec) return null;
  const words = spec.statement && spec.statement.trim() !== title.trim() ? spec.statement : null;
  return (
    <dl id="criteria" className={listStyles.railSpec} aria-label="What the timeline is">
      {words && (
        <>
          <dt>Specification</dt>
          <dd>{words}</dd>
        </>
      )}
      {spec.purpose && spec.inclusion ? (
        <>
          <dt>Of</dt>
          <dd>{spec.purpose}</dd>
          {spec.span && (
            <>
              <dt>Span</dt>
              <dd>{spec.span}</dd>
            </>
          )}
          <dt>Includes</dt>
          <dd>{spec.inclusion}</dd>
        </>
      ) : (
        <>
          <dt>Criteria</dt>
          <dd className={listStyles.unwritten}>not yet written out</dd>
        </>
      )}
      {spec.exclusion && (
        <>
          <dt>Excludes</dt>
          <dd>{spec.exclusion}</dd>
        </>
      )}
      {spec.entry_description && (
        <>
          <dt>An event is</dt>
          <dd>{spec.entry_description}</dd>
        </>
      )}
    </dl>
  );
}

export function TimelineView({ detail, fixture = false }: { detail: ClaimDetail; fixture?: boolean }) {
  const { claim } = detail;
  const timeline = detail.timeline!;
  const texts = buildClaimTextMap(detail.tree);
  const nodes: Nodes = new Map((timeline.nodes ?? []).map((n) => [n.id, n]));
  for (const n of timeline.nodes ?? []) texts.set(n.id, n.text);

  return (
    <article className="col">
      <PageHead
        back={{ href: "/graph", label: "the graph" }}
        kicker="Timeline"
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

      <Events timeline={timeline} nodes={nodes} />

      <ListJudgment list={timeline} texts={texts} noun="timeline" of="timeline" />

      <LeftOut list={timeline} />

      <ArtifactProvenance detail={detail} noun="timeline" />
      <div className="page-exits">
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={listStyles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="A timeline's events meet criteria a reader can check and stand in the order of their dates, each dated as precisely as the evidence allows: nodes of the graph, shown with their own verdicts, or things the graph holds no node for. It is judged for fidelity to those criteria, not for truth, and carries no weight as evidence (constitution §II.6)."
          href={DEFINED_IN.artifact}
        >
          What a timeline is
        </Term>
        .
      </p>
    </article>
  );
}

// The left margin of a timeline's page: its fidelity, a jump-list and its specification.
export function TimelineRail({ detail }: { detail: ClaimDetail }) {
  const timeline = detail.timeline!;
  const f = isFidelity(timeline.fidelity) ? LIST_FIDELITY[timeline.fidelity] : null;
  const n = timeline.entries.length;
  const left = timeline.left_out.length;
  return (
    <aside className={listStyles.rail} aria-label="Timeline">
      <span className="sc">Timeline</span>
      <p className={listStyles.railFidelity}>
        {f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        {timeline.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        {n > 0 && (
          <li>
            <a href="#events">
              <span className={listStyles.railN}>{n}</span> {n === 1 ? "event" : "events"}
            </a>
          </li>
        )}
        {left > 0 && (
          <li>
            <a href="#left-out">
              <span className={listStyles.railN}>{left}</span> left out
            </a>
          </li>
        )}
      </ul>
      <SeveralCounted n={severalAmong(timeline.nodes ?? [])} of="entries" />
      <Spec timeline={timeline} title={detail.claim.text} />
    </aside>
  );
}
