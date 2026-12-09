/**
 * Where each node sits on the whole-graph map (docs/graph-view.md): two
 * coordinates per node, from what the node says.
 *
 * The input is each node's nearest neighbours by meaning (cosine similarity
 * of the embeddings the Matcher already keeps), not the edges of the graph:
 * over a third of the graph is joined to nothing, and every node needs a
 * place. The method is the layout step of UMAP (McInnes, Healy and
 * Melville, 2018), written out here because it is short and the codebase
 * takes no graph library: the neighbour lists become weights, and points
 * are pulled together along them and pushed apart from random others until
 * they settle. Nothing in it reads a node's edges or its degree, so a node
 * many others rest on is not drawn to the middle for that (§VI.2:
 * importance is the Steward's to set, not a count of dependents).
 *
 * Everything is deterministic for the same input: the random numbers come
 * from a seeded generator, so a layout is reproducible.
 *
 * A layout is made rarely. A node added later is placed among its nearest
 * neighbours that already have a place (placeAmong) and nothing else moves,
 * so a reader's map does not reshuffle as the graph grows.
 */

export interface Neighbour {
  /** Index of the neighbour in the same input. */
  index: number;
  /** Cosine similarity, -1 to 1. */
  similarity: number;
}

export interface ProjectionOptions {
  /** Passes over the edges. More settles further; 200 is plenty for thousands of nodes. */
  epochs?: number;
  /** Random others pushed away per pull. */
  negativeSamples?: number;
  seed?: number;
  /** Half the side of the square the result is scaled into. */
  extent?: number;
}

/** A small seeded generator (mulberry32): the same seed gives the same layout. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A number from a string, for a seed or an offset that depends on a node's id alone. */
export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * The neighbour lists as symmetric weights between 0 and 1, as UMAP makes
 * them: each node's distances are scaled so its nearest neighbour counts 1
 * and the sum of its weights is log2(k), then the two directions of a pair
 * are joined as a fuzzy union (a + b - ab).
 */
export function neighbourWeights(neighbours: readonly Neighbour[][]): Map<number, Map<number, number>> {
  const directed: Array<Map<number, number>> = neighbours.map((list) => {
    const out = new Map<number, number>();
    const own = list.filter((n) => Number.isFinite(n.similarity));
    if (own.length === 0) return out;
    const distances = own.map((n) => Math.max(0, 1 - n.similarity));
    const rho = Math.min(...distances);
    const target = Math.log2(Math.max(2, own.length));
    // Find sigma so that the weights sum to the target.
    let lo = 0;
    let hi = Infinity;
    let sigma = 1;
    for (let step = 0; step < 64; step++) {
      let sum = 0;
      for (const d of distances) sum += Math.exp(-Math.max(0, d - rho) / sigma);
      if (Math.abs(sum - target) < 1e-5) break;
      if (sum > target) {
        hi = sigma;
        sigma = (lo + hi) / 2;
      } else {
        lo = sigma;
        sigma = hi === Infinity ? sigma * 2 : (lo + hi) / 2;
      }
    }
    own.forEach((n, i) => {
      const w = Math.exp(-Math.max(0, distances[i]! - rho) / sigma);
      out.set(n.index, Math.max(out.get(n.index) ?? 0, w));
    });
    return out;
  });
  const sym = new Map<number, Map<number, number>>();
  directed.forEach((out, i) => {
    for (const [j, a] of out) {
      if (j === i) continue;
      const b = directed[j]?.get(i) ?? 0;
      const w = a + b - a * b;
      const lo = Math.min(i, j);
      const hi = Math.max(i, j);
      const row = sym.get(lo) ?? new Map<number, number>();
      row.set(hi, Math.max(row.get(hi) ?? 0, w));
      sym.set(lo, row);
    }
  });
  return sym;
}

// The curve UMAP fits for min_dist 0.1 and spread 1: how strongly two
// points at a given distance count as near.
const A = 1.577;
const B = 0.8951;

const clip = (v: number) => (v > 4 ? 4 : v < -4 ? -4 : v);

/**
 * Two coordinates per node from its neighbour lists, scaled into a square
 * of side 2 × extent around the origin. `neighbours[i]` lists node i's
 * nearest others; a node with none is placed by the repulsion alone, at
 * the edge of the rest.
 */
