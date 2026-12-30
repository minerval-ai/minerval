import Link from "next/link";
import type { GraphTagNode, GraphTagView } from "@/lib/graph";
import { graphTagHref, statusToken } from "@/lib/graph";
import { Legend } from "./WholeGraph";
import styles from "./tag-graph.module.css";

// ---------------------------------------------------------------------------
// One tag (/graph?tag=, docs/graph-view.md). Its nodes joined to each other
// within it are drawn first, as pieces, parents above what they rest on,
// the largest and most important piece first. Its nodes joined to nothing
// else in it come after, most important first, each with a tick where it
// is joined to a node in another tag. Nodes in other tags that its nodes
// are joined to stand at the edge in grey, named by their tag.
//
// A tag of a few nodes shows each as a card with its words; a larger one
// as dots with their labels. Every node is a link to its claim's map view,
// so the keyboard moves through them with Tab.
//
// Read at a label (?at=), as on the whole map: the label's own nodes are
// squares, a node below that it judges is ringed (by the verdict beneath
// where the two differ), and the rest of what it reads is grey.
// ---------------------------------------------------------------------------

/** At or under this many nodes, each is a card with its words. */
const CARD_LIMIT = 12;
const WIDTH = 760;
const OUTSIDE_W = 220;

interface Placed {
  id: string;
  x: number;
  y: number;
}

interface Cell {
  w: number;
  h: number;
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Rows of `ids` from `y`, at most as many a row as fit, centred in `width`. */
function rows(ids: string[], x0: number, y: number, width: number, cell: Cell): { placed: Placed[]; y: number } {
  const perRow = Math.max(1, Math.floor(width / cell.w));
  const placed: Placed[] = [];
  for (let start = 0; start < ids.length; start += perRow) {
    const line = ids.slice(start, start + perRow);
    const lineW = line.length * cell.w;
    line.forEach((id, i) => placed.push({ id, x: x0 + (width - lineW) / 2 + i * cell.w + cell.w / 2, y: y + cell.h / 2 }));
    y += cell.h;
  }
  return { placed, y };
}

/** Where every node of the view is drawn, and how tall the drawing is. */
function lay(view: GraphTagView, cards: boolean) {
  const cell: Cell = cards ? { w: 250, h: 120 } : { w: 118, h: 70 };
  const at = new Map<string, { x: number; y: number }>();
  const blocks: Array<{ kind: "piece" | "alone"; x: number; y: number; w: number; h: number; n: number }> = [];
  let y = 10;

  // Pieces flow left to right, wrapping; each is as wide as its widest row.
  let x = 0;
  let rowH = 0;
  for (const piece of view.pieces) {
    const byDepth = new Map<number, string[]>();
    for (const p of piece) byDepth.set(p.depth, [...(byDepth.get(p.depth) ?? []), p.id]);
    const widest = Math.max(...[...byDepth.values()].map((r) => r.length));
    const w = Math.min(WIDTH, Math.max(1, widest) * cell.w);
    if (x > 0 && x + w > WIDTH) {
      y += rowH + 24;
      x = 0;
      rowH = 0;
    }
    let py = y + 8;
    for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
      const out = rows(byDepth.get(depth)!, x, py, w, cell);
      for (const p of out.placed) at.set(p.id, p);
      py = out.y;
    }
    const h = py - y + 8;
    blocks.push({ kind: "piece", x, y, w, h, n: piece.length });
    x += w + 24;
    rowH = Math.max(rowH, h);
  }
  if (view.pieces.length > 0) y += rowH + 36;

  // The nodes alone, under a heading.
  if (view.alone.length > 0) {
    const out = rows(view.alone, 0, y + 28, WIDTH, cell);
    for (const p of out.placed) at.set(p.id, p);
    blocks.push({ kind: "alone", x: 0, y, w: WIDTH, h: out.y - y, n: view.alone.length });
    y = out.y + 10;
  }

  // Nodes in other tags, at the edge.
  const outsideAt = new Map<string, { x: number; y: number }>();
  // Each at its dot, where its edges end; its words run to the right.
  view.outside.forEach((o, i) => outsideAt.set(o.id, { x: WIDTH + 66, y: 40 + i * 46 }));
  const height = Math.max(y, 40 + view.outside.length * 46) + 20;
  return { at, outsideAt, blocks, height, cell };
}

