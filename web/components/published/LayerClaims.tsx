import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { loadPublishedLayerNodes, loadPublishedLayers } from "@/lib/data";
import { COMPARED_FILTERS, whose } from "@/lib/published-layers";
import { JudgmentWord, LayerSquare } from "./LayerBits";
import { ReadingBar } from "./ReadingBar";

// The graph read at a publisher's layer (docs/published-pages.md, "A
// publisher's layer"): the nodes its pages judge, each with its judgment,
// marked as its publisher's, and the public graph's where they differ.

const PAGE = 50;

export async function LayerClaims({
  accountId,
  q,
  compared,
  here,
  onPublic,
  offset,
}: {
  accountId: string;
  q?: string;
  compared?: string;
  here?: string;
  onPublic?: string;
  offset: number;
}) {
  const comparedKey = COMPARED_FILTERS.find((f) => f.key === compared)?.key ?? "any";
  const [layers, found] = await Promise.all([
    loadPublishedLayers(),
    loadPublishedLayerNodes(accountId, {
      q,
      compared: comparedKey === "any" ? undefined : comparedKey,
      here,
      onPublic,
      limit: PAGE,
      offset,
    }),
  ]);
  const choices = (layers ?? []).map((l) => ({ account_id: l.account_id, name: l.publisher?.name ?? "A publisher" }));
  const name = choices.find((c) => c.account_id === accountId)?.name ?? "A publisher";
  const keep: Record<string, string> = {
    ...(q ? { q } : {}),
    ...(comparedKey !== "any" ? { compared: comparedKey } : {}),
    ...(here ? { here } : {}),
    ...(onPublic ? { on_public: onPublic } : {}),
  };
  const href = (over: Record<string, string | null>) => {
    const p = new URLSearchParams({ at: accountId, ...keep });
    for (const [k, v] of Object.entries(over)) (v === null ? p.delete(k) : p.set(k, v));
    return `/graph?${p.toString()}`;
  };

  return (
    <div className="col-wide">
      <PageHead title="The graph" />
      <ReadingBar current={{ account_id: accountId, name }} layers={choices} path="/graph" params={keep} />

      <form action="/graph" method="get" style={{ margin: "0 0 .8rem" }}>
        <input type="hidden" name="at" value={accountId} />
        {comparedKey !== "any" && <input type="hidden" name="compared" value={comparedKey} />}
        <input type="search" name="q" defaultValue={q ?? ""} aria-label={`Search ${name}’s published graph`} placeholder={`Search ${name}’s published graph`} className="claims-search" />
      </form>
      <nav className="w-row" aria-label="Compared with the public graph" style={{ gap: ".9rem", fontFamily: "var(--sans)", fontSize: ".84rem", margin: "0 0 .6rem", flexWrap: "wrap" }}>
        <span style={{ color: "var(--faint)" }}>Compared</span>
        {COMPARED_FILTERS.map((f) => (
          <Link key={f.key} href={href({ compared: f.key === "any" ? null : f.key, here: null, on_public: null })} aria-current={f.key === comparedKey ? "page" : undefined}>
            {f.key === comparedKey ? <strong>{f.label}</strong> : f.label}
          </Link>
        ))}
      </nav>
      {(here || onPublic) && (
        <p style={{ fontFamily: "var(--sans)", fontSize: ".84rem", margin: "0 0 .6rem", display: "flex", gap: ".5rem", alignItems: "center", flexWrap: "wrap" }}>
          {here && (
            <>
              Here: <JudgmentWord word={here} />
            </>
          )}
          {onPublic && (
            <>
              Public graph: <JudgmentWord word={onPublic} />
            </>
          )}
          <Link href={href({ here: null, on_public: null })}>all</Link>
        </p>
      )}
      <p className="layer-whose" style={{ margin: "0 0 1rem" }}>
        Judgments marked <LayerSquare /> are {whose(name)}.
      </p>

      {found === null ? (
        <p className="account-empty">This published graph could not be read just now.</p>
      ) : found.nodes.length === 0 ? (
        <p style={{ color: "var(--muted)", fontFamily: "var(--sans)" }}>Nothing in {name}&rsquo;s published graph matches.</p>
      ) : (
        <div className="cards">
          {found.nodes.map((n) => {
            const open = n.node_id ? `/claims/${n.node_id}?at=${accountId}` : `/published/${n.published_page_id}`;
            return (
              <div className="card" key={n.key}>
                <Link href={open} className="card-link">
                  <div className="card-claim" style={n.wording ? undefined : { fontStyle: "italic", color: "var(--muted)" }}>
                    {n.wording ?? "A node whose wording is held"}
                  </div>
                </Link>
                <div className="card-foot">
                  <span className="layer-name">
                    <LayerSquare />
                    <JudgmentWord word={n.here} />
                  </span>
                  {n.compared === "differs" && (
                    <span className="layer-name" style={{ fontFamily: "var(--sans)", fontSize: ".78rem" }}>
                      public graph: <JudgmentWord word={n.on_public} />
                    </span>
                  )}
                  {n.compared === "not_on_the_public_graph" && <span className="tag">not on the public graph</span>}
                  {n.node_kind && n.node_kind !== "claim" && <span className="tag kind">{n.node_kind}</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {found && found.total > offset + PAGE && (
        <p style={{ fontFamily: "var(--sans)", fontSize: ".84rem" }}>
          <Link href={href({ offset: String(offset + PAGE) })}>More →</Link>
        </p>
      )}
    </div>
  );
}
