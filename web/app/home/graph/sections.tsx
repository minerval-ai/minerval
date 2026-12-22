import { Fragment } from "react";
import Link from "next/link";
import { fmtDateLong } from "../../../lib/format";
import type { GraphGate, GraphGrant, GraphLogEntry, GraphProposal, GraphUpkeep, PrivateGraph, ViewRelease } from "../../../lib/your-graph";
import type { MemberView } from "../../../lib/organizations-api";
import { DecideProposal, DecideView, GateSetting, GoingOut, PolicyEditor, ViewModeSetting } from "./Gate";
import { FundUpkeep, PaceUpkeep } from "./Upkeep";
import { DefineLabel, GrantReading, RemoveGrant } from "./Reading";
import styles from "../home.module.css";

// The sections of a private graph's pages on the public site
// (docs/private-graphs.md), each drawn for one graph: who reads it
// (/home/graph), what waits at its gate (/home/review), how the gate is set
// and the policy the Redactor works under (/home/boundary), what keeps it
// assessed (/home/upkeep), and its log and its export (/home/log).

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

export function waitingAt(gate: GraphGate): { waiting: GraphProposal[]; going: GraphProposal[]; rest: GraphProposal[] } {
  return {
    waiting: gate.proposals.filter((p) => WAITS_ON_A_PERSON.has(p.standing)),
    going: gate.proposals.filter((p) => p.standing === "waiting_to_go"),
    rest: gate.proposals.filter((p) => !WAITS_ON_A_PERSON.has(p.standing) && p.standing !== "waiting_to_go"),
  };
}

/** The standings at which a version of a view is a person's to decide. */
const VIEW_WAITS = new Set(["waiting_on_you", "referred_to_you", "passages_removed", "held", "waiting_to_go"]);
export const viewsWaiting = (gate: GraphGate): ViewRelease[] => (gate.views ?? []).filter((v) => v.releasing && VIEW_WAITS.has(v.standing));

/** Where one view's release stands, what the gate said of its last version, and what a person may do with it. */
export function ViewStanding({ graphId, view, mayDecide }: { graphId: string; view: ViewRelease; mayDecide: boolean }) {
  return (
    <>
      <div className={styles.rowMeta}>
        <span className={styles.move}>{view.releasing ? view.in_words : "No later version is released."}</span>
        {view.goes_at && <span>goes {fmtDateLong(view.goes_at)}</span>}
        {view.serving && (
          <a href={view.page_url}>
            What anyone reads now, released {fmtDateLong(view.serving.released_at)}
          </a>
        )}
      </div>
      {view.releasing &&
        view.notes.map((n, i) => (
          <span key={i} className={styles.proposalNote}>
            {n.part.charAt(0).toUpperCase() + n.part.slice(1)}: {n.what}
            {n.passage && <> &ldquo;{n.passage}&rdquo;</>}
          </span>
        ))}
      {mayDecide && view.releasing && VIEW_WAITS.has(view.standing) && <DecideView graphId={graphId} viewId={view.view_id} standing={view.standing} />}
    </>
  );
}

function ViewRows({ graph, gate, views }: { graph: PrivateGraph; gate: GraphGate; views: ViewRelease[] }) {
  return (
    <ul className={styles.rows}>
      {views.map((v) => (
        <li key={v.view_id}>
          <Link className={styles.rowText} href={`/claims/${v.view_id}`}>
            {v.title}
          </Link>
          <ViewStanding graphId={graph.id} view={v} mayDecide={gate.you_administer} />
        </li>
      ))}
    </ul>
  );
}

