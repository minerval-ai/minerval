import Link from "next/link";
import { RELATION } from "@/lib/ontology";
import type { NodeAtLayer, LayerSubclaim } from "@/lib/published-layers";
import { JudgmentWord, LayerSquare } from "./LayerBits";

// A public node's decomposition read at a publisher's layer
// (docs/published-pages.md, "Reading a node at a layer"): the public
// graph's subclaims, each with the publisher's judgment where it has one,
// and those the publisher's page adds. Each judgment is marked with the
// square of the layer it comes from.

function relationWord(r: string | null): string | null {
  if (!r) return null;
  const meta = (RELATION as Record<string, { label: string }>)[r.replace(/ /g, "_")];
  return meta?.label ?? r;
}

function href(s: LayerSubclaim, accountId: string): string | null {
  if (s.node_id) return `/claims/${s.node_id}?at=${accountId}`;
  if (s.published_page_id) return `/published/${s.published_page_id}`;
  return null;
}

function Row({ s, at }: { s: LayerSubclaim; at: NodeAtLayer }) {
  const name = at.publisher?.name ?? "The publisher";
  const to = href(s, at.account_id);
  const unpublished = !s.node_id && !s.published_page_id && s.ref !== null;
  const words = s.wording ?? (unpublished ? "A node of this published graph whose page is not published" : "A node whose wording is held");
  const rel = relationWord(s.relation);
  const where = [
    rel ? rel.replace(/^./, (c) => c.toUpperCase()) : null,
    !s.on_public_decomposition ? `on ${name}’s page, not on the public graph’s decomposition` : null,
    s.on_layer_page === false ? `not on ${name}’s page` : null,
    unpublished && s.wording ? "its page is not published" : null,
  ].filter(Boolean);
  return (
    <li className="layer-sub">
      <div className="layer-sub-text">
        {to ? (
          <Link href={to} className={s.wording ? undefined : "layer-sub-unnamed"}>
            {words}
          </Link>
        ) : (
          <span className="layer-sub-unnamed">{words}</span>
        )}
        {where.length > 0 && <div className="layer-sub-where">{where.join(" · ")}</div>}
        {s.reasoning && <div className="layer-sub-where">{s.reasoning}</div>}
      </div>
      <div className="layer-sub-judgment">
        <JudgmentWord word={s.judgment} />
        <span className="layer-name layer-sub-whose">
          {s.read_at === "layer" ? (
            <>
              <LayerSquare /> {name}
            </>
          ) : (
            <>
              <LayerSquare publicGraph /> Public graph
            </>
          )}
        </span>
      </div>
    </li>
  );
}

/** Whether a node read at a layer has a decomposition to show there. */
export function hasLayerDecomposition(at: NodeAtLayer | null | undefined): at is NodeAtLayer {
  return !!at && (at.subclaims.length > 0 || at.counts.held_subclaims > 0);
}

/** A public node's subclaims read at a layer, for its Decomposition section. */
export function LayerDecomposition({ at }: { at: NodeAtLayer }) {
  const name = at.publisher?.name ?? "The publisher";
  return (
    <>
      <ul className="layer-subs">
        {at.subclaims.map((s, i) => (
          <Row key={s.node_id ?? s.ref ?? `row-${i}`} s={s} at={at} />
        ))}
      </ul>
      {at.counts.held_subclaims > 0 && (
        <p className="layer-whose">
          {at.counts.held_subclaims === 1
            ? `1 subclaim on ${name}’s page is held.`
            : `${at.counts.held_subclaims} subclaims on ${name}’s page are held.`}
        </p>
      )}
      {at.counts.on_public_decomposition > 0 && (
        <p className="layer-sub-where" style={{ marginTop: ".6rem" }}>
          <Link href={`/claims/${at.node_id}`}>The public graph&rsquo;s decomposition, with its arguments →</Link>
        </p>
      )}
    </>
  );
}

/** Under the decomposition compass: what the layer adds to it and judges in it. */
export function LayerDecompositionNote({ at }: { at: NodeAtLayer }) {
  const name = at.publisher?.name ?? "The publisher";
  const { added, read_at_layer } = at.counts;
  if (added === 0 && read_at_layer === 0 && at.leaves_out === null) return null;
  return (
    <div className="layer-rail-note">
      <span className="layer-name">
        <LayerSquare /> {name}
      </span>
      <ul>
        {read_at_layer > 0 && <li>{read_at_layer === 1 ? "judges 1 subclaim" : `judges ${read_at_layer} subclaims`}</li>}
        {added > 0 && <li>{added === 1 ? "adds 1 the public graph does not hold here" : `adds ${added} the public graph does not hold here`}</li>}
        {at.leaves_out !== null && at.leaves_out > 0 && (
          <li>{at.leaves_out === 1 ? "leaves out 1 of the public graph’s" : `leaves out ${at.leaves_out} of the public graph’s`}</li>
        )}
      </ul>
    </div>
  );
}
