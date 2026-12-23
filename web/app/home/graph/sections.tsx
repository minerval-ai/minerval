import { Fragment } from "react";
import Link from "next/link";
import { fmtDateLong } from "../../../lib/format";
import type { GraphGrant, GraphLogEntry, GraphUpkeep, PrivateGraph } from "../../../lib/your-graph";
import type { MemberView } from "../../../lib/organizations-api";
import { FundUpkeep, PaceUpkeep } from "./Upkeep";
import { DefineLabel, GrantReading, RemoveGrant } from "./Reading";
import styles from "../home.module.css";

// The sections of a private graph's pages on the public site
// (docs/private-graphs.md), each drawn for one graph: who reads it
// (/home/graph), what keeps it assessed (/home/upkeep), and its log and its
// export (/home/log). Its gate is on the gate's own pages, Review (/gate)
// and Boundaries (/gates), as a deployment's is.

const EVENT_WORDS: Record<string, string> = {
  graph_made: "Graph made",
  label_defined: "Label defined",
  label_read_added: "A label was made to read another",
  label_read_removed: "A label stopped reading another",
  provider_clearance_set: "Providers changed",
  granted: "Reading granted",
  removed: "Reading taken back",
  graph_gate_set: "Gate set",
  graph_gate_policy_saved: "Gate policy saved",
  graph_view_release_started: "A view began to be released",
  graph_view_release_ended: "A view stopped being released",
  graph_upkeep_started: "Upkeep started",
  graph_upkeep_funded: "Owls put into upkeep",
  graph_upkeep_pace_set: "Upkeep pace set",
};


function logLine(e: GraphLogEntry): string {
  const d = e.detail ?? {};
  if (e.event === "provider_clearance_set") {
    const on = (d.cleared ?? "").split("\n").filter(Boolean);
    const off = (d.no_longer_cleared ?? "").split("\n").filter(Boolean);
    return [on.length > 0 ? `cleared for ${on.join(", ")}` : null, off.length > 0 ? `no longer cleared for ${off.join(", ")}` : null]
      .filter(Boolean)
      .join("; ");
  }
  if (e.event === "granted" || e.event === "removed") return d.account ?? "";
  if (e.event === "graph_gate_set") {
    return [
      d.acts_in_public === "true" ? "its agents act on the public graph" : d.acts_in_public === "false" ? "its agents do not act on the public graph" : null,
      d.named_in_public === "true" ? "shown there by its owner's name" : d.named_in_public === "false" ? "shown there as a private graph" : null,
      d.declared_stake !== undefined ? (d.declared_stake ? `stake declared: ${d.declared_stake}` : "no stake declared") : null,
      d.mode === "redactor" ? "the Redactor decides" : d.mode === "person" ? "a person decides as well" : null,
      d.view_mode === "open"
        ? "views go as written"
        : d.view_mode === "redactor"
          ? "the Redactor decides each version of a view"
          : d.view_mode === "person"
            ? "a person decides each version of a view as well"
            : null,
    ]
      .filter(Boolean)
      .join("; ");
  }
  return "";
}

export function whose(g: PrivateGraph): string {
  return g.owner.kind === "organization" ? `${g.owner.display_name}’s private graph` : "Your private graph";
}


/** A graph's name as a heading, where a page lists more than one. */
export function GraphName({ graph, several }: { graph: PrivateGraph; several: boolean }) {
  if (!several) return null;
  return (
    <section className={styles.section}>
      <div className={styles.sectionHead}>
        <h2>{whose(graph)}</h2>
      </div>
    </section>
  );
}

