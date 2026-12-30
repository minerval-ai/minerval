import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "../../auth";
import { accountApiConfigured, fetchAccount } from "../../lib/account-api";
import { owls } from "../../lib/account-format";
import { fmtDateLong } from "../../lib/format";
import { PUBLIC_API_BASE } from "../../lib/public-api";
import { fetchGraphGate, fetchYourGraph } from "../../lib/your-graph";
import { GoingOut } from "./graph/Gate";
import {
  additionHref,
  additionKind,
  additionTitle,
  changeLine,
  holdingLine,
  labelWord,
  readByAnyone,
  reviewWord,
  statusWord,
  type YourGraphAddition,
  type YourGraphView,
} from "../../lib/your-graph-words";
import { graphHref } from "@/lib/graph";
import { PageHead } from "@/components/PageHead";
import { graphLabelOptions } from "@/components/account/GraphLabelChoice";
import { AddMaterial } from "./AddMaterial";
import { AskForArtifact } from "./AskForArtifact";
import styles from "./home.module.css";

export const metadata: Metadata = { title: "Your graph · Minerval" };
export const dynamic = "force-dynamic";

// The signed-in home of the public site (docs/private-graphs.md, "Your
// graph"): what the person has asked, added and connected, and what the
// graph has since made of it. A signed-in visitor to / is sent here
// (proxy.open.ts); the public front page stays at /?front=1.
//
// It does not depend on the person holding anything private. Someone who has
// only ever used the public graph sees their additions and what changed
// under them; a private graph, where they have one, is one more place their
// material is filed, marked on each row.

function Where({ label, view }: { label: string; view: YourGraphView }) {
  return (
    <span className={readByAnyone(label) ? styles.where : `${styles.where} ${styles.wherePrivate}`}>
      {labelWord(label, view)}
    </span>
  );
}

function AdditionRow({ a, view }: { a: YourGraphAddition; view: YourGraphView }) {
  return (
    <li>
      <div className={styles.rowMeta}>
        <Where label={a.label} view={view} />
        <span>
          {additionKind(a.kind)}, {reviewWord(a.review_status)}
        </span>
        <span>{fmtDateLong(a.submitted_at)}</span>
      </div>
      <Link className={`${styles.rowText} plain`} href={additionHref(a)}>
        {additionTitle(a)}
      </Link>
    </li>
  );
}

