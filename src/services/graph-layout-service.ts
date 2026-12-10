/**
 * The whole-graph map's positions (docs/graph-view.md): laying the graph
 * out, and placing each node that arrives after.
 *
 * A layout is made once, when there is none, or when an operator asks for
 * a new one (scripts/graph-layout.ts). It takes each node's nearest
 * neighbours by meaning from the embeddings and projects them to two
 * coordinates (graph-projection.ts). Every node added after is placed among
 * its nearest neighbours that already have a place, and nothing else moves,
 * so the map a reader learned stays the map.
 *
 * Positions and labels. A position is a row at its node's label, so a
 * reader is given only the places of nodes they may read. A place must
 * also not be made from what its readers cannot read: the joint layout is
 * made from the nodes at the labels that every label holding nodes reads
 * (on the public graph, all of it), and a node at any other label is placed
 * only among neighbours at labels its own label reads.
 *
 * No model is called: the embeddings exist already, and this reads them.
 */
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { placeAmong, projectNeighbours, type Neighbour } from "./graph-projection.js";

/** Neighbours each node is laid out by. UMAP's own default. */
const LAYOUT_NEIGHBOURS = 15;
/** Neighbours a node placed later is put among. */
const PLACE_NEIGHBOURS = 8;
/** Nodes asked for their neighbours in one statement. */
const NEIGHBOUR_BATCH = 250;
/** Nodes placed in one pass of the placer. */
export const PLACE_BATCH = 200;

const LOCK = `SELECT pg_advisory_xact_lock(hashtext('minerval:graph-layout'))`;

const SYSTEM_REASON =
  "The map's positions are made at every label: each node's place is written at its own label, from neighbours its label reads.";

/** The nodes that have a place on the map: active, not merged, with an embedding. */
const placeable = (c: string) => `${c}.state = 'active' AND ${c}.merged_into IS NULL AND ${c}.embedding IS NOT NULL`;

/**
 * The labels the joint layout is made from: those that every label holding
 * a placeable node reads. Where no label is read by all of them, the one
 * holding the most nodes; the rest are placed among what they read.
 */
async function layoutLabels(query: TxQuery["query"]): Promise<string[]> {
  const shared = await query<{ label: string }>(
    `WITH holding AS (
       SELECT sensitivity_label AS label, count(*) AS n FROM claims c WHERE ${placeable("c")} GROUP BY sensitivity_label
     )
     SELECT h.label FROM holding h
      WHERE NOT EXISTS (
        SELECT 1 FROM holding m
         WHERE NOT (h.label = ANY (minerval_labels_readable_from(ARRAY[m.label]))))`
  );
  if (shared.length > 0) return shared.map((r) => r.label);
  const [most] = await query<{ label: string }>(
    `SELECT sensitivity_label AS label FROM claims c WHERE ${placeable("c")}
      GROUP BY sensitivity_label ORDER BY count(*) DESC, sensitivity_label LIMIT 1`
  );
  return most ? [most.label] : [];
}

export interface LayoutResult {
  version: number;
  laidOut: number;
}

/**
 * Lay the graph out afresh: a new layout version, every node at the shared
 * labels placed jointly, every other place cleared for the placer to make
 * again among the new ones. Serialized: a second caller waits, then makes
 * its own.
 */
export async function layOutGraph(options: { epochs?: number; seed?: number } = {}): Promise<LayoutResult> {
  return withSystemClearance(SYSTEM_REASON, () =>
    withTransaction(async (tx) => {
      await tx.query(LOCK);
      const labels = await layoutLabels(tx.query.bind(tx));
      const nodes = await tx.query<{ id: string }>(
        `SELECT id FROM claims c WHERE ${placeable("c")} AND sensitivity_label = ANY ($1::text[]) ORDER BY id`,
        [labels]
      );
      const index = new Map(nodes.map((n, i) => [n.id, i]));
      const neighbours: Neighbour[][] = nodes.map(() => []);
      for (let start = 0; start < nodes.length; start += NEIGHBOUR_BATCH) {
        const ids = nodes.slice(start, start + NEIGHBOUR_BATCH).map((n) => n.id);
        const rows = await tx.query<{ id: string; neighbour: string; similarity: number }>(
          `SELECT c.id, n.id AS neighbour, 1 - (c.embedding <=> n.embedding) AS similarity
             FROM claims c
             CROSS JOIN LATERAL (
               SELECT n.id, n.embedding FROM claims n
                WHERE ${placeable("n")} AND n.id <> c.id
                  AND n.sensitivity_label = ANY ($2::text[])
                ORDER BY n.embedding <=> c.embedding
                LIMIT $3) n
            WHERE c.id = ANY ($1::uuid[])`,
          [ids, labels, LAYOUT_NEIGHBOURS]
        );
        for (const r of rows) {
          const i = index.get(r.id);
          const j = index.get(r.neighbour);
          if (i !== undefined && j !== undefined) neighbours[i]!.push({ index: j, similarity: Number(r.similarity) });
        }
      }
      const points = projectNeighbours(neighbours, { epochs: options.epochs, seed: options.seed });
      const [prior] = await tx.query<{ v: number | null }>(`SELECT max(layout_version) AS v FROM graph_positions`);
      const version = (prior?.v ?? 0) + 1;
      await tx.query(`DELETE FROM graph_positions`);
      if (nodes.length > 0) {
        await tx.query(
          `INSERT INTO graph_positions (node_id, layout_version, x, y, placed_by, sensitivity_label)
           SELECT p.id, $2, p.x, p.y, 'layout', c.sensitivity_label
             FROM unnest($1::uuid[], $3::real[], $4::real[]) AS p(id, x, y)
             JOIN claims c ON c.id = p.id`,
          [nodes.map((n) => n.id), version, points.map((p) => p[0]), points.map((p) => p[1])]
        );
      }
      return { version, laidOut: nodes.length };
    })
  );
}