// What leaves the graph: the wording of a node made in it, offered through
// the graph's gate as a proposal, and a view its administrators release.
// The section says so whether or not either is on, since "nothing" is the
// answer a person who keeps private material here most needs to be able to
// read.
export function Boundary({ graph, gate }: { graph: PrivateGraph; gate: GraphGate }) {
  const there = gate.destination.in_words;
  const { waiting, going, rest } = waitingAt(gate);
  const views = gate.views ?? [];
  const releasing = views.filter((v) => v.releasing);
  const count = (standing: string) => rest.filter((p) => p.standing === standing).length;
  const tally = Array.from(new Set(rest.map((p) => p.standing))).map((s) => ({ standing: s, words: rest.find((p) => p.standing === s)!.in_words, n: count(s) }));
  return (
    <>
      {(waiting.length > 0 || going.length > 0 || viewsWaiting(gate).length > 0) && (
        <p className={styles.callout}>
          {[
            waiting.length > 0 ? `${waiting.length} ${waiting.length === 1 ? "wording waits" : "wordings wait"} for ${gate.you_administer ? "your" : "an administrator’s"} decision` : null,
            going.length > 0 ? `${going.length} ${going.length === 1 ? "is" : "are"} in ${going.length === 1 ? "its" : "their"} waiting time` : null,
            viewsWaiting(gate).length > 0 ? `${viewsWaiting(gate).length} ${viewsWaiting(gate).length === 1 ? "view has a version" : "views have a version"} at the gate` : null,
          ]
            .filter(Boolean)
            .join(", and ")}
          . <Link href="/home/review">Open Review</Link>
        </p>
      )}
      <section className={styles.section} id="gate">
        <div className={styles.sectionHead}>
          <h2>What leaves this graph</h2>
          <span className={styles.aside}>{gate.proposes_new_nodes ? `since ${fmtDateLong(gate.proposes_since ?? "")}` : releasing.length > 0 ? "views" : "nothing"}</span>
        </div>
        <p className={styles.note}>
          {gate.proposes_new_nodes
            ? `The wording of each node made here is offered to ${there} as a proposal, and ${releasing.length > 0 ? "nothing else of the node" : "nothing else leaves"}: not a document, a passage, a judgment made here, or who added what. A proposal that review there admits becomes a node everyone reads, and the node here becomes that node; it is not taken back afterwards.`
            : `${releasing.length > 0 ? "Only the views below. " : "Nothing. "}The graph can offer the wording of each node made here to ${there} as a proposal, so that it is assessed for everyone and what is kept here rests on the node everyone reads. Only the wording would go.`}
        </p>
        <GateSetting graphId={graph.id} proposes={gate.proposes_new_nodes} mode={gate.mode} waitHours={gate.wait_hours} there={there} mayChange={gate.you_administer} />
        <dl className={styles.facts}>
          {gate.acts_as && (
            <>
              <dt>Named there as</dt>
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
      </section>
      {gate.view_mode && (
        <section className={styles.section} id="views">
          <div className={styles.sectionHead}>
            <h2>Views it releases</h2>
            <span className={styles.aside}>{releasing.length === 0 ? "none" : releasing.length}</span>
          </div>
          <p className={styles.note}>
            A view can be released from its page. Anyone then reads it at an address of its own, as this graph&rsquo;s assessment and not
            as {there}&rsquo;s: its title, specification and content, the wording and judgment of each node in it, and what its
            Steward says of it. It goes whole or not at all, each version in its turn, and cannot be taken back.
          </p>
          {views.length > 0 && <ViewRows graph={graph} gate={gate} views={views} />}
          <ViewModeSetting graphId={graph.id} mode={gate.view_mode} mayChange={gate.you_administer} />
        </section>
      )}
      {gate.boundaries.map((b) => (
        <section className={styles.section} key={b.label} id={gate.boundaries.length === 1 ? "policy" : `policy-${b.local_name}`}>
          <div className={styles.sectionHead}>
            <h2>What the policy protects{gate.boundaries.length > 1 ? `: ${b.local_name}` : ""}</h2>
            <span className={styles.aside}>
              {b.policy.starting_text ? "the policy a graph starts with" : `version ${b.policy.version}, saved ${fmtDateLong(b.policy.saved_at)}`}
            </span>
          </div>
          <p className={styles.note}>
            The Redactor works under this policy: it removes what the policy covers from a wording or a view, or holds it
            back, and asks {gate.you_administer ? "you" : "the graph’s administrators"} where the policy says to.
          </p>
          <dl className={styles.policyList}>
            {b.policy.categories.map((c) => (
              <div key={c.name}>
                <dt>{c.name}</dt>
                <dd>
                  {c.covers}
                  {c.examples ? ` ${c.examples}` : ""}
                </dd>
              </div>
            ))}
            {b.policy.refer_when.length > 0 && (
              <div>
                <dt>It asks {gate.you_administer ? "you" : "the graph’s administrators"} when</dt>
                <dd>
                  <ul>
                    {b.policy.refer_when.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
          {gate.you_administer && (
            <details className={styles.more}>
              <summary>Change the policy</summary>
              <PolicyEditor graphId={graph.id} label={b.label} categories={b.policy.categories} referWhen={b.policy.refer_when} />
            </details>
          )}
        </section>
      ))}
      {tally.length > 0 && (
        <section className={styles.section} id="so-far">
          <div className={styles.sectionHead}>
            <h2>So far</h2>
            <span className={styles.aside}>
              <Link href="/home/review#decided">Each one</Link>
            </span>
          </div>
          <dl className={styles.facts}>
            {tally.map((t) => (
              <Fragment key={t.standing}>
                <dt>{t.n.toLocaleString("en-GB")}</dt>
                <dd>{t.words}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      )}
    </>
  );
}

// What waits at the graph's gate: the wordings a person is asked about,
// the ones in their waiting time, and where every earlier one went.
export function Review({ graph, gate }: { graph: PrivateGraph; gate: GraphGate }) {
  const there = gate.destination.in_words;
  const { waiting, going, rest } = waitingAt(gate);
  const views = viewsWaiting(gate);
  return (
    <>
      {views.length > 0 && (
        <section className={styles.section} id="views">
          <div className={styles.sectionHead}>
            <h2>Views at the gate</h2>
            <span className={styles.aside}>{views.length}</span>
          </div>
          <p className={styles.note}>A version of a view goes whole or not at all. What is released is read by anyone and cannot be taken back.</p>
          <ViewRows graph={graph} gate={gate} views={views} />
        </section>
      )}
      <section className={styles.section} id="waiting">
        <div className={styles.sectionHead}>
          <h2>Waiting on {gate.you_administer ? "you" : "the graph’s administrators"}</h2>
          <span className={styles.aside}>{waiting.length === 0 ? "nothing" : waiting.length}</span>
        </div>
        {waiting.length === 0 ? (
          <p className={styles.note}>
            {gate.proposes_new_nodes
              ? "Nothing waits. A wording comes here when the Redactor is unsure or the policy says to ask, and every one does where a person decides each."
              : `No wording waits, and none is offered to ${there}.`}{" "}
            <Link href="/home/boundary">The boundary</Link>
          </p>
        ) : (
          <>
            <p className={styles.note}>What is proposed cannot be taken back.</p>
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
      </section>
      {going.length > 0 && (
        <section className={styles.section} id="going-out">
          <div className={styles.sectionHead}>
            <h2>About to be proposed</h2>
            <span className={styles.aside}>{going.length}</span>
          </div>
          <GoingOut graphId={graph.id} going={going} there={there} mayKeep={gate.you_administer} />
        </section>
      )}
      {rest.length > 0 && (
        <section className={styles.section} id="decided">
          <div className={styles.sectionHead}>
            <h2>Decided</h2>
            <span className={styles.aside}>{rest.length}</span>
          </div>
          <ul className={styles.rows}>
            {rest.slice(0, 100).map((p) => (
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
        </section>
      )}
    </>
  );
}
