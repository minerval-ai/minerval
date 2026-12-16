"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GraphEdges, GraphLayout, GraphTagArea, GraphTags } from "@/lib/graph";
import { graphTagHref, statusToken } from "@/lib/graph";
import styles from "./whole-graph.module.css";

// ---------------------------------------------------------------------------
// The whole graph (/graph, docs/graph-view.md). Every node the reader may
// read is a dot where its meaning places it: its colour is its status
// (hollow where nothing is judged yet), its size its importance, and a
// ring marks work under way on it. Tags are the areas the map is named by,
// and a tag is what a reader opens from here. A node opens its claim's
// map view.
//
// The dots and edges are drawn on a 2-D canvas, which holds tens of
// thousands of dots; text is fetched only for the node pointed at.
//
// Read at a label (?at=), the label is laid over the map: its own nodes are
// squares in their status's colour, a node below that it judges is a dot in
// the label's verdict ringed by the verdict beneath (in the label's colour
// where the two agree), and every other node it reads is grey. The map
// never edits or replaces a judgment below (§VIII.4).
//
// A search (?q= or a filter, docs/graph-view.md, "Searching the graph") lights
// the nodes it found and greys the rest, and the map opens fitted to them.
// ---------------------------------------------------------------------------

const STATUS_KEYS = ["verified", "supported", "inconclusive", "doubtful", "contradicted", "unknown", "unassessed"] as const;

interface Palette {
  st: Record<string, string>;
  ink: string;
  muted: string;
  paper: string;
  rule: string;
  acting: string;
  font: string;
}

function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  const st: Record<string, string> = {};
  for (const k of STATUS_KEYS) st[k] = v(`--st-${k}`, "#9b9484");
  return {
    st,
    ink: v("--ink", "#222"),
    muted: v("--muted", "#777"),
    paper: v("--paper", "#fff"),
    rule: v("--rule", "#ddd"),
    acting: v("--acting", "#6b3f8f"),
    font: v("--sans", "system-ui, sans-serif").replace(/\s+/g, " "),
  };
}

interface View {
  k: number;
  tx: number;
  ty: number;
}

interface Card {
  id: string;
  text: string;
  kind: string;
  status: string | null;
}

const CARDS = new Map<string, Card>();

async function fetchCards(ids: string[]): Promise<void> {
  const missing = ids.filter((id) => !CARDS.has(id));
  if (missing.length === 0) return;
  try {
    const res = await fetch(`/api/graph/cards?ids=${missing.join(",")}`);
    if (!res.ok) return;
    const body = (await res.json()) as { cards: Card[] };
    for (const c of body.cards) CARDS.set(c.id, c);
  } catch {
    // The words are a courtesy; the map reads without them.
  }
}

/** A node's radius on screen: importance sets it, and it grows a little as the reader zooms in. */
function radius(importance: number, zoomGain: number): number {
  return (1.3 + 5 * Math.max(0, Math.min(1, importance))) * zoomGain;
}

/** How many of a search's best matches the map opens fitted to. */
const FIT_BEST = 5;

const STATUS_WORD: Record<string, string> = {
  verified: "verified",
  supported: "supported",
  inconclusive: "inconclusive",
  doubtful: "doubtful",
  contradicted: "contradicted",
  unknown: "unknown",
  judged: "judged",
};

