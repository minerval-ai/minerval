import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { JudgmentWord, LayerSquare } from "@/components/published/LayerBits";
import { apiConfigured } from "@/lib/api";
import { loadPublishedLayer } from "@/lib/data";
import { day } from "@/lib/published";
import { releaseCovers } from "@/lib/published-page/shape";
import { claimsAt, judgmentOrder, whose, type PublishedLayer } from "@/lib/published-layers";
import { storedWords } from "@/lib/stored-words";

// One publisher's published graph (docs/published-pages.md, "A publisher's
// layer"): who writes it and who reads it, where its pages start, how its
// judgments stand against the public graph's, and its releases. Every
// judgment on the page is the publisher's, and says so.

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ params }: { params: Promise<{ accountId: string }> }): Promise<Metadata> {
  const { accountId } = await params;
  const layer = UUID.test(accountId) && apiConfigured() ? await loadPublishedLayer(accountId) : null;
  const name = layer?.publisher?.name ?? "A publisher";
  return { title: `${name}’s published graph · Minerval`, description: `What ${name} published from its own graph. Its judgments are its own, not the public graph's.` };
}

function Table({ layer }: { layer: PublishedLayer }) {
  const rows = [...new Set(layer.table.map((c) => c.here))].sort(judgmentOrder);
  const cols = [...new Set(layer.table.map((c) => c.on_public))].sort(judgmentOrder);
  const cell = (here: string, pub: string) => layer.table.find((c) => c.here === here && c.on_public === pub)?.count ?? 0;
  return (
    <table className="layer-table">
      <thead>
        <tr>
          <th scope="col">Here ↓ · Public graph →</th>
          {cols.map((c) => (
            <th key={c} scope="col">
              <JudgmentWord word={c} />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r}>
            <th scope="row">
              <JudgmentWord word={r} />
            </th>
            {cols.map((c) => {
              const n = cell(r, c);
              return (
                <td key={c} className={n === 0 ? "empty" : undefined}>
                  {n === 0 ? "·" : <Link href={claimsAt(layer.account_id, { here: r, on_public: c })}>{n}</Link>}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default async function PublishedLayerPage({ params }: { params: Promise<{ accountId: string }> }) {
  const { accountId } = await params;
  if (!UUID.test(accountId)) notFound();
  const layer = apiConfigured() ? await loadPublishedLayer(accountId) : null;
  if (!layer) notFound();
  const name = layer.publisher?.name ?? "A publisher";
  const p = layer.publisher;

  return (
    <div className="col">
      <PageHead
        back={{ href: "/published", label: "published graphs" }}
        kicker={
          <span className="layer-name">
            <LayerSquare /> Published graph
          </span>
        }
        title={name}
      />
      {p?.declared_interest && <p style={{ margin: "0 0 1rem", fontStyle: "italic", color: "var(--ink-soft)" }}>{storedWords(p.declared_interest)}</p>}

      <form action="/claims" method="get" style={{ margin: "0 0 1.4rem" }}>
        <input type="hidden" name="at" value={accountId} />
        <input type="search" name="q" aria-label={`Search ${name}’s published graph`} placeholder={`Search ${name}’s published graph`} className="claims-search" />
      </form>

      <dl className="layer-facts">
        <dt>Written by</dt>
        <dd>{name}, from its own graph</dd>
        <dt>Read by</dt>
        <dd>Anyone</dd>
        <dt>Reads</dt>
        <dd>
          <span className="layer-name">
            <LayerSquare publicGraph /> The public graph
          </span>
        </dd>
        {p?.runs_on && (
          <>
            <dt>Runs on</dt>
            <dd>{p.runs_on}</dd>
          </>
        )}
        {p?.domain && (
          <>
            <dt>Domain</dt>
            <dd>{p.domain}</dd>
          </>
        )}
        <dt>Nodes</dt>
        <dd>
          <Link href={claimsAt(accountId)}>All {layer.counts.nodes} in Claims →</Link>
        </dd>
        {(layer.records ?? []).length > 1 && (
          <>
            <dt>Keys</dt>
            <dd>
              {(layer.records ?? []).map((r, i) => (
                <div key={r.record}>
                  {i === 0 ? "Since" : "From"} {new Date(r.from).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}, key{" "}
                  <code>{r.keys[0]!.slice(0, 16)}</code>: {r.nodes === 1 ? "1 node" : `${r.nodes} nodes`}
                  {i === 0 && ", not joined to those before: this key did not sign as continuing the earlier one"}
                </div>
              ))}
            </dd>
          </>
        )}
      </dl>

      <h2>Released</h2>
      <p className="layer-whose" style={{ margin: "0 0 .6rem" }}>
        Judgments here are {whose(name)}.
      </p>
      <ul className="layer-cards">
        {layer.roots.map((n) => (
          <li key={n.key} className="layer-card">
            <div style={{ fontSize: "1.05rem", margin: "0 0 .5rem" }}>
              <Link href={`/published/${n.published_page_id}`}>{n.wording ?? "A node whose wording is held"}</Link>
            </div>
            <div className="layer-counts" style={{ alignItems: "center", margin: 0 }}>
              <JudgmentWord word={n.here} />
              {n.compared === "differs" && (
                <span>
                  public graph: <JudgmentWord word={n.on_public} />
                </span>
              )}
              {n.compared === "not_on_the_public_graph" && <span>not on the public graph</span>}
              {n.under > 0 && <span>{n.under === 1 ? "1 node under it" : `${n.under} nodes under it`}</span>}
              {(n.unpublished_subclaims ?? 0) > 0 && (
                <span>{n.unpublished_subclaims === 1 ? "cites 1 node whose page is not published" : `cites ${n.unpublished_subclaims} nodes whose pages are not published`}</span>
              )}
              {n.node_id && <Link href={`/claims/${n.node_id}?at=${accountId}`}>On the public graph →</Link>}
            </div>
          </li>
        ))}
      </ul>
      {layer.roots_total > layer.roots.length && (
        <p style={{ fontFamily: "var(--sans)", fontSize: ".84rem" }}>
          <Link href={claimsAt(accountId)}>All {layer.counts.nodes} nodes in Claims →</Link>
        </p>
      )}

      <h2>Here and on the public graph</h2>
      <Table layer={layer} />
      <p className="layer-links" style={{ margin: "-.8rem 0 1.5rem" }}>
        <Link href={`/published/graph/${accountId}/differs`}>
          Where it differs{layer.counts.differs > 0 ? ` · ${layer.counts.differs}` : ""} →
        </Link>
      </p>

      <h2>Releases</h2>
      <ul style={{ fontFamily: "var(--sans)", fontSize: ".86rem", paddingLeft: "1.1rem", margin: "0 0 1.5rem" }}>
        {layer.releases.map((r) => (
          <li key={r.release_id} style={{ margin: "0 0 .3rem" }}>
            {releaseCovers(r.scope).replace(/^./, (c) => c.toUpperCase())},{" "}
            {r.form === "standing" ? `kept published since ${day(r.asked_at)}` : `once, ${day(r.asked_at)}`}
            {r.ended ? `; ended ${day(r.ended.at)}` : ""}
          </li>
        ))}
      </ul>

      <h2>Record on the public graph</h2>
      <p style={{ fontFamily: "var(--sans)", fontSize: ".86rem" }}>
        <Link href={`/contributors/${accountId}`}>Statement of interest, keys and every act →</Link>
      </p>
    </div>
  );
}