export function projectNeighbours(
  neighbours: readonly Neighbour[][],
  options: ProjectionOptions = {}
): Array<[number, number]> {
  const n = neighbours.length;
  if (n === 0) return [];
  if (n === 1) return [[0, 0]];
  const epochs = options.epochs ?? 200;
  const negatives = options.negativeSamples ?? 5;
  const random = seededRandom(options.seed ?? 1);
  const extent = options.extent ?? 1000;

  const weights = neighbourWeights(neighbours);
  const edges: Array<[number, number, number]> = [];
  for (const [i, row] of weights) for (const [j, w] of row) edges.push([i, j, w]);
  const maxWeight = edges.reduce((m, e) => Math.max(m, e[2]), 0) || 1;

  // A random start in a square of side 20, as UMAP's own random start.
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = random() * 20 - 10;
    y[i] = random() * 20 - 10;
  }

  // Each edge is taken in proportion to its weight: once an epoch at the
  // heaviest, every few epochs at the lightest (UMAP's epochs_per_sample).
  const every = edges.map((e) => maxWeight / e[2]);
  const due = every.slice();

  for (let epoch = 0; epoch < epochs; epoch++) {
    const rate = 1 - epoch / epochs;
    for (let e = 0; e < edges.length; e++) {
      if (due[e]! > epoch + 1) continue;
      due[e]! += every[e]!;
      const [i, j] = edges[e]!;
      let dx = x[i]! - x[j]!;
      let dy = y[i]! - y[j]!;
      let d2 = dx * dx + dy * dy;
      if (d2 > 0) {
        const pull = (-2 * A * B * Math.pow(d2, B - 1)) / (1 + A * Math.pow(d2, B));
        const gx = clip(pull * dx) * rate;
        const gy = clip(pull * dy) * rate;
        x[i]! += gx;
        y[i]! += gy;
        x[j]! -= gx;
        y[j]! -= gy;
      }
      for (let s = 0; s < negatives; s++) {
        const k = Math.floor(random() * n);
        if (k === i) continue;
        dx = x[i]! - x[k]!;
        dy = y[i]! - y[k]!;
        d2 = dx * dx + dy * dy;
        const push = (2 * B) / ((0.001 + d2) * (1 + A * Math.pow(d2, B)));
        x[i]! += (d2 > 0 ? clip(push * dx) : 4) * rate;
        y[i]! += (d2 > 0 ? clip(push * dy) : 4) * rate;
      }
    }
  }

  return fitToExtent(x, y, extent);
}

/**
 * Centre the points and scale them so the farthest but a few sit at the
 * extent: a lone outlier does not squash everything else into the middle.
 */
function fitToExtent(x: Float64Array, y: Float64Array, extent: number): Array<[number, number]> {
  const n = x.length;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) {
    cx += x[i]!;
    cy += y[i]!;
  }
  cx /= n;
  cy /= n;
  const radii: number[] = [];
  for (let i = 0; i < n; i++) radii.push(Math.max(Math.abs(x[i]! - cx), Math.abs(y[i]! - cy)));
  radii.sort((a, b) => a - b);
  const reach = radii[Math.min(n - 1, Math.floor(n * 0.98))] || 1;
  const scale = extent / reach;
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const px = (x[i]! - cx) * scale;
    const py = (y[i]! - cy) * scale;
    out.push([round(clamp(px, extent * 1.2)), round(clamp(py, extent * 1.2))]);
  }
  return out;
}

const clamp = (v: number, m: number) => (v > m ? m : v < -m ? -m : v);
const round = (v: number) => Math.round(v * 10) / 10;

/**
 * A place for a node added after the layout: the weighted middle of its
 * nearest placed neighbours, nudged off it by an offset its id fixes, so
 * two nodes with the same neighbours do not sit on one spot. A node with no
 * placed neighbour goes on a ring outside the rest, at an angle its id fixes.
 */
export function placeAmong(
  id: string,
  neighbours: ReadonlyArray<{ x: number; y: number; similarity: number }>,
  options: { extent?: number; nudge?: number } = {}
): [number, number] {
  const extent = options.extent ?? 1000;
  const nudge = options.nudge ?? 12;
  const h = hashString(id);
  const angle = ((h % 3600) / 3600) * 2 * Math.PI;
  const usable = neighbours.filter((n) => Number.isFinite(n.x) && Number.isFinite(n.y));
  if (usable.length === 0) {
    return [round(Math.cos(angle) * extent * 1.1), round(Math.sin(angle) * extent * 1.1)];
  }
  let sx = 0;
  let sy = 0;
  let sw = 0;
  for (const n of usable) {
    // Nearer neighbours count for more; a similarity at or below zero still counts a little.
    const w = Math.pow(Math.max(0.01, n.similarity), 4);
    sx += n.x * w;
    sy += n.y * w;
    sw += w;
  }
  const r = nudge * (0.5 + ((h >>> 12) % 1000) / 2000);
  return [round(sx / sw + Math.cos(angle) * r), round(sy / sw + Math.sin(angle) * r)];
}