/**
 * Place up to `limit` nodes that have no place yet, most important first,
 * each among its nearest placed neighbours at labels its own label reads.
 * Does nothing until a layout exists. Returns how many it placed.
 */
export async function placeNewNodes(limit: number = PLACE_BATCH): Promise<number> {
  return withSystemClearance(SYSTEM_REASON, () =>
    withTransaction(async (tx) => {
      await tx.query(LOCK);
      const [layout] = await tx.query<{ v: number | null }>(`SELECT max(layout_version) AS v FROM graph_positions`);
      if (layout?.v == null) return 0;
      const waiting = await tx.query<{ id: string }>(
        `SELECT c.id FROM claims c
          WHERE ${placeable("c")}
            AND NOT EXISTS (SELECT 1 FROM graph_positions p WHERE p.node_id = c.id)
          ORDER BY c.importance DESC, c.created_at, c.id
          LIMIT $1`,
        [limit]
      );
      if (waiting.length === 0) return 0;
      const rows = await tx.query<{ id: string; x: number; y: number; similarity: number }>(
        `SELECT c.id, n.x, n.y, n.similarity
           FROM claims c
           CROSS JOIN LATERAL (SELECT minerval_labels_readable_from(ARRAY[c.sensitivity_label]) AS reads) r
           CROSS JOIN LATERAL (
             SELECT p.x, p.y, 1 - (o.embedding <=> c.embedding) AS similarity
               FROM graph_positions p
               JOIN claims o ON o.id = p.node_id
              WHERE o.embedding IS NOT NULL AND o.id <> c.id
                AND p.sensitivity_label = ANY (r.reads)
              ORDER BY o.embedding <=> c.embedding
              LIMIT $2) n
          WHERE c.id = ANY ($1::uuid[])`,
        [waiting.map((w) => w.id), PLACE_NEIGHBOURS]
      );
      const near = new Map<string, Array<{ x: number; y: number; similarity: number }>>();
      for (const r of rows) {
        const list = near.get(r.id) ?? [];
        list.push({ x: Number(r.x), y: Number(r.y), similarity: Number(r.similarity) });
        near.set(r.id, list);
      }
      const points = waiting.map((w) => placeAmong(w.id, near.get(w.id) ?? []));
      await tx.query(
        `INSERT INTO graph_positions (node_id, layout_version, x, y, placed_by, sensitivity_label)
         SELECT p.id, $2, p.x, p.y, 'neighbours', c.sensitivity_label
           FROM unnest($1::uuid[], $3::real[], $4::real[]) AS p(id, x, y)
           JOIN claims c ON c.id = p.id
         ON CONFLICT DO NOTHING`,
        [waiting.map((w) => w.id), layout.v, points.map((p) => p[0]), points.map((p) => p[1])]
      );
      return waiting.length;
    })
  );
}

/** Whether a layout exists. */
export async function hasLayout(): Promise<boolean> {
  return withSystemClearance(SYSTEM_REASON, async () => {
    const [row] = await rawQuery<{ any: boolean }>(`SELECT EXISTS (SELECT 1 FROM graph_positions) AS any`);
    return row?.any === true;
  });
}

/**
 * One tick of the layout worker: lay the graph out if it has never been,
 * then place what is waiting, a batch at a time, until none is.
 */
export async function graphLayoutTick(): Promise<{ laidOut: number; placed: number }> {
  let laidOut = 0;
  if (!(await hasLayout())) {
    laidOut = (await layOutGraph()).laidOut;
    // A graph with nothing to lay out yet stays without a layout.
    if (laidOut === 0) return { laidOut, placed: 0 };
  }
  let placed = 0;
  for (;;) {
    const n = await placeNewNodes();
    placed += n;
    if (n < PLACE_BATCH) break;
  }
  return { laidOut, placed };
}