export function WholeGraph({
  layout,
  edges,
  tags,
  atColour,
  found,
}: {
  layout: GraphLayout;
  edges: GraphEdges | null;
  tags: GraphTags | null;
  /** The colour of the label read at, as the deployment's pages draw it. */
  atColour?: string;
  /** The nodes a search found, in its order; absent where nothing was searched. */
  found?: string[];
}) {
  const router = useRouter();
  const n = layout.nodes.id.length;
  const at = layout.at ?? null;
  const tagHref = useCallback((slug: string) => graphTagHref(slug, { at }), [at]);
  const allTags = useMemo(() => tags?.tags ?? [], [tags]);
  const bySlug = useMemo(() => new Map(allTags.map((t) => [t.slug, t])), [allTags]);

  // Index: id → node index; each node's edge neighbours, for the keyboard.
  const index = useMemo(() => new Map(layout.nodes.id.map((id, i) => [id, i])), [layout]);
  const edgePairs = useMemo(() => {
    const pairs: Array<[number, number, string]> = [];
    if (!edges) return pairs;
    for (let e = 0; e < edges.parent.length; e++) {
      const a = index.get(edges.parent[e]!);
      const b = index.get(edges.child[e]!);
      if (a !== undefined && b !== undefined) pairs.push([a, b, edges.relation[e]!]);
    }
    return pairs;
  }, [edges, index]);
  const neighbours = useMemo(() => {
    const out: number[][] = Array.from({ length: n }, () => []);
    for (const [a, b] of edgePairs) {
      out[a]!.push(b);
      out[b]!.push(a);
    }
    return out;
  }, [edgePairs, n]);

  // What the header says: counts of what the reader may read, made here.
  const summary = useMemo(() => {
    const joined = new Set<number>();
    for (const [a, b] of edgePairs) {
      joined.add(a);
      joined.add(b);
    }
    const assessed = layout.nodes.status.filter((s) => s !== null).length;
    const own = layout.nodes.layer?.filter((l) => l === "own").length ?? 0;
    const judged = layout.nodes.layer?.filter((l) => l === "judged").length ?? 0;
    const differs = layout.nodes.layer
      ? layout.nodes.layer.filter((l, i) => l === "judged" && layout.nodes.below![i] !== layout.nodes.status[i]).length
      : 0;
    return { nodes: n, edges: edgePairs.length, assessed, alone: n - joined.size, own, judged, differs };
  }, [edgePairs, layout, n]);

  const [query, setQuery] = useState("");
  const [hoverTag, setHoverTag] = useState<string | null>(null);
  const [pinnedTag, setPinnedTag] = useState<string | null>(null);
  const [hoverNode, setHoverNode] = useState<number | null>(null);
  const [focusNode, setFocusNode] = useState<number | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; node: number } | null>(null);
  const [, setCardsTick] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewRef = useRef<View>({ k: 1, tx: 0, ty: 0 });
  const fitKRef = useRef(1);
  const sizeRef = useRef({ w: 0, h: 0 });
  const labelRects = useRef<Array<{ slug: string; x: number; y: number; w: number; h: number }>>([]);
  const frame = useRef<number | null>(null);
  const paletteRef = useRef<Palette | null>(null);

  const shownTags = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? allTags.filter((t) => t.name.toLowerCase().includes(q) || t.slug.includes(q)) : allTags;
  }, [allTags, query]);
  const activeTag = hoverTag ?? pinnedTag;

  // A tag whose nodes are spread over much of the map (a broad topic such as
  // "Large language models") has no place of its own: its middle is where
  // none of its nodes sit. It is not named on the map and draws no bundles;
  // pointing at it lights its nodes where they are.
  const broad = useMemo(() => {
    let reach = 1;
    for (let i = 0; i < n; i++) reach = Math.max(reach, Math.abs(layout.nodes.x[i]!), Math.abs(layout.nodes.y[i]!));
    return new Set(allTags.filter((t) => t.area && Math.hypot(t.area.rx, t.area.ry) > reach * 0.3).map((t) => t.slug));
  }, [allTags, layout, n]);

  // The nodes of the tag pointed at, fetched once a tag.
  const [members, setMembers] = useState<Map<string, Set<number>>>(new Map());
  useEffect(() => {
    if (!activeTag || members.has(activeTag)) return;
    const slug = activeTag;
    const timer = setTimeout(() => {
      fetch(`/api/graph/members?tag=${encodeURIComponent(slug)}${at ? `&at=${encodeURIComponent(at)}` : ""}`)
        .then((r) => (r.ok ? r.json() : { ids: [] }))
        .then((body: { ids: string[] }) => {
          const set = new Set<number>();
          for (const id of body.ids) {
            const i = index.get(id);
            if (i !== undefined) set.add(i);
          }
          setMembers((m) => new Map(m).set(slug, set));
        })
        .catch(() => undefined);
    }, 120);
    return () => clearTimeout(timer);
  }, [activeTag, at, index, members]);
  // The nodes the search found that are on the map.
  const foundSet = useMemo(() => {
    if (!found) return undefined;
    const set = new Set<number>();
    for (const id of found) {
      const i = index.get(id);
      if (i !== undefined) set.add(i);
    }
    return set;
  }, [found, index]);
  const lit = activeTag ? members.get(activeTag) : foundSet;

  // ---- drawing -------------------------------------------------------------
  const draw = useCallback(() => {
    frame.current = null;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { w, h } = sizeRef.current;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const pal = (paletteRef.current ??= readPalette());
    const { k, tx, ty } = viewRef.current;
    const sx = (x: number) => x * k + tx;
    const sy = (y: number) => y * k + ty;
    const gain = Math.sqrt(Math.min(4, Math.max(1, k / fitKRef.current)));
    const { x: X, y: Y, status, importance, work, layer, below } = layout.nodes;
    const labelInk = at ? resolveColour(atColour ?? pal.ink) : pal.ink;

    // While a pointed-at tag's nodes are on their way, its area.
    const active = activeTag ? bySlug.get(activeTag) : undefined;
    if (active?.area && !lit && !broad.has(active.slug)) {
      ctx.beginPath();
      ctx.ellipse(sx(active.area.x), sy(active.area.y), Math.max(14, active.area.rx * 1.6 * k), Math.max(14, active.area.ry * 1.6 * k), 0, 0, Math.PI * 2);
      ctx.strokeStyle = withAlpha(pal.ink, 0.35);
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Edges between tags, one line a pair, as wide as the edges joining them.
    if (tags) {
      const top = tags.bundles.slice(0, 150);
      for (const b of top) {
        const ta = bySlug.get(b.a)?.area;
        const tb = bySlug.get(b.b)?.area;
        if (!ta || !tb) continue;
        if (broad.has(b.a) || broad.has(b.b)) continue;
        const touches = activeTag === b.a || activeTag === b.b;
        ctx.beginPath();
        ctx.moveTo(sx(ta.x), sy(ta.y));
        ctx.lineTo(sx(tb.x), sy(tb.y));
        ctx.strokeStyle = withAlpha(pal.ink, touches ? 0.35 : lit ? 0.03 : 0.06);
        ctx.lineWidth = 0.6 + Math.log2(1 + b.edges) * 0.7;
        ctx.stroke();
      }
    }

    // Single edges, faint, stronger as the reader zooms in.
    const edgeAlpha = Math.min(0.28, 0.05 * (k / fitKRef.current));
    if (edgePairs.length > 0) {
      ctx.lineWidth = 0.6;
      for (const [a, b, rel] of edgePairs) {
        const near = hoverNode === a || hoverNode === b || focusNode === a || focusNode === b;
        ctx.strokeStyle = withAlpha(rel === "contradicts" ? pal.st.contradicted! : pal.ink, near ? 0.6 : edgeAlpha);
        ctx.beginPath();
        ctx.moveTo(sx(X[a]!), sy(Y[a]!));
        ctx.lineTo(sx(X[b]!), sy(Y[b]!));
        ctx.stroke();
      }
    }

    // Nodes, least important first so the important are on top.
    for (let i = n - 1; i >= 0; i--) {
      const px = sx(X[i]!);
      const py = sy(Y[i]!);
      if (px < -20 || py < -20 || px > w + 20 || py > h + 20) continue;
      const r = radius(importance[i]!, gain);
      const token = statusToken(status[i]!);
      const mark = layer ? (layer[i] ?? null) : undefined;
      // Read at a label, what is only read there, not the label's own or judged by it, is grey.
      const quiet = mark === null;
      ctx.globalAlpha = (lit && !lit.has(i) ? (lit === foundSet ? 0.1 : 0.15) : 1) * (quiet ? 0.35 : 1);
      ctx.beginPath();
      if (mark === "own") {
        // The label's own nodes are squares, of the same area as the dot.
        const half = r * 0.89;
        ctx.rect(px - half, py - half, half * 2, half * 2);
      } else {
        ctx.arc(px, py, r, 0, Math.PI * 2);
      }
      if (quiet) {
        ctx.fillStyle = pal.muted;
        ctx.fill();
      } else if (status[i] === null) {
        ctx.fillStyle = pal.paper;
        ctx.fill();
        ctx.strokeStyle = mark === "own" ? labelInk : pal.st.unassessed!;
        ctx.lineWidth = 1;
        ctx.stroke();
      } else {
        ctx.fillStyle = pal.st[token] ?? pal.st.unknown!;
        ctx.fill();
      }
      if (mark === "judged") {
        // Judged here too: the verdict beneath as the rim where it differs,
        // else the label's colour.
        const beneath = below![i] ?? null;
        const differs = beneath !== status[i];
        ctx.beginPath();
        ctx.arc(px, py, r + 1.6 * gain, 0, Math.PI * 2);
        ctx.strokeStyle = differs
          ? beneath === null
            ? pal.st.unassessed!
            : (pal.st[statusToken(beneath)] ?? pal.st.unknown!)
          : labelInk;
        ctx.lineWidth = differs ? 2.4 * gain : 1.2;
        ctx.stroke();
      }
      if (work[i]) {
        ctx.beginPath();
        ctx.arc(px, py, r + (mark === "judged" ? 4.2 : 2.2) * gain, 0, Math.PI * 2);
        ctx.strokeStyle = pal.acting;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    // What the search found is ringed, so it stands out wherever it lies.
    if (foundSet && !activeTag) {
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.2;
      for (const i of foundSet) {
        ctx.beginPath();
        ctx.arc(sx(X[i]!), sy(Y[i]!), radius(importance[i]!, gain) + 2.6 * gain, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    for (const i of [hoverNode, focusNode]) {
      if (i === null) continue;
      ctx.beginPath();
      ctx.arc(sx(X[i]!), sy(Y[i]!), radius(importance[i]!, gain) + 4, 0, Math.PI * 2);
      ctx.strokeStyle = pal.ink;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Tag names, the largest first, where there is room.
    labelRects.current = [];
    const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
    const overlaps = (r: { x: number; y: number; w: number; h: number }) =>
      placed.some((p) => r.x < p.x + p.w && p.x < r.x + r.w && r.y < p.y + p.h && p.y < r.y + r.h);
    const order = active ? [active, ...allTags.filter((t) => t !== active)] : allTags;
    let drawn = 0;
    for (const t of order) {
      if (!t.area || drawn >= 60) continue;
      if (t !== active && broad.has(t.slug)) continue;
      const cx = sx(t.area.x);
      const cy = sy(t.area.y);
      if (cx < 0 || cy < 0 || cx > w || cy > h) continue;
      const size = Math.round(10 + Math.min(7, Math.log2(Math.max(1, t.count)) * 0.9));
      ctx.font = `${t === active ? 600 : 500} ${size}px ${pal.font}`;
      const label = `${t.name} · ${t.count}`;
      const tw = ctx.measureText(label).width;
      const rect = { x: cx - tw / 2 - 3, y: cy - size / 2 - 3, w: tw + 6, h: size + 6 };
      if (t !== active && overlaps(rect)) continue;
      placed.push(rect);
      labelRects.current.push({ slug: t.slug, ...rect });
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = withAlpha(pal.paper, 0.9);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.strokeText(label, cx, cy);
      ctx.fillStyle = t === active ? pal.ink : withAlpha(pal.ink, 0.78);
      ctx.fillText(label, cx, cy);
      drawn++;
    }
  }, [activeTag, allTags, at, atColour, broad, bySlug, edgePairs, focusNode, foundSet, hoverNode, layout, lit, n, tags]);

  // redraw is stable: it calls the latest draw through a ref. Were it to
  // change with draw (every hover), the effects that size the canvas and
  // listen for the pointer would run again on each hover, and setting the
  // canvas's width blanks it.
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const redraw = useCallback(() => {
    if (frame.current === null) frame.current = requestAnimationFrame(() => drawRef.current());
  }, []);

  useEffect(() => {
    redraw();
  }, [draw, redraw]);

  // ---- sizing and the first fit ---------------------------------------------
  const fit = useCallback((whole = false) => {
    const { w, h } = sizeRef.current;
    if (n === 0 || w === 0) return;
    const xs = layout.nodes.x;
    const ys = layout.nodes.y;
    const box = (of: Iterable<number>) => {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const i of of) {
        minX = Math.min(minX, xs[i]!);
        maxX = Math.max(maxX, xs[i]!);
        minY = Math.min(minY, ys[i]!);
        maxY = Math.max(maxY, ys[i]!);
      }
      return { minX, maxX, minY, maxY, span: Math.max(maxX - minX, maxY - minY) };
    };
    // The scale the zoom and the dots' growth are measured from is always the whole map's.
    const all = box(Array.from({ length: n }, (_, i) => i));
    const k0 = Math.min(w / Math.max(1, all.maxX - all.minX), h / Math.max(1, all.maxY - all.minY)) * 0.9;
    fitKRef.current = k0;
    // A search opens on its best matches (a weak one far off would widen the
    // view to the whole map), never closer in than a fifth of the map.
    const best = foundSet ? [...foundSet].slice(0, FIT_BEST) : [];
    const on = best.length > 0 && !whole ? box(best) : all;
    const minSpan = on === all ? 1 : all.span / 5;
    const k = Math.min(
      k0 * 40,
      Math.min(w / Math.max(minSpan, on.maxX - on.minX), h / Math.max(minSpan, on.maxY - on.minY)) * 0.8,
    );
    viewRef.current = { k, tx: w / 2 - ((on.minX + on.maxX) / 2) * k, ty: h / 2 - ((on.minY + on.maxY) / 2) * k };
    redraw();
  }, [foundSet, layout, n, redraw]);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    let first = true;
    const resize = () => {
      const rect = stage.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      sizeRef.current = { w: rect.width, h: rect.height };
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      if (first && rect.width > 0) {
        first = false;
        fit();
      } else redraw();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(stage);
    resize();
    // A change of theme changes the colours.
    const mo = new MutationObserver(() => {
      paletteRef.current = null;
      redraw();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [fit, redraw]);

  // ---- pointing --------------------------------------------------------------
  const nodeAt = useCallback(
    (px: number, py: number): number | null => {
      const { k, tx, ty } = viewRef.current;
      const gain = Math.sqrt(Math.min(4, Math.max(1, k / fitKRef.current)));
      let best: number | null = null;
      let bestD = Infinity;
      for (let i = 0; i < n; i++) {
        const dx = layout.nodes.x[i]! * k + tx - px;
        const dy = layout.nodes.y[i]! * k + ty - py;
        const d = dx * dx + dy * dy;
        const r = radius(layout.nodes.importance[i]!, gain) + 3;
        if (d <= r * r && d < bestD) {
          best = i;
          bestD = d;
        }
      }
      return best;
    },
    [layout, n]
  );

  const labelAt = (px: number, py: number) =>
    labelRects.current.find((r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h)?.slug ?? null;

  const showTip = useCallback(
    (i: number | null, px = 0, py = 0) => {
      setHoverNode(i);
      if (i === null) {
        setTip(null);
        return;
      }
      setTip({ x: px, y: py, node: i });
      const id = layout.nodes.id[i]!;
      if (!CARDS.has(id)) void fetchCards([id]).then(() => setCardsTick((t) => t + 1));
    },
    [layout]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
    const local = (e: PointerEvent | WheelEvent) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { x, y } = local(e);
      zoomAt(x, y, Math.exp(-e.deltaY * 0.0015));
    };
    const onDown = (e: PointerEvent) => {
      const { x, y } = local(e);
      drag = { x, y, tx: viewRef.current.tx, ty: viewRef.current.ty, moved: false };
      canvas.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      const { x, y } = local(e);
      if (drag) {
        const dx = x - drag.x;
        const dy = y - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        if (drag.moved) {
          viewRef.current = { ...viewRef.current, tx: drag.tx + dx, ty: drag.ty + dy };
          showTip(null);
          redraw();
          return;
        }
      }
      const slug = labelAt(x, y);
      setHoverTag(slug);
      if (slug) {
        showTip(null);
        canvas.style.cursor = "pointer";
        return;
      }
      const i = nodeAt(x, y);
      canvas.style.cursor = i === null ? "" : "pointer";
      showTip(i, x, y);
    };
    const onUp = (e: PointerEvent) => {
      const d = drag;
      drag = null;
      if (!d || d.moved) return;
      const { x, y } = local(e);
      const slug = labelAt(x, y);
      if (slug) {
        router.push(tagHref(slug));
        return;
      }
      const i = nodeAt(x, y);
      if (i !== null) router.push(`/claims/${layout.nodes.id[i]}/map`);
    };
    const onLeave = () => {
      showTip(null);
      setHoverTag(null);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointerleave", onLeave);
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
    };
    // zoomAt is stable over viewRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, nodeAt, redraw, router, showTip, tagHref]);

  function zoomAt(x: number, y: number, factor: number) {
    const v = viewRef.current;
    const k = Math.max(fitKRef.current * 0.5, Math.min(fitKRef.current * 40, v.k * factor));
    const f = k / v.k;
    viewRef.current = { k, tx: x - (x - v.tx) * f, ty: y - (y - v.ty) * f };
    redraw();
  }

  // ---- the keyboard: Tab into the map, arrows along edges, Enter opens ------
  const moveFocus = useCallback(
    (dx: number, dy: number) => {
      if (n === 0) return;
      const from = focusNode ?? 0;
      if (focusNode === null) {
        setFocusNode(0);
        return;
      }
      const fx = layout.nodes.x[from]!;
      const fy = layout.nodes.y[from]!;
      // Prefer a node joined to this one by an edge, in the direction pressed;
      // else the nearest node that way.
      const pick = (candidates: Iterable<number>) => {
        let best: number | null = null;
        let bestScore = Infinity;
        for (const j of candidates) {
          if (j === from) continue;
          const vx = layout.nodes.x[j]! - fx;
          const vy = layout.nodes.y[j]! - fy;
          const along = vx * dx + vy * dy;
          if (along <= 0) continue;
          const across = Math.abs(vx * dy - vy * dx);
          const score = along + across * 2;
          if (score < bestScore) {
            bestScore = score;
            best = j;
          }
        }
        return best;
      };
      const next = pick(neighbours[from]!) ?? pick(Array.from({ length: n }, (_, j) => j));
      if (next !== null) setFocusNode(next);
    },
    [focusNode, layout, n, neighbours]
  );

  useEffect(() => {
    if (focusNode === null) return;
    const id = layout.nodes.id[focusNode]!;
    if (!CARDS.has(id)) void fetchCards([id]).then(() => setCardsTick((t) => t + 1));
    // Keep the focused node in view.
    const { k, tx, ty } = viewRef.current;
    const { w, h } = sizeRef.current;
    const px = layout.nodes.x[focusNode]! * k + tx;
    const py = layout.nodes.y[focusNode]! * k + ty;
    if (px < 40 || py < 40 || px > w - 40 || py > h - 40) {
      viewRef.current = { k, tx: tx + (w / 2 - px), ty: ty + (h / 2 - py) };
    }
    redraw();
  }, [focusNode, layout, redraw]);

  const onKey = (e: React.KeyboardEvent) => {
    const dirs: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    if (dirs[e.key]) {
      e.preventDefault();
      moveFocus(...dirs[e.key]!);
    } else if (e.key === "Enter" && focusNode !== null) {
      router.push(`/claims/${layout.nodes.id[focusNode]}/map`);
    } else if (e.key === "Escape") {
      setFocusNode(null);
    } else if (e.key === "+" || e.key === "=") {
      zoomAt(sizeRef.current.w / 2, sizeRef.current.h / 2, 1.4);
    } else if (e.key === "-") {
      zoomAt(sizeRef.current.w / 2, sizeRef.current.h / 2, 1 / 1.4);
    }
  };

  const focusCard = focusNode !== null ? CARDS.get(layout.nodes.id[focusNode]!) : undefined;
  const tipCard = tip ? CARDS.get(layout.nodes.id[tip.node]!) : undefined;
  const panelTag = activeTag ? bySlug.get(activeTag) ?? null : null;

  return (
    <>
      <p className={styles.summary}>
        {summary.nodes.toLocaleString()} nodes · {summary.edges.toLocaleString()} edges ·{" "}
        {summary.assessed.toLocaleString()} assessed · {summary.alone.toLocaleString()} joined to nothing
        {layout.unplaced > 0 && <> · {layout.unplaced.toLocaleString()} not on the map yet</>}
        {at && (
          <>
            <br />
            Read at {at}: {summary.own.toLocaleString()} of its own · {summary.judged.toLocaleString()} below that it
            also judges, {summary.differs.toLocaleString()} of them differently
          </>
        )}
      </p>
      <div className={`${styles.shell}${found ? ` ${styles.searching}` : ""}`}>
        <aside className={styles.rail} aria-label="Topics">
          <div className={styles.railHead}>
            <input
              className={styles.search}
              type="search"
              placeholder={`Find a topic among ${allTags.length.toLocaleString()}`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Find a topic"
            />
          </div>
          <ul className={styles.railList}>
            {shownTags.map((t) => (
              <li
                key={t.slug}
                className={`${styles.railRow}${activeTag === t.slug ? ` ${styles.railRowOn}` : ""}${
                  at && !t.own ? ` ${styles.railRowQuiet}` : ""
                }`}
                onMouseEnter={() => setHoverTag(t.slug)}
                onMouseLeave={() => setHoverTag(null)}
              >
                <Link href={tagHref(t.slug)} onFocus={() => setPinnedTag(t.slug)}>
                  <span className={styles.railName}>
                    <span>{t.name}</span>
                    <span className={styles.railCount}>{t.count.toLocaleString()}</span>
                  </span>
                  <span className={styles.railMeta}>
                    {at && (t.own ?? 0) > 0 && (
                      <span className={styles.railOwn}>
                        {t.own!.toLocaleString()} {at}&rsquo;s own
                        <br />
                      </span>
                    )}
                    {edgesWords(t)}
                    {t.work > 0 && <span className={styles.acting}><br />◌ work under way on {t.work}</span>}
                  </span>
                </Link>
              </li>
            ))}
            {shownTags.length === 0 && (
              <li className={styles.railMeta} style={{ padding: "0.6rem 0.8rem" }}>
                No topic matches.
              </li>
            )}
          </ul>
        </aside>

        <div className={styles.stage} ref={stageRef}>
          <canvas
            ref={canvasRef}
            className={styles.canvas}
            tabIndex={0}
            role="application"
            aria-roledescription="map"
            aria-label={`The whole graph${at ? `, read at ${at}` : ""}. Arrow keys move from node to node along edges, Enter opens a node's map, plus and minus zoom.`}
            onKeyDown={onKey}
          />
          <p className={styles.sr} aria-live="polite">
            {focusNode !== null ? focusCard?.text ?? "A node" : ""}
          </p>
          {n === 0 && (
            <div className={styles.empty}>
              The map has not been laid out yet. Nodes are placed by what they say once the layout worker has run.
            </div>
          )}
          {tip && (
            <div
              className={styles.tip}
              style={{
                left: Math.min(tip.x + 14, sizeRef.current.w - 300),
                top: tip.y + 14,
                borderLeftColor: `var(--st-${statusToken(layout.nodes.status[tip.node]!)})`,
              }}
            >
              {tipCard?.text ?? "…"}
              <span className={styles.tipMeta}>
                {layout.nodes.kind[tip.node]} · <TipVerdict layout={layout} i={tip.node} />
                {layout.nodes.work[tip.node] && " · work under way"} · click for its map
              </span>
            </div>
          )}
          <div className={styles.zoom}>
            <button type="button" aria-label="Zoom in" onClick={() => zoomAt(sizeRef.current.w / 2, sizeRef.current.h / 2, 1.5)}>+</button>
            <button type="button" aria-label="Zoom out" onClick={() => zoomAt(sizeRef.current.w / 2, sizeRef.current.h / 2, 1 / 1.5)}>−</button>
            <button type="button" aria-label="Fit the whole graph" onClick={() => fit(true)}>⤢</button>
          </div>
          <Legend at={at} atColour={atColour} />
        </div>

        <aside className={styles.panel} aria-label="Topic">
          {panelTag ? (
            <TagPanel tag={panelTag} tags={tags} bySlug={bySlug} at={at} tagHref={tagHref} />
          ) : found ? (
            <>
              <h2>The search</h2>
              <p className={styles.panelFacts}>
                {foundSet!.size === 0
                  ? found.length === 0
                    ? "Nothing was found."
                    : "None of what was found is on the map yet."
                  : `${foundSet!.size.toLocaleString()} of the ${found.length.toLocaleString()} found ${
                      foundSet!.size === 1 ? "is" : "are"
                    } lit on the map; the rest of the graph is greyed.`}{" "}
                The list is below the map, best match first.
              </p>
              <p className={styles.panelFacts}>
                Point at a topic to see it here; <button type="button" className="linklike" onClick={() => fit(true)}>show the whole map</button>.
              </p>
            </>
          ) : (
            <>
              <h2>{at ? `The graph at ${at}` : "The whole graph"}</h2>
              <p className={styles.panelFacts}>
                Each dot is a node, placed by what it says: nodes about the same thing sit together. Its colour is
                its status, its size the importance its Steward set. Point at a topic to see it here; open it to see
                its nodes and how they are joined.
              </p>
              {at && (
                <p className={styles.panelFacts}>
                  Read at {at}: what its readers read, and nothing of a label it does not read. Its own nodes are
                  squares; a node below that {at} also judges is ringed, in the verdict beneath where the two differ.
                  The rest is grey.
                </p>
              )}
              <p className={styles.panelFacts}>The largest topics:</p>
              <ul className={styles.panelList}>
                {allTags.slice(0, 8).map((t) => (
                  <li key={t.slug}>
                    <Link href={tagHref(t.slug)}>{t.name}</Link>
                    <span className={styles.railCount}>{t.count}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </aside>
      </div>
    </>
  );
}

/** A node's verdict, and read at a label where the label judges a node below, the verdict beneath beside it. */
function TipVerdict({ layout, i }: { layout: GraphLayout; i: number }) {
  const word = (s: string | null) => (s ? STATUS_WORD[s] ?? s : "not yet assessed");
  const status = layout.nodes.status[i] ?? null;
  const mark = layout.nodes.layer?.[i] ?? null;
  if (!layout.at || mark !== "judged") {
    return <>{mark === "own" ? `${layout.at}'s own · ` : ""}{word(status)}</>;
  }
  const beneath = layout.nodes.below?.[i] ?? null;
  return (
    <>
      at {layout.at}: {word(status)} · beneath: {word(beneath)}
      {beneath !== status ? " (judged differently)" : ""}
    </>
  );
}

function TagPanel({
  tag,
  tags,
  bySlug,
  at,
  tagHref,
}: {
  tag: GraphTagArea;
  tags: GraphTags | null;
  bySlug: Map<string, GraphTagArea>;
  at: string | null;
  tagHref: (slug: string) => string;
}) {
  const joined = (tags?.bundles ?? [])
    .filter((b) => b.a === tag.slug || b.b === tag.slug)
    .slice(0, 6)
    .map((b) => ({ other: bySlug.get(b.a === tag.slug ? b.b : b.a), edges: b.edges }))
    .filter((j): j is { other: GraphTagArea; edges: number } => !!j.other);
  return (
    <>
      <h2>{tag.name}</h2>
      <p className={styles.panelFacts}>
        {tag.count.toLocaleString()} {tag.count === 1 ? "node" : "nodes"}
        {at && (
          <>
            {" "}
            · {(tag.own ?? 0).toLocaleString()} {at}&rsquo;s own
          </>
        )}
        <br />
        {edgesWords(tag)}
        {tag.work > 0 && (
          <>
            <br />
            <span className={styles.acting}>◌ work under way on {tag.work}</span>
          </>
        )}
      </p>
      {joined.length > 0 && (
        <>
          <p className={styles.panelFacts} style={{ marginBottom: 0 }}>Joined most to:</p>
          <ul className={styles.panelList}>
            {joined.map((j) => (
              <li key={j.other.slug}>
                <Link href={tagHref(j.other.slug)}>{j.other.name}</Link>
                <span className={styles.railCount}>{j.edges}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className={styles.panelActions}>
        <Link href={tagHref(tag.slug)}>Open the topic →</Link>
        <Link href={graphTagHref(tag.slug, { assessed: "all", at, label: at })}>As a list →</Link>
      </div>
    </>
  );
}

export function Legend({ inline = false, at = null, atColour }: { inline?: boolean; at?: string | null; atColour?: string }) {
  return (
    <div className={inline ? styles.legendInline : styles.legend} aria-label="Legend">
      {at && (
        <>
          <span>
            <span className={`${styles.swatch} ${styles.squareSwatch}`} style={{ background: atColour ?? "var(--ink)" }} />
            {at}&rsquo;s own
          </span>
          <span>
            <span
              className={styles.swatch}
              style={{ background: "var(--st-supported)", boxShadow: "0 0 0 2px var(--st-contradicted)" }}
            />
            judged here differently (rim: beneath)
          </span>
          <span>
            <span className={styles.swatch} style={{ background: "var(--muted)", opacity: 0.4 }} />
            read here, below
          </span>
        </>
      )}
      {(["verified", "supported", "inconclusive", "doubtful", "contradicted"] as const).map((s) => (
        <span key={s}>
          <span className={styles.swatch} style={{ background: `var(--st-${s})` }} />
          {s}
        </span>
      ))}
      <span>
        <span className={styles.swatch} style={{ background: "var(--st-unknown)" }} />
        judged (quantity, question)
      </span>
      <span>
        <span className={`${styles.swatch} ${styles.hollow}`} />
        not yet assessed
      </span>
      <span>
        <span className={`${styles.swatch} ${styles.ring}`} />
        work under way
      </span>
      <span>size: importance</span>
    </div>
  );
}

/** "N edges inside · M out", in the right number. */
function edgesWords(t: { edges_inside: number; edges_out: number }): string {
  return `${t.edges_inside.toLocaleString()} ${t.edges_inside === 1 ? "edge" : "edges"} inside · ${t.edges_out.toLocaleString()} out`;
}

/** A colour the canvas can draw: a `var(--token)` is read from the page. */
function resolveColour(color: string): string {
  const m = /^var\((--[\w-]+)\)$/.exec(color.trim());
  if (!m) return color;
  return getComputedStyle(document.documentElement).getPropertyValue(m[1]!).trim() || "#777";
}

/**
 * A colour with an alpha, for canvas strokes over the page's tokens, which
 * are hex. A token in another form is drawn opaque rather than guessed at.
 */
function withAlpha(color: string, alpha: number): string {
  const hex = color.trim().replace(/^#/, "");
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  if (!/^[0-9a-f]{6}$/i.test(full)) return color;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
