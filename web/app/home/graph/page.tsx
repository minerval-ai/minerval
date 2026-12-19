import { Fragment } from "react";
import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { accountApiConfigured } from "../../../lib/account-api";
import { fmtDateLong } from "../../../lib/format";
import { fetchGraphGate, fetchGraphLog, fetchGraphUpkeep, listMyGraphs, type GraphGate, type GraphLogEntry, type GraphUpkeep, type PrivateGraph } from "../../../lib/your-graph";
import { PageHead } from "@/components/PageHead";
import { DecideProposal, GateSetting } from "./Gate";
import { FundUpkeep, PaceUpkeep } from "./Upkeep";
import { Providers } from "./Providers";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Your private graph · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// The settings of the private graphs a person belongs to on the public site
// (docs/private-graphs.md): each label with who reads it and which model
// providers and outside services are sent its text, what leaves the graph
// through its gate, and the graph's own log. Labels, pairs, grants and the
// gate's policy are made through the API for now; this page shows them and
// changes the providers and the gate's setting.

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
  graph_upkeep_started: "Upkeep started",
  graph_upkeep_funded: "Owls put into upkeep",
  graph_upkeep_pace_set: "Upkeep pace set",
};

/** The standings at which a wording waits on a person. */
const WAITS_ON_A_PERSON = new Set(["waiting_on_you", "referred_to_you", "held"]);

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
      d.proposes_new_nodes === "true" ? "new nodes' wording is offered" : d.proposes_new_nodes === "false" ? "nothing is offered" : null,
      d.mode === "redactor" ? "the Redactor decides" : d.mode === "person" ? "a person decides as well" : null,
    ]
      .filter(Boolean)
      .join("; ");
  }
  return "";
}

function whose(g: PrivateGraph): string {
  return g.owner.kind === "organization" ? `${g.owner.display_name}’s private graph` : "Your private graph";
}

