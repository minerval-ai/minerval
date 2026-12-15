import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { JudgmentWord, LayerSquare } from "@/components/published/LayerBits";
import { apiConfigured } from "@/lib/api";
import { loadLayerDifferences } from "@/lib/data";
import { day } from "@/lib/published";
import { claimsAt, whose } from "@/lib/published-layers";

// Where a publisher's published graph differs from the public graph
// (docs/published-pages.md, "Where it differs"): the nodes both judge with
// different judgments, side by side, and the public nodes under which its
// pages release subclaims the public graph does not hold, or leave out some
// it does.

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ params }: { params: Promise<{ accountId: string }> }): Promise<Metadata> {
  const { accountId } = await params;
  const d = UUID.test(accountId) && apiConfigured() ? await loadLayerDifferences(accountId) : null;
  const name = d?.publisher?.name ?? "A publisher";
  return { title: `Where ${name}’s published graph differs · Minerval` };
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

export default async function LayerDiffersPage({ params }: { params: Promise<{ accountId: string }> }) {
  const { accountId } = await params;
  if (!UUID.test(accountId)) notFound();
  const d = apiConfigured() ? await loadLayerDifferences(accountId) : null;
  if (!d) notFound();
  const name = d.publisher?.name ?? "A publisher";

  return (
    <div className="col-wide differs-page">
      <PageHead
        back={{ href: `/published/graph/${accountId}`, label: name }}
        kicker={
          <span className="layer-name">
            <LayerSquare /> Published graph
          </span>
        }
        title="Where it differs"
      />
      <p className="layer-meta">
        {d.counts.judged_on_both === 0
          ? `No node the public graph has assessed is judged in ${name}’s published graph.`
          : `${d.counts.differs} of the ${plural(d.counts.judged_on_both, "node", "nodes")} both have judged.`}{" "}
        {d.counts.differs > 0 && <Link href={claimsAt(accountId, { compared: "differs" })}>In Claims →</Link>}
      </p>

      {d.differs.map((n) => (
        <section key={n.node_id} className="differs-pair" aria-labelledby={`d-${n.node_id}`}>
          <h2 id={`d-${n.node_id}`}>
            <Link href={`/claims/${n.node_id}?at=${accountId}`}>{n.wording ?? "A node whose wording is held"}</Link>
          </h2>
          <div className="differs-sides">
            <div className="differs-side differs-here">
              <div className="layer-name differs-whose">
                <LayerSquare /> {name}
              </div>
              <JudgmentWord word={n.here.judgment} />
              <p className="layer-meta">
                {n.here.assessed ? `Assessed ${day(n.here.assessed)}` : "Date not released"}
                {n.here.held_parts > 0 ? ` · ${plural(n.here.held_parts, "part held", "parts held")}` : ""}
              </p>
              {n.here.summary ? <p>{n.here.summary}</p> : n.here.summary_held ? <p className="layer-word">Its summary is held.</p> : null}
              <p className="layer-whose">{whose(name)}.</p>
              <p className="layer-links">
                <Link href={`/published/${n.published_page_id}`}>Its page, with every mark and hold →</Link>
              </p>
            </div>
            <div className="differs-side differs-public">
              <div className="layer-name differs-whose">
                <LayerSquare publicGraph /> Public graph
              </div>
              <JudgmentWord word={n.public.judgment} />
              <p className="layer-meta">{n.public.assessed_at ? `Assessed ${day(n.public.assessed_at)}` : "Date not recorded"}</p>
              {n.public.summary && <p>{n.public.summary}</p>}
              <p className="layer-links">
                <Link href={`/claims/${n.node_id}`}>The public claim →</Link>
              </p>
            </div>
          </div>
        </section>
      ))}

      {d.structure.length > 0 && (
        <section>
          <h2>Where the subclaims differ</h2>
          <ul className="differs-structure">
            {d.structure.map((s) => (
              <li key={s.node_id}>
                Under <Link href={`/claims/${s.node_id}?at=${accountId}`}>{s.wording ?? "a node whose wording is held"}</Link>:{" "}
                {[
                  s.adds > 0
                    ? `adds ${plural(s.adds, "subclaim", "subclaims")} the public graph does not hold there${
                        s.adds_unpublished > 0 ? ` (${s.adds_unpublished} whose ${s.adds_unpublished === 1 ? "page is" : "pages are"} not published)` : ""
                      }`
                    : null,
                  s.leaves_out ? `leaves out ${plural(s.leaves_out, "of the public graph’s", "of the public graph’s")}` : null,
                ]
                  .filter(Boolean)
                  .join("; ")}
                .
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