export function Log({ log }: { log: GraphLogEntry[] }) {
  if (log.length === 0) return <p className={styles.note}>Nothing is on its log yet.</p>;
  return (
    <section className={styles.section}>
      <div className={styles.sectionHead}>
        <h2>Log</h2>
      </div>
      <ul className={styles.rows}>
        {log.slice(0, 80).map((e, n) => (
          <li key={n}>
            <div className={styles.rowMeta}>
              <span className={styles.move}>{EVENT_WORDS[e.event] ?? e.event.replace(/_/g, " ")}</span>
              <span>{logLine(e)}</span>
              <span>
                {fmtDateLong(e.at)}
                {e.by ? ` · ${e.by.display_name}` : ""}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

// The graph as a file (the API's GET /private-graphs/:graph_id/export),
// for its administrators: to keep, or to load into a deployment.
export function Elsewhere({ graph }: { graph: PrivateGraph }) {
  const narrower = graph.labels.some((l) => !l.is_base);
  return (
    <section className={styles.section} id="export">
      <div className={styles.sectionHead}>
        <h2>Taking it elsewhere</h2>
      </div>
      <p className={styles.note}>
        A file of what is filed here: its nodes, what joins them, the arguments, the documents with their text, the
        passages read from them and every judgment. Nodes of the public graph are not in it: the file refers to them, and
        a deployment that follows the public graph already holds them. {narrower ? "It holds the labels of this graph that you read. " : ""}
        The operator of a private deployment of Minerval that follows the public graph can load it there, and the
        graph is then that deployment&rsquo;s own. Exporting changes nothing here.
      </p>
      <p className={styles.note}>
        <a href={`/home/graph/export?graph=${graph.id}`} download>
          Download {whose(graph).replace(/^Your/, "your")}
        </a>
      </p>
    </section>
  );
}

// Who reads the graph beyond those who read it with no grant, and the
// narrower labels inside it. Shown to its administrators, who are the only
// ones who change either.
export function Readers({ graph, grants, members }: { graph: PrivateGraph; grants: GraphGrant[]; members: MemberView[] | null }) {
  const word = (name: string | null) => {
    const l = graph.labels.find((x) => x.name === name);
    return l ? (l.is_base ? "everything filed here" : l.local_name) : (name ?? "");
  };
  const base = graph.labels.find((l) => l.is_base);
  const organizations = graph.owner.kind === "organization";
  return (
    <section className={styles.section} id="readers">
      <div className={styles.sectionHead}>
        <h2>Who else reads it</h2>
        <span className={styles.aside}>{grants.length === 0 ? "nobody" : `${grants.length} ${grants.length === 1 ? "grant" : "grants"}`}</span>
      </div>
      <p className={styles.note}>
        {organizations
          ? `Every member of ${graph.owner.display_name} reads everything filed here at large. A narrower label is read only by the members it is granted to: the admin who defines it does not read it until an admin grants it to them.`
          : "You read every label of your graph. Anyone else reads only where you grant it, and stops when you remove the grant."}
      </p>
      {grants.length > 0 && (
        <ul className={styles.rows}>
          {grants.map((r) => (
            <li key={r.id}>
              <div className={styles.rowMeta}>
                <span className={styles.move}>{r.permission === "read_sources" ? "opens sources" : "reads"}</span>
                <span>
                  {r.account ? <Link href={`/contributors/${r.account.id}`}>{r.account.display_name || "an account"}</Link> : "an account"} · {word(r.label)}
                </span>
                <span>
                  {fmtDateLong(r.granted_at)}
                  {r.granted_by ? ` · ${r.granted_by.display_name}` : ""}
                </span>
                <RemoveGrant graphId={graph.id} grantId={r.id} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <details className={styles.more}>
        <summary>Grant reading</summary>
        <GrantReading
          graphId={graph.id}
          labels={graph.labels.filter((l) => !(organizations && l.is_base)).map((l) => ({ name: l.name, word: l.is_base ? "Everything filed here" : l.local_name }))}
          members={members ? members.map((m) => ({ id: m.account_id, name: m.display_name })) : null}
        />
        {organizations && graph.labels.length === 1 && <p className={styles.note}>Define a label first: every member already reads the graph at large.</p>}
      </details>
      {base && (
        <details className={styles.more}>
          <summary>Define a narrower label</summary>
          <DefineLabel graphId={graph.id} baseLabel={base.name} />
        </details>
      )}
    </section>
  );
}

// The mandate that keeps the graph assessed. It is shown before it exists,
// because "nothing here is being assessed" is what a person who has just
// added their first source most needs to be told, with the one act that
// changes it.
export function Kept({ graph, upkeep }: { graph: PrivateGraph; upkeep: GraphUpkeep }) {
  const m = upkeep.mandate;
  return (
    <section className={styles.section} id="upkeep">
      <div className={styles.sectionHead}>
        <h2>Keeping it assessed</h2>
        <span className={styles.aside}>{m ? (m.state === "running" && m.left_owls > 0 ? `${m.left_owls} owls left` : "out of money") : "not started"}</span>
      </div>
      {!m && (
        <p className={styles.note}>
          {upkeep.paid_by.kind === "organization"
            ? `Nothing yet. A source added here is read out of the owls its submission holds. What keeps the nodes it yields assessed after that is upkeep: reassessment when something under a node changes, curation, the consistency sweeps, and a watch on the public graph for changes that bear on what is here. A mandate of the graph's own pays for it, from owls one of ${upkeep.paid_by.display_name}'s admins puts in from its balance, spent no faster than the pace they set. Its Grantmaker decides what each owl goes on, and every decision is on the mandate's page.`
            : "Nothing yet. A source you add is read out of the owls its submission holds. What keeps the nodes it yields assessed after that is upkeep: reassessment when something under a node changes, curation, the consistency sweeps, and a watch on the public graph for changes that bear on what is here. A mandate of the graph's own pays for it, from owls you put in, spent no faster than the pace you set. Its Grantmaker decides what each owl goes on, and every decision is on the mandate's page."}
        </p>
      )}
      {m && (
        <>
          <p className={styles.note}>{m.in_words}</p>
          <dl className={styles.facts}>
            <>
              <dt>Put in</dt>
              <dd>
                {m.put_in_owls} owls since {fmtDateLong(m.started_at)}, {m.left_owls} left
              </dd>
            </>
            <>
              <dt>Pace</dt>
              <dd>{m.owls_per_day !== null ? `at most ${m.owls_per_day} owls a day` : m.pace_in_words}</dd>
            </>
            <>
              <dt>Terms</dt>
              <dd>
                {m.objective} <Link href={`/mandates/${m.id}`}>The mandate and what it has paid for</Link>
              </dd>
            </>
            {m.lookouts.map((l) => (
              <Fragment key={l.id}>
                <dt>Lookout</dt>
                <dd>
                  {l.title}
                  {l.budget_owls > 0 ? `, with ${l.budget_owls} owls in its charge` : ", with no budget yet: it is given one the next time owls are put in"}
                </dd>
              </Fragment>
            ))}
          </dl>
        </>
      )}
      {upkeep.you_pay && (
        <>
          <FundUpkeep graphId={graph.id} started={Boolean(m)} balance={upkeep.your_balance_owls} whose={upkeep.paid_by.kind === "organization" ? `${upkeep.paid_by.display_name}’s` : "Your"} startingPerDay={upkeep.starting_owls_per_day} />
          {m && <PaceUpkeep graphId={graph.id} perDay={m.owls_per_day} />}
        </>
      )}
    </section>
  );
}
