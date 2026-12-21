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

export default async function YourGraphPage() {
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
  // still keep. A gate that cannot be read just now shows nothing here, and /home/graph says so.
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

  return (
    <div className="col">
      <PageHead title="Your graph" lede={holdingLine(view)} />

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
              <Link href="/home/graph#gate">What leaves your graph, and the waiting time</Link>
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
          <AddMaterial options={options} mayMakeGraph={view.may_make_graph} cost={cost} />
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
            " When you approve it you choose where it works: on the public graph, or inside a private graph of yours, where what it adds stays."}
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
                <Link href="/home/graph">Who reads it, and who is sent its text</Link>
              </span>
            )}
          </div>
          {view.graphs.some((g) => g.kept === "not_started" || g.kept === "out_of_money") && (
            <p className={styles.note}>
              {view.graphs.some((g) => g.kept === "out_of_money")
                ? "Its upkeep has run out of money, so nothing is keeping it assessed. "
                : "Nothing is keeping it assessed yet: its upkeep waits until the graph has a mandate of its own. "}
              <Link href="/home/graph#upkeep">Keeping it assessed</Link>
            </p>
          )}
          {view.graphs.length > 0 ? (
            <dl className={styles.facts}>
              {view.graphs.flatMap((g) =>
                g.labels.map((l) => (
                  <div key={l.name} style={{ display: "contents" }}>
                    <dt>{labelWord(l.name, view)}</dt>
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