export default async function YourGraphPage({ searchParams }: { searchParams: Promise<{ for?: string }> }) {
  const { for: addTo } = await searchParams;
  const session = await auth();
  if (!session?.externalId) redirect(`/signin?callbackUrl=${encodeURIComponent("/home")}`);

  if (!accountApiConfigured()) {
    return (
      <div className="col">
        <PageHead title="Your graph" lede="This site is not connected to the graph's API, so there is nothing to show here." />
      </div>
    );
  }

  let view: YourGraphView;
  try {
    view = await fetchYourGraph(session.externalId);
  } catch (err) {
    console.error("[home] your graph could not be read:", err);
    return (
      <div className="col">
        <PageHead
          title="Your graph"
          lede="What you have added could not be read just now. Nothing is lost; try again in a moment."
        />
        <p className={styles.foot}>
          <Link href="/?front=1">The public front page</Link> · <Link href="/account">Your account</Link>
        </p>
      </div>
    );
  }
  const account = await fetchAccount(session.externalId).catch(() => null);
  const cap = account?.entitlement.caps_owls?.source_ingest;
  const balance = account?.entitlement.owl_balance;
  const cost =
    `Reading a source is paid work: ${typeof cap === "number" ? `up to ${owls(cap)} ${cap === 1 ? "owl is" : "owls are"}` : "a ceiling of owls is"} held when you submit` +
    `${typeof balance === "number" ? ` (you have ${owls(balance)})` : ""}, the unused part returns, and all of it returns if the source is not admitted.`;

  const proposalCap = account?.entitlement.caps_owls?.claim_proposal;
  const artifactCost =
    `Writing an artifact is paid work: ${typeof proposalCap === "number" ? `up to ${owls(proposalCap)} ${proposalCap === 1 ? "owl is" : "owls are"}` : "a ceiling of owls is"} held when you ask` +
    `${typeof balance === "number" ? ` (you have ${owls(balance)})` : ""}, the unused part returns, and all of it returns if the proposal is not admitted.`;
  const options = graphLabelOptions(view.graphs);
  const { changes } = view;
  const keys = view.connections.api_keys.reduce((n, k) => n + k.keys, 0);
  const apps = view.connections.apps.reduce((n, a) => n + a.apps, 0);
  const privately = [...view.connections.api_keys, ...view.connections.apps].some((c) => !readByAnyone(c.label));
  const mcp = `${PUBLIC_API_BASE}/mcp`;
  // What each graph the person administers is about to propose: the wordings in their waiting time, which they can
  // still keep. A gate that cannot be read just now shows nothing here, and Review says so.
  const externalId = session.externalId;
  const goingOut = (
    await Promise.all(
      view.graphs
        .filter((g) => g.you_administer)
        .map((g) =>
          fetchGraphGate(externalId, g.id)
            .then((gate) => ({ graphId: g.id, there: gate.destination.in_words, going: gate.proposals.filter((p) => p.standing === "waiting_to_go") }))
            .catch(() => null)
        )
    )
  ).filter((g): g is NonNullable<typeof g> => g !== null && g.going.length > 0);

  // Someone with nothing here yet (nothing proposed or filed, no graph, no agent connected) is shown the three ways
  // to start and nothing else: the sections below would each be an empty list.
  const agents = keys + apps;
  if (view.recent.length === 0 && view.material.length === 0 && view.graphs.length === 0 && agents === 0) {
    return (
      <div className="col">
        <PageHead
          title="Your graph"
          lede="This page follows what you add to the graph and what changes beneath it. Three ways to start; each stands on its own."
        />
        <ol className={styles.start}>
          <li>
            <h2>Add something you are working from</h2>
            <p className={styles.note}>
              A paper, a report, a memo, a page. Minerval&rsquo;s agents read it, find the claims it turns on, and check
              them against the public graph.{" "}
              {view.may_make_graph
                ? "Filed for only you, it is kept in a private graph of your own, made now, and nobody else reads it."
                : "It is filed on the public graph, where what it says is assessed for everyone."}
            </p>
            <AddMaterial options={options} mayMakeGraph={view.may_make_graph} cost={cost} startAt={view.may_make_graph ? "only-you" : ""} />
          </li>
          <li>
            <h2>Give your own agent Minerval</h2>
            <p className={styles.note}>
              Claude, Claude Code, Cursor or any agent that speaks MCP connects to one address and works on the graph as
              you: it checks a claim before it relies on it, cites the graph&rsquo;s judgment, and adds what it finds.
              You approve it in the browser.
            </p>
            <code className={styles.code}>{`claude mcp add --transport http minerval ${mcp}`}</code>
            <p className={styles.note}>
              In Claude or another client, add a custom connector with the address <code>{mcp}</code>.{" "}
              <Link href="/docs/connect">Connecting, step by step</Link>
            </p>
          </li>
          <li>
            <h2>What do you wish someone would look into and write up?</h2>
            <p className={styles.note}>
              A question, or a claim you keep meeting and cannot check. The graph&rsquo;s assistant says what the graph
              already holds on it, and what it would take to have the rest assessed.
            </p>
            <form className={styles.ask} action="/ask" method="get">
              <input name="q" placeholder="A question or a claim" aria-label="A question or a claim to look into" autoComplete="off" required />
              <input type="hidden" name="send" value="1" />
              <button type="submit">Ask</button>
            </form>
          </li>
        </ol>
        <p className={styles.foot}>
          <Link href="/graph">Just browse the public graph</Link> · <Link href="/?front=1">The public front page</Link> ·{" "}
          <Link href="/account">Your account</Link>
        </p>
      </div>
    );
  }
  // What of the three ways to start is still untried, for someone who has begun.
  const untried = [
    view.graphs.length === 0 && view.may_make_graph ? <Link key="m" href="#material">add something for only you to read</Link> : null,
    agents === 0 ? <Link key="a" href="#agent">connect your own agent</Link> : null,
    view.recent.length === 0 ? <Link key="q" href="/ask">ask what you wish someone would look into</Link> : null,
  ].filter(Boolean);

  return (
    <div className="col">
      <PageHead title="Your graph" lede={holdingLine(view)} />
      {untried.length > 0 && (
        <p className={styles.note}>
          Not tried yet:{" "}
          {untried.map((u, i) => (
            <span key={i}>
              {i > 0 ? ", " : ""}
              {u}
            </span>
          ))}
          .
        </p>
      )}

      <form className={styles.ask} action="/ask" method="get">
        <input name="q" placeholder="Ask a question of the graph" aria-label="Ask a question of the graph" autoComplete="off" />
        <input type="hidden" name="send" value="1" />
        <button type="submit">Ask</button>
      </form>

      {goingOut.length > 0 && (
        <section className={styles.section} id="going-out">
          <div className={styles.sectionHead}>
            <h2>About to be proposed</h2>
            <span className={styles.aside}>
              <Link href="/gate">Review</Link> · <Link href="/gates">The boundary, and the waiting time</Link>
            </span>
          </div>
          {goingOut.map((g) => (
            <GoingOut key={g.graphId} graphId={g.graphId} going={g.going} there={g.there} mayKeep />
          ))}
        </section>
      )}

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2>{changes.following > 0 ? `Changed since ${fmtDateLong(changes.since)}` : "What has changed"}</h2>
          {changes.following > 0 && (
            <span className={styles.aside}>
              under {changes.following.toLocaleString("en-GB")} {changes.following === 1 ? "node" : "nodes"} your additions touch
            </span>
          )}
        </div>
        {changes.changes.length > 0 ? (
          <ul className={styles.rows}>
            {changes.changes.map((c) => (
              <li key={c.change_id}>
                <div className={styles.rowMeta}>
                  {c.status && <span className={`badge st-${c.status}`}>{statusWord(c.status)}</span>}
                  <span className={styles.move}>{changeLine(c)}</span>
                  <span>{fmtDateLong(c.at)}</span>
                </div>
                <Link className={`${styles.rowText} plain`} href={`/claims/${c.claim_id}`}>
                  {c.claim_text}
                </Link>
              </li>
            ))}
          </ul>
        ) : changes.following > 0 ? (
          <p className={styles.note}>
            No verdict has moved under the nodes your additions touch since then. A node is reassessed when its evidence
            changes; you can also <Link href="/mandates">fund work</Link> on what matters to you.
          </p>
        ) : (
          <p className={styles.note}>
            This fills in once something of yours is in the graph: the nodes you propose, the nodes your contributions
            are on, and the nodes read out of sources you file are followed here, with every change to them and to what
            lies beneath them.
          </p>
        )}
        {changes.has_more && <p className={styles.note}>Older changes since then are not shown.</p>}
      </section>

      <div className={styles.cols}>
        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2>Proposed and contributed</h2>
          </div>
          {view.recent.length > 0 ? (
            <ul className={styles.rows}>
              {view.recent.map((a) => (
                <AdditionRow key={a.contribution_id} a={a} view={view} />
              ))}
            </ul>
          ) : (
            <p className={styles.note}>
              Nothing yet. <Link href="/graph#propose">Propose a claim or a question</Link>, add evidence or an argument
              on any node&rsquo;s page, or file a source beside this.
            </p>
          )}
        </section>

        <section className={styles.section} id="material">
          <div className={styles.sectionHead}>
            <h2>Material</h2>
          </div>
          {view.material.length > 0 && (
            <ul className={styles.rows}>
              {view.material.map((a) => (
                <AdditionRow key={a.contribution_id} a={a} view={view} />
              ))}
            </ul>
          )}
          {/* A private graph's page sends a person here to add to it, with the choice made (?for=). */}
          <AddMaterial
            key={addTo ?? ""}
            options={options}
            mayMakeGraph={view.may_make_graph}
            cost={cost}
            startAt={options.some((o) => o.name === addTo) ? addTo : ""}
          />
        </section>

        <section className={styles.section} id="artifacts">
          <div className={styles.sectionHead}>
            <h2>Artifacts</h2>
          </div>
          <p className={styles.note}>
            An artifact is a document, a model, a list or a timeline that a Steward writes from the graph and keeps
            current as the graph changes. Name one, and send what you have for its Steward to read.
          </p>
          <AskForArtifact options={options} mayMakeGraph={view.may_make_graph} cost={artifactCost} />
        </section>
      </div>

      <section className={styles.section} id="agent">
        <div className={styles.sectionHead}>
          <h2>Your own agent</h2>
          <span className={styles.aside}>
            {keys + apps === 0
              ? "none connected"
              : [
                  apps > 0 ? `${apps} ${apps === 1 ? "application" : "applications"}` : null,
                  keys > 0 ? `${keys} ${keys === 1 ? "key" : "keys"}` : null,
                ]
                  .filter(Boolean)
                  .join(", ")}
          </span>
        </div>
        <p className={styles.note}>
          Any agent that speaks MCP (Claude, Claude Code, Cursor, your own) can work on the graph as you: read it, cite
          it, propose, contribute and fund. It connects to one address and you approve it in the browser.
          {options.length > 0 &&
            " When you approve it you choose whether it may also act as an organization of yours, and so read its private graph, or works inside one private graph, where what it adds stays."}
          {privately && " One of yours is connected inside a private graph."}
        </p>
        <code className={styles.code}>{`claude mcp add --transport http minerval ${mcp}`}</code>
        <p className={styles.note}>
          In Claude or another client, add a custom connector with the address <code>{mcp}</code>.{" "}
          <Link href="/docs/connect">Connecting, step by step</Link> · <Link href="/account#keys">Your keys and connected applications</Link>
        </p>
      </section>

      {(view.graphs.length > 0 || view.may_make_graph) && (
        <section className={styles.section} id="private">
          <div className={styles.sectionHead}>
            <h2>{view.graphs.length > 1 ? "Your private graphs" : "Your private graph"}</h2>
            {view.graphs.length > 0 && (
              <span className={styles.aside}>
                <Link href="/home/graph">Who reads it, and who is sent its text</Link> · <Link href="/gates">What leaves it</Link>
              </span>
            )}
          </div>
          {view.graphs.some((g) => g.kept === "not_started" || g.kept === "out_of_money") && (
            <p className={styles.note}>
              {view.graphs.some((g) => g.kept === "out_of_money")
                ? "Its upkeep has run out of money, so nothing is keeping it assessed. "
                : "Nothing is keeping it assessed yet: its upkeep waits until the graph has a mandate of its own. "}
              <Link href="/home/upkeep">Keeping it assessed</Link>
            </p>
          )}
          {view.graphs.length > 0 ? (
            <dl className={styles.facts}>
              {view.graphs.flatMap((g) =>
                g.labels.map((l) => (
                  <div key={l.name} style={{ display: "contents" }}>
                    <dt>
                      <Link href={graphHref(l.name)}>{labelWord(l.name, view)}</Link>
                    </dt>
                    <dd>
                      {l.nodes.toLocaleString("en-GB")} {l.nodes === 1 ? "node" : "nodes"},{" "}
                      {l.sources.toLocaleString("en-GB")} {l.sources === 1 ? "source" : "sources"}
                      {!l.is_base && l.description ? ` · ${l.description}` : ""}
                    </dd>
                  </div>
                ))
              )}
            </dl>
          ) : (
            <p className={styles.note}>
              You have none, and need none to use the graph. A private graph holds material only you read, assessed by
              the same agents under the same constitution, beside the public graph and reading it. Yours is made the
              first time you file something as &ldquo;Only you&rdquo; above.
            </p>
          )}
        </section>
      )}

      <p className={styles.foot}>
        <Link href="/?front=1">The public front page</Link> · <Link href="/account">Your account</Link> ·{" "}
        <Link href="/graph">The whole graph</Link>
      </p>
    </div>
  );
}