export default async function PrivateGraphPage() {
  const session = await auth();
  if (!session?.externalId) redirect(`/signin?callbackUrl=${encodeURIComponent("/home/graph")}`);
  const externalId = session.externalId;
  const graphs = accountApiConfigured() ? await listMyGraphs(externalId).catch(() => [] as PrivateGraph[]) : [];
  const logs = await Promise.all(
    graphs.map((g) => (g.you_administer ? fetchGraphLog(externalId, g.id).catch(() => [] as GraphLogEntry[]) : Promise.resolve([] as GraphLogEntry[])))
  );

  const gates = await Promise.all(graphs.map((g) => fetchGraphGate(externalId, g.id).catch(() => null as GraphGate | null)));
  const upkeeps = await Promise.all(graphs.map((g) => fetchGraphUpkeep(externalId, g.id).catch(() => null as GraphUpkeep | null)));

  if (graphs.length === 0) {
    return (
      <div className="col">
        <PageHead
          back={{ href: "/home", label: "Your graph" }}
          title="Your private graph"
          lede="You have no private graph. One is made the first time you file something for only you to read."
        />
        <p className={styles.note}>
          <Link href="/home#material">Add material</Link>
        </p>
      </div>
    );
  }

  return (
    <div className="col">
      <PageHead
        back={{ href: "/home", label: "Your graph" }}
        title={graphs.length === 1 ? whose(graphs[0]!) : "Your private graphs"}
        lede="Who reads what is filed here, which model providers and outside services are sent its text when the graph's agents work on it, and what leaves it."
      />
      {graphs.map((g, i) => (
        <div key={g.id}>
          {graphs.length > 1 && (
            <section className={styles.section}>
              <div className={styles.sectionHead}>
                <h2>{whose(g)}</h2>
              </div>
            </section>
          )}
          {g.labels.map((l) => (
            <section className={styles.section} key={l.name}>
              <div className={styles.sectionHead}>
                <h2>{l.is_base ? "Everything filed here" : l.local_name}</h2>
                <span className={styles.aside}>made {fmtDateLong(l.created_at)}</span>
              </div>
              <dl className={styles.facts}>
                <dt>Read by</dt>
                <dd>
                  {g.owner.kind === "organization"
                    ? l.is_base
                      ? `Every member of ${g.owner.display_name}, and anyone its admins grant reading to`
                      : `Whoever ${g.owner.display_name}’s admins grant reading to`
                    : "You, and anyone you grant reading to"}
                </dd>
                {!l.is_base && l.description && (
                  <>
                    <dt>Described as</dt>
                    <dd>{l.description}</dd>
                  </>
                )}
                {l.reads.length > 0 && (
                  <>
                    <dt>Also reads</dt>
                    <dd>{l.reads.map((r) => g.labels.find((x) => x.name === r)?.local_name ?? r).join(", ")}</dd>
                  </>
                )}
              </dl>
              <p className={styles.note}>
                {g.providers_fixed
                  ? "Whoever runs this site fixed in its settings which of these are sent each label's text, so it is not changed here."
                  : g.you_administer
                    ? "The graph's agents read, extract and assess what is filed here by sending its text to the ones ticked. Untick one and no work at this label is sent to it; with no model provider ticked, nothing here is assessed."
                    : "The graph's agents send the text filed here to the ones ticked. Its administrators choose them."}
              </p>
              <Providers
                graphId={g.id}
                label={l.name}
                cleared={l.providers}
                here={g.providers_here}
                fixed={g.providers_fixed}
                mayChange={g.you_administer}
              />
            </section>
          ))}
          {upkeeps[i] && <Kept graph={g} upkeep={upkeeps[i]!} />}
          {gates[i] && <Leaves graph={g} gate={gates[i]!} />}
          {logs[i]!.length > 0 && (
            <section className={styles.section}>
              <div className={styles.sectionHead}>
                <h2>Log</h2>
              </div>
              <ul className={styles.rows}>
                {logs[i]!.slice(0, 40).map((e, n) => (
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
          )}
        </div>
      ))}
    </div>
  );
}

// What leaves the graph. One thing can: the wording of a node made in it,
// offered through the graph's gate as a proposal. The section says so
// whether or not the flow is on, since "nothing" is the answer a person
// who keeps private material here most needs to be able to read.
function Leaves({ graph, gate }: { graph: PrivateGraph; gate: GraphGate }) {
  const there = gate.destination.in_words;
  const policy = gate.boundaries[0]?.policy;
  const waiting = gate.proposals.filter((p) => WAITS_ON_A_PERSON.has(p.standing));
  const rest = gate.proposals.filter((p) => !WAITS_ON_A_PERSON.has(p.standing));
  return (
    <section className={styles.section} id="gate">
      <div className={styles.sectionHead}>
        <h2>What leaves this graph</h2>
        <span className={styles.aside}>{gate.proposes_new_nodes ? `since ${fmtDateLong(gate.proposes_since ?? "")}` : "nothing"}</span>
      </div>
      <p className={styles.note}>
        {gate.proposes_new_nodes
          ? `The wording of each node made here is offered to ${there} as a proposal, and nothing else leaves: not a document, a passage, a judgment made here, or who added what. A proposal that review there admits becomes a node everyone reads, and the node here becomes that node; it is not taken back afterwards.`
          : `Nothing. The graph can offer the wording of each node made here to ${there} as a proposal, so that it is assessed for everyone and what is kept here rests on the node everyone reads. Only the wording would go.`}
      </p>
      <GateSetting graphId={graph.id} proposes={gate.proposes_new_nodes} mode={gate.mode} there={there} mayChange={gate.you_administer} />
      <dl className={styles.facts}>
        {gate.acts_as && (
          <>
            <dt>Proposes as</dt>
            <dd>
              <Link href={`/contributors/${gate.acts_as.contributor_id}`}>{gate.acts_as.name}</Link>, a name that says nothing of whose graph it is
            </dd>
          </>
        )}
        {gate.proposes_new_nodes && (
          <>
            <dt>The Redactor&rsquo;s run</dt>
            <dd>
              About {gate.redactor_run_estimate_owls} owls for the wordings of one look, paid from{" "}
              {graph.owner.kind === "organization" ? `${graph.owner.display_name}’s` : "your"} balance. With too little there, they wait.
            </dd>
          </>
        )}
      </dl>
      {policy && (
        <details className={styles.policy}>
          <summary>
            The policy the Redactor works under{policy.starting_text ? " (the one a graph starts with)" : `, version ${policy.version}`}
          </summary>
          <dl>
            {policy.categories.map((c) => (
              <div key={c.name}>
                <dt>{c.name}</dt>
                <dd>
                  {c.covers}
                  {c.examples ? ` ${c.examples}` : ""}
                </dd>
              </div>
            ))}
            {policy.refer_when.length > 0 && (
              <div>
                <dt>It asks {gate.you_administer ? "you" : "the graph’s administrators"} when</dt>
                <dd>
                  <ul>
                    {policy.refer_when.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
        </details>
      )}
      {waiting.length > 0 && (
        <>
          <p className={styles.note}>Waiting on {gate.you_administer ? "you" : "the graph’s administrators"}. What is proposed cannot be taken back.</p>
          <ul className={styles.rows}>
            {waiting.map((p) => (
              <li key={p.id}>
                <div className={styles.rowMeta}>
                  <span className={styles.move}>{p.in_words}</span>
                  <span>{p.node_kind}</span>
                </div>
                <Link className={styles.rowText} href={`/claims/${p.node_id}`}>
                  {p.text}
                </Link>
                {p.reads_at_gate && <span className={styles.asLeft}>As the Redactor left it: {p.reads_at_gate}</span>}
                {p.note && <span className={styles.proposalNote}>{p.note}</span>}
                {gate.you_administer && <DecideProposal graphId={graph.id} proposalId={p.id} there={there} held={p.standing === "held"} />}
              </li>
            ))}
          </ul>
        </>
      )}
      {rest.length > 0 && (
        <ul className={styles.rows}>
          {rest.slice(0, 40).map((p) => (
            <li key={p.id}>
              <div className={styles.rowMeta}>
                <span className={styles.move}>{p.in_words}</span>
                <span>{p.node_kind}</span>
                <span>offered {fmtDateLong(p.offered_at)}</span>
                {p.contribution_id && <Link href={`/contributions/${p.contribution_id}`}>the proposal and its review</Link>}
              </div>
              <Link className={styles.rowText} href={`/claims/${p.became_node_id ?? p.node_id}`}>
                {p.text}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// The mandate that keeps the graph assessed. It is shown before it exists,
// because "nothing here is being assessed" is what a person who has just
// added their first source most needs to be told, with the one act that
// changes it.
function Kept({ graph, upkeep }: { graph: PrivateGraph; upkeep: GraphUpkeep }) {
  const m = upkeep.mandate;
  return (
    <section className={styles.section} id="upkeep">
      <div className={styles.sectionHead}>
        <h2>Keeping it assessed</h2>
        <span className={styles.aside}>{m ? (m.state === "running" && m.left_owls > 0 ? `${m.left_owls} owls left` : "out of money") : "not started"}</span>
      </div>
      {!m && (
        <p className={styles.note}>
          {upkeep.not_offered ??
            "Nothing yet. A source you add is read out of the owls its submission holds. What keeps the nodes it yields assessed after that is upkeep: reassessment when something under a node changes, curation, the consistency sweeps, and a watch on the public graph for changes that bear on what is here. A mandate of the graph's own pays for it, from owls you put in, spent no faster than the pace you set. Its Grantmaker decides what each owl goes on, and every decision is on the mandate's page."}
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
      {upkeep.you_pay && !upkeep.not_offered && (
        <>
          <FundUpkeep graphId={graph.id} started={Boolean(m)} balance={upkeep.your_balance_owls} startingPerDay={upkeep.starting_owls_per_day} />
          {m && <PaceUpkeep graphId={graph.id} perDay={m.owls_per_day} />}
        </>
      )}
    </section>
  );
}