const RELATION_STYLE: Record<string, { dash?: string; color: string }> = {
  supports: { color: "var(--st-supported)" },
  contradicts: { color: "var(--st-contradicted)", dash: "5 4" },
  requires: { color: "var(--ink-soft, var(--ink))" },
  assumes: { color: "var(--st-inconclusive)", dash: "1.5 3" },
  draws_on: { color: "var(--muted)" },
};

function radius(n: { importance: number }): number {
  return 4 + 9 * Math.max(0, Math.min(1, n.importance));
}

/** A node's verdict in words; read at a label, with the verdict beneath beside it where the label judges a node below. */
function verdictWords(n: GraphTagNode, atLabel: string | null): string {
  const word = (s: string | null | undefined) => (s ? s : "not yet assessed");
  if (atLabel && n.layer === "judged") {
    const beneath = n.below ?? null;
    return `at ${atLabel}: ${word(n.status)} · beneath: ${word(beneath)}${beneath !== n.status ? " (judged differently)" : ""}`;
  }
  return `${atLabel && n.layer === "own" ? `${atLabel}'s own · ` : ""}${word(n.status)}`;
}

export function TagGraph({
  view,
  limit,
  focus,
  at: atLabel = null,
  atColour,
  atName,
}: {
  view: GraphTagView;
  limit: number;
  focus?: string;
  /** The label read at, or null. */
  at?: string | null;
  atColour?: string;
  /** What the label is called, where its name says nothing. */
  atName?: string;
}) {
  const called = atLabel && (atName ?? atLabel);
  const tagHref = (slug: string, extra: Record<string, string | number | undefined> = {}) =>
    graphTagHref(slug, { ...extra, at: atLabel ?? undefined });
  const labelInk = atColour ?? "var(--ink)";
  const cards = view.nodes.length <= CARD_LIMIT;
  const { at, outsideAt, blocks, height, cell } = lay(view, cards);
  const byId = new Map<string, GraphTagNode>(view.nodes.map((n) => [n.id, n]));
  const total = view.count;
  const more = total > view.nodes.length;
  // Labels for the most important nodes; the rest show their words on hover.
  const labelled = new Set(view.nodes.slice(0, 80).map((n) => n.id));

  return (
    <div className={styles.shell}>
      <div className={styles.stage}>
        <div className={styles.legendWrap}>
          <Legend inline at={called} atColour={atColour} />
        </div>
        <svg
          className={styles.svg}
          width={WIDTH + 10 + (view.outside.length > 0 ? OUTSIDE_W + 80 : 20)}
          height={height}
          viewBox={`-10 0 ${WIDTH + 10 + (view.outside.length > 0 ? OUTSIDE_W + 80 : 20)} ${height}`}
          role="group"
          aria-label={`The nodes of ${view.tag.name}, joined within it first, then the rest`}
        >
          {blocks.map((b, i) =>
            b.kind === "alone" ? (
              <text key={`b${i}`} x={0} y={b.y + 14} className={styles.blockHead}>
                Joined to nothing else in this topic: {b.n}, most important first
              </text>
            ) : (
              <rect key={`b${i}`} x={b.x - 4} y={b.y} width={b.w + 8} height={b.h} rx={6} className={styles.piece} />
            )
          )}
          {view.outside.length > 0 && (
            <text x={WIDTH + 60} y={18} className={styles.blockHead}>
              In other topics
            </text>
          )}

          {/* Edges: within the tag by relation, and out to the other topics in grey. */}
          {view.edges.map((e, i) => {
            const a = at.get(e.parent) ?? outsideAt.get(e.parent);
            const b = at.get(e.child) ?? outsideAt.get(e.child);
            if (!a || !b) return null;
            const out = outsideAt.has(e.parent) || outsideAt.has(e.child);
            const style = RELATION_STYLE[e.relation] ?? { color: "var(--muted)" };
            const midY = (a.y + b.y) / 2;
            return (
              <path
                key={`e${i}`}
                d={out ? `M${a.x},${a.y} C${(a.x + b.x) / 2},${a.y} ${(a.x + b.x) / 2},${b.y} ${b.x},${b.y}` : `M${a.x},${a.y} C${a.x},${midY} ${b.x},${midY} ${b.x},${b.y}`}
                fill="none"
                stroke={out ? "var(--rule)" : style.color}
                strokeWidth={out ? 1 : 1.4}
                strokeDasharray={out ? undefined : style.dash}
                opacity={out ? 0.9 : 0.75}
              >
                <title>{e.relation.replace(/_/g, " ")}</title>
              </path>
            );
          })}

          {/* The tag's own nodes. */}
          {view.nodes.map((n) => {
            const p = at.get(n.id);
            if (!p) return null;
            const r = radius(n);
            const token = statusToken(n.status);
            const alone = view.alone.includes(n.id);
            // Read at a label: what is only read there is grey.
            const quiet = atLabel !== null && !n.layer;
            const beneath = n.layer === "judged" ? (n.below ?? null) : undefined;
            const differs = beneath !== undefined && beneath !== n.status;
            const fill = quiet ? "var(--muted)" : n.status === null ? "var(--paper)" : `var(--st-${token})`;
            const stroke = quiet ? "none" : n.status === null ? (n.layer === "own" ? labelInk : "var(--st-unassessed)") : "none";
            return (
              <a key={n.id} href={`/claims/${n.id}/map`} className={styles.node} style={quiet ? { opacity: 0.45 } : undefined}>
                <title>{n.text}</title>
                {cards ? (
                  <foreignObject x={p.x - cell.w / 2 + 6} y={p.y - cell.h / 2 + 6} width={cell.w - 12} height={cell.h - 12}>
                    <div
                      className={styles.card}
                      style={{
                        borderLeftColor: quiet ? "var(--rule)" : `var(--st-${token})`,
                        ...(n.layer === "own" ? { borderRadius: 0, outline: `1.5px solid ${labelInk}` } : {}),
                        ...(n.layer === "judged"
                          ? { boxShadow: `0 0 0 2px ${differs ? `var(--st-${statusToken(beneath ?? null)})` : labelInk}` }
                          : {}),
                      }}
                    >
                      <span className={styles.cardText}>{truncate(n.text, 160)}</span>
                      <span className={styles.cardMeta}>
                        {n.kind} · {verdictWords(n, called)}
                        {n.work && <span className={styles.acting}> · ◌ work under way</span>}
                        {n.edges_out > 0 && <> · {n.edges_out} to other topics</>}
                      </span>
                    </div>
                  </foreignObject>
                ) : (
                  <>
                    {n.work && (
                      <circle cx={p.x} cy={p.y - 12} r={r + (n.layer === "judged" ? 6 : 3)} fill="none" stroke="var(--acting)" strokeWidth={1.4} />
                    )}
                    {focus === n.id && <circle cx={p.x} cy={p.y - 12} r={r + 8} fill="none" stroke="var(--ink)" strokeWidth={2} />}
                    {n.layer === "judged" && (
                      <circle
                        cx={p.x}
                        cy={p.y - 12}
                        r={r + 2.5}
                        fill="none"
                        stroke={differs ? `var(--st-${statusToken(beneath ?? null)})` : labelInk}
                        strokeWidth={differs ? 3 : 1.4}
                      >
                        <title>{verdictWords(n, called)}</title>
                      </circle>
                    )}
                    {n.layer === "own" ? (
                      <rect x={p.x - r * 0.89} y={p.y - 12 - r * 0.89} width={r * 1.78} height={r * 1.78} fill={fill} stroke={stroke} strokeWidth={1.3} />
                    ) : (
                      <circle cx={p.x} cy={p.y - 12} r={r} fill={fill} stroke={stroke} strokeWidth={1.3} />
                    )}
                    {alone && n.edges_out > 0 && (
                      <>
                        <line x1={p.x + r + 2} y1={p.y - 12} x2={p.x + r + 9} y2={p.y - 12} stroke="var(--muted)" strokeWidth={1.4} />
                        <text x={p.x + r + 11} y={p.y - 9} className={styles.tick}>
                          {n.edges_out}
                        </text>
                      </>
                    )}
                    {labelled.has(n.id) && (
                      <foreignObject x={p.x - cell.w / 2 + 3} y={p.y + 2} width={cell.w - 6} height={cell.h / 2 - 2}>
                        <div className={styles.label}>{truncate(n.text, 70)}</div>
                      </foreignObject>
                    )}
                  </>
                )}
              </a>
            );
          })}

          {/* Nodes in other topics, grey, each named by its topic. */}
          {view.outside.map((o) => {
            const p = outsideAt.get(o.id)!;
            return (
              <a key={o.id} href={`/claims/${o.id}/map`} className={styles.node}>
                <title>{o.text}</title>
                <circle cx={p.x} cy={p.y} r={5} fill="var(--st-unassessed)" opacity={0.6} />
                <foreignObject x={p.x + 10} y={p.y - 18} width={OUTSIDE_W - 16} height={40}>
                  <div className={styles.outside}>
                    <span>{truncate(o.text, 60)}</span>
                    {o.tag && <span className={styles.outsideTag}>{o.tag.name}</span>}
                  </div>
                </foreignObject>
              </a>
            );
          })}
        </svg>
      </div>

      <aside className={styles.panel}>
        <p className={styles.facts}>
          {total.toLocaleString()} {total === 1 ? "node" : "nodes"} · {view.edges_inside.toLocaleString()}{" "}
          {view.edges_inside === 1 ? "edge" : "edges"} inside · {view.edges_out.toLocaleString()} out
        </p>
        {atLabel && (
          <p className={styles.facts}>
            Read at {called}: {(view.own ?? 0).toLocaleString()} of its own;{" "}
            {view.nodes.filter((n) => n.layer === "judged").length.toLocaleString()} below that it also judges, among
            those shown. <Link href={graphTagHref(view.tag.slug, { limit, focus })}>Read at everything you read</Link>
          </p>
        )}
        {view.tag.description && <p className={styles.desc}>{view.tag.description}</p>}
        {more && (
          <p className={styles.facts}>
            Showing the {view.nodes.length.toLocaleString()} most important.{" "}
            <Link href={tagHref(view.tag.slug, { limit: Math.min(1000, limit * 2), focus })}>Show more</Link>
          </p>
        )}
        <h3>Most important</h3>
        <ol className={styles.list}>
          {view.nodes.slice(0, 8).map((n) => (
            <li key={n.id}>
              <span className={styles.dot} style={{ background: n.status === null ? "transparent" : `var(--st-${statusToken(n.status)})` }} />
              <Link href={`/claims/${n.id}/map`}>{truncate(n.text, 90)}</Link>
            </li>
          ))}
        </ol>
        {view.shares_nodes_with.length > 0 && (
          <>
            <h3>Shares the most nodes with</h3>
            <ul className={styles.list}>
              {view.shares_nodes_with.slice(0, 6).map((t) => (
                <li key={t.slug}>
                  <Link href={tagHref(t.slug)}>{t.name}</Link> <span className={styles.count}>{t.nodes}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {view.joined_to.length > 0 && (
          <>
            <h3>Most joined to</h3>
            <ul className={styles.list}>
              {view.joined_to.slice(0, 6).map((t) => (
                <li key={t.slug}>
                  <Link href={tagHref(t.slug)}>{t.name}</Link> <span className={styles.count}>{t.edges}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        <p>
          <Link href={graphTagHref(view.tag.slug, { assessed: "all", at: atLabel, label: atLabel })}>As a list →</Link>
        </p>
      </aside>

      {/* The phone gets the tag as a list of its nodes, most important first. */}
      <ol className={styles.phoneList}>
        {view.nodes.map((n) => (
          <li key={n.id}>
            <span className={styles.dot} style={{ background: n.status === null ? "transparent" : `var(--st-${statusToken(n.status)})` }} />
            <Link href={`/claims/${n.id}`}>{n.text}</Link>
          </li>
        ))}
        {more && (
          <li>
            <Link href={tagHref(view.tag.slug, { limit: Math.min(1000, limit * 2) })}>Show more</Link>
          </li>
        )}
      </ol>
    </div>
  );
}
