/**
 * The reads behind /graph (docs/graph-view.md): the whole graph as places,
 * its edges, its tags as areas, and one tag laid out.
 *
 * Every read runs at the reader's clearance, as every read does: a reader
 * is given the nodes, edges, tags and places they may read and nothing
 * else. Counts are made at read time from what came back, never stored, so
 * a count never says how many nodes a reader cannot see.
 *
 * Status is colour and importance is size; a node with work under way is
 * marked. Who pays for the work is not said here: funding stays on the
 * node's page, away from its verdict (§VI.3).
 */
import { rawQuery } from "../db/client.js";
import { importanceSql, notSetAsideSql } from "./overlay-service.js";
import { oneTagForSlugSql } from "./layer-service.js";
import { resolveTagBySlug } from "./tag-service.js";
import { tagPieces } from "./graph-tag-pieces.js";

/** A node that is drawn: active and not merged. */
const drawn = (c: string) => `${c}.state = 'active' AND ${c}.merged_into IS NULL`;

/**
 * The node's status as the map colours it: a claim's verdict; `judged` for
 * a quantity, question or artifact with a judgment in force (those have no
 * true-or-false colour); null where nothing is judged yet.
 */
const STATUS_SQL = `CASE c.kind
    WHEN 'claim' THEN a.status
    WHEN 'quantity' THEN CASE WHEN qe.claim_id IS NOT NULL THEN 'judged' END
    WHEN 'question' THEN CASE WHEN qa.claim_id IS NOT NULL THEN 'judged' END
    WHEN 'artifact' THEN CASE WHEN aa.claim_id IS NOT NULL THEN 'judged' END
  END`;

const JUDGMENT_JOINS = `
  LEFT JOIN assessments_in_force a ON a.claim_id = c.id
  LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
  LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id
  LEFT JOIN artifact_assessments_in_force aa ON aa.claim_id = c.id`;

/** Work under way on the node: a Steward run on it now, or work open on the ledger for it. */
const WORK_SQL = `(c.steward_state = 'running' OR EXISTS (
    SELECT 1 FROM actions w WHERE w.claim_id = c.id AND w.status IN ('open', 'running')))`;

/** The edges between drawn nodes, once each whatever layers record them, none set aside. */
const EDGES_SQL = `
  SELECT DISTINCT cr.parent_claim_id AS parent, cr.child_claim_id AS child, cr.relation_type AS relation
    FROM claim_relationships cr
    JOIN claims cp ON cp.id = cr.parent_claim_id
    JOIN claims cc ON cc.id = cr.child_claim_id
   WHERE ${drawn("cp")} AND ${drawn("cc")}${notSetAsideSql("claim_relationships", "cr.id")}`;

/**
 * Which drawn nodes carry which tag, by slug: the same slug recorded at
 * two layers is one tag to a reader of both (layer-service.ts).
 */
const MEMBERS_SQL = `
  SELECT DISTINCT t.slug, tg.subject_id AS node_id
    FROM taggings tg
    JOIN tags tt ON tt.id = tg.tag_id
    JOIN tags t ON t.slug = tt.slug AND t.status = 'active'${oneTagForSlugSql("t")}
    JOIN claims c ON c.id = tg.subject_id
   WHERE tg.subject_kind = 'claim' AND ${drawn("c")}`;

export interface GraphLayout {
  /** The layout the places belong to; null while the graph has never been laid out. */
  version: number | null;
  /** One entry per node, in the same order in every array. */
  nodes: {
    id: string[];
    x: number[];
    y: number[];
    kind: string[];
    status: Array<string | null>;
    importance: number[];
    work: boolean[];
  };
  /** Drawn nodes the reader may read that have no place yet (new, or without an embedding). */
  unplaced: number;
}

export async function graphLayout(): Promise<GraphLayout> {
  const rows = await rawQuery<{
    id: string;
    x: number;
    y: number;
    kind: string;
    status: string | null;
    importance: number;
    work: boolean;
    version: number;
  }>(
    `SELECT c.id, p.x, p.y, c.kind, ${STATUS_SQL} AS status, ${importanceSql("c")} AS importance,
            ${WORK_SQL} AS work, p.layout_version AS version
       FROM graph_positions p
       JOIN claims c ON c.id = p.node_id
       ${JUDGMENT_JOINS}
      WHERE ${drawn("c")}
      ORDER BY ${importanceSql("c")} DESC, c.id`
  );
  const [count] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM claims c
      WHERE ${drawn("c")} AND NOT EXISTS (SELECT 1 FROM graph_positions p WHERE p.node_id = c.id)`
  );
  // One node may hold a place at two layers only where two labels that do
  // not read each other placed it; the reader is given the first.
  const seen = new Set<string>();
  const nodes: GraphLayout["nodes"] = { id: [], x: [], y: [], kind: [], status: [], importance: [], work: [] };
  let version: number | null = null;
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    nodes.id.push(r.id);
    nodes.x.push(Number(r.x));
    nodes.y.push(Number(r.y));
    nodes.kind.push(r.kind);
    nodes.status.push(r.status);
    nodes.importance.push(Number(r.importance));
    nodes.work.push(r.work === true);
    version = Math.max(version ?? 0, Number(r.version));
  }
  return { version, nodes, unplaced: count?.n ?? 0 };
}

export interface GraphEdges {
  parent: string[];
  child: string[];
  relation: string[];
}

export async function graphEdges(): Promise<GraphEdges> {
  const rows = await rawQuery<{ parent: string; child: string; relation: string }>(EDGES_SQL);
  return {
    parent: rows.map((r) => r.parent),
    child: rows.map((r) => r.child),
    relation: rows.map((r) => r.relation),
  };
}

export interface GraphTagArea {
  slug: string;
  name: string;
  /** Drawn nodes that carry the tag. */
  count: number;
  /** Where the tag's placed nodes sit: their middle and their spread. Null where none is placed. */
  area: { x: number; y: number; rx: number; ry: number } | null;
  /** Edges with both ends in the tag, and edges with one end in it. */
  edges_inside: number;
  edges_out: number;
  /** The tag's nodes with work under way. */
  work: number;
}

export interface GraphTags {
  tags: GraphTagArea[];
  /** How many edges join two tags, for the heaviest pairs, each drawn as one line. */
  bundles: Array<{ a: string; b: string; edges: number }>;
}

/** The pairs of tags drawn as bundles: the heaviest this many. */
const BUNDLES = 400;

export async function graphTags(): Promise<GraphTags> {
  const tags = await rawQuery<{
    slug: string;
    name: string;
    count: number;
    placed: number;
    x: number | null;
    y: number | null;
    rx: number | null;
    ry: number | null;
    work: number;
    inside: number | null;
    touching: number | null;
  }>(
    `WITH members AS (${MEMBERS_SQL}),
          edges AS (SELECT row_number() OVER () AS k, e.* FROM (${EDGES_SQL}) e),
          inside AS (
            SELECT mp.slug, count(*)::int AS n FROM edges e
              JOIN members mp ON mp.node_id = e.parent
              JOIN members mc ON mc.node_id = e.child AND mc.slug = mp.slug
             GROUP BY mp.slug),
          touching AS (
            SELECT slug, count(DISTINCT k)::int AS n FROM (
              SELECT m.slug, e.k FROM edges e JOIN members m ON m.node_id = e.parent
              UNION ALL
              SELECT m.slug, e.k FROM edges e JOIN members m ON m.node_id = e.child) x
             GROUP BY slug)
     SELECT t.slug, t.name, count(*)::int AS count, count(p.x)::int AS placed,
            avg(p.x) AS x, avg(p.y) AS y, stddev_pop(p.x) AS rx, stddev_pop(p.y) AS ry,
            count(*) FILTER (WHERE ${WORK_SQL})::int AS work,
            max(i.n) AS inside, max(o.n) AS touching
       FROM members m
       JOIN tags t ON t.slug = m.slug AND t.status = 'active'${oneTagForSlugSql("t")}
       JOIN claims c ON c.id = m.node_id
       LEFT JOIN LATERAL (SELECT gp.x, gp.y FROM graph_positions gp WHERE gp.node_id = m.node_id LIMIT 1) p ON TRUE
       LEFT JOIN inside i ON i.slug = m.slug
       LEFT JOIN touching o ON o.slug = m.slug
      GROUP BY t.slug, t.name
      ORDER BY count(*) DESC, t.name`
  );
  const bundles = await rawQuery<{ a: string; b: string; edges: number }>(
    `WITH members AS (${MEMBERS_SQL}),
          edges AS (SELECT row_number() OVER () AS k, e.* FROM (${EDGES_SQL}) e)
     SELECT LEAST(mp.slug, mc.slug) AS a, GREATEST(mp.slug, mc.slug) AS b, count(DISTINCT e.k)::int AS edges
       FROM edges e
       JOIN members mp ON mp.node_id = e.parent
       JOIN members mc ON mc.node_id = e.child
      WHERE mp.slug <> mc.slug
      GROUP BY 1, 2
      ORDER BY 3 DESC, 1, 2
      LIMIT $1`,
    [BUNDLES]
  );
  // A slug recorded at two layers that do not read each other comes back
  // once per name; the reader is given the first.
  const seen = new Set<string>();
  return {
    tags: tags
      .filter((t) => (seen.has(t.slug) ? false : (seen.add(t.slug), true)))
      .map((t) => ({
        slug: t.slug,
        name: t.name,
        count: t.count,
        area:
          t.placed > 0 && t.x !== null && t.y !== null
            ? { x: round(t.x), y: round(t.y), rx: round(t.rx ?? 0), ry: round(t.ry ?? 0) }
            : null,
        edges_inside: t.inside ?? 0,
        edges_out: (t.touching ?? 0) - (t.inside ?? 0),
        work: t.work,
      })),
    bundles,
  };
}

const round = (v: number | string) => Math.round(Number(v) * 10) / 10;

export interface GraphTagNode {
  id: string;
  text: string;
  kind: string;
  status: string | null;
  importance: number;
  work: boolean;
  /** Edges from this node to nodes outside the tag: the tick beside a node alone in it. */
  edges_out: number;
}

export interface GraphTagView {
  tag: { slug: string; name: string; description: string };
  /** The slug the request used, where it was a merged one. */
  requested_slug: string | null;
  /** Every drawn node of the tag; `nodes` holds the most important `limit` of them. */
  count: number;
  nodes: GraphTagNode[];
  /** The tag's nodes joined within it, as pieces; then the rest, alone. Ids index `nodes`. */
  pieces: Array<Array<{ id: string; depth: number }>>;
  alone: string[];
  /** Edges among the nodes given, and from them to the outside nodes given. */
  edges: Array<{ parent: string; child: string; relation: string }>;
  /** Nodes outside the tag that the nodes given are joined to, most important first, each with the tag it is most in. */
  outside: Array<{ id: string; text: string; status: string | null; kind: string; importance: number; tag: { slug: string; name: string } | null }>;
  edges_inside: number;
  edges_out: number;
  /** The tags sharing the most nodes with this one, and the tags most joined to it by edges. */
  shares_nodes_with: Array<{ slug: string; name: string; nodes: number }>;
  joined_to: Array<{ slug: string; name: string; edges: number }>;
}

/** Outside nodes given with one tag. */
const OUTSIDE = 60;

/** One tag, its most important `limit` nodes laid out as pieces and nodes alone. Null where no such tag. */
export async function graphTag(slug: string, limit: number): Promise<GraphTagView | null> {
  const tag = await resolveTagBySlug(slug);
  if (!tag) return null;
  const all = await rawQuery<Omit<GraphTagNode, "edges_out">>(
    `WITH members AS (${MEMBERS_SQL})
     SELECT c.id, c.text, c.kind, ${STATUS_SQL} AS status, ${importanceSql("c")} AS importance,
            ${WORK_SQL} AS work
       FROM members m
       JOIN claims c ON c.id = m.node_id
       ${JUDGMENT_JOINS}
      WHERE m.slug = $1
      ORDER BY ${importanceSql("c")} DESC, c.id`,
    [tag.slug]
  );
  const seen = new Set<string>();
  const members = all.filter((n) => (seen.has(n.id) ? false : (seen.add(n.id), true)));
  const memberIds = new Set(members.map((n) => n.id));

  // Every edge touching the tag, once: the counts and the drawing come from it.
  const touching = await rawQuery<{ parent: string; child: string; relation: string }>(
    `SELECT * FROM (${EDGES_SQL}) e WHERE e.parent = ANY ($1::uuid[]) OR e.child = ANY ($1::uuid[])`,
    [[...memberIds]]
  );
  const outwardAll = touching.filter((e) => !memberIds.has(e.parent) || !memberIds.has(e.child));
  const edgesOut = new Map<string, number>();
  for (const e of outwardAll) {
    const mine = memberIds.has(e.parent) ? e.parent : e.child;
    edgesOut.set(mine, (edgesOut.get(mine) ?? 0) + 1);
  }

  const shown: GraphTagNode[] = members.slice(0, limit).map((n) => ({
    ...n,
    importance: Number(n.importance),
    work: n.work === true,
    edges_out: edgesOut.get(n.id) ?? 0,
  }));
  const shownSet = new Set(shown.map((n) => n.id));
  const inside = touching.filter((e) => shownSet.has(e.parent) && shownSet.has(e.child));
  const outward = outwardAll.filter((e) => shownSet.has(e.parent) || shownSet.has(e.child));
  const outsideIds = [...new Set(outward.map((e) => (memberIds.has(e.parent) ? e.child : e.parent)))];

  const outside = outsideIds.length
    ? await rawQuery<{ id: string; text: string; kind: string; status: string | null; importance: number; tag_slug: string | null; tag_name: string | null }>(
        `WITH members AS (${MEMBERS_SQL}),
              sizes AS (SELECT slug, count(*) AS n FROM members GROUP BY slug)
         SELECT c.id, c.text, c.kind, ${STATUS_SQL} AS status, ${importanceSql("c")} AS importance,
                best.slug AS tag_slug, best.name AS tag_name
           FROM claims c
           ${JUDGMENT_JOINS}
           LEFT JOIN LATERAL (
             SELECT m.slug, t.name FROM members m
               JOIN sizes s ON s.slug = m.slug
               JOIN tags t ON t.slug = m.slug AND t.status = 'active'${oneTagForSlugSql("t")}
              WHERE m.node_id = c.id
              ORDER BY s.n DESC, m.slug LIMIT 1) best ON TRUE
          WHERE c.id = ANY ($1::uuid[])
          ORDER BY ${importanceSql("c")} DESC, c.id
          LIMIT $2`,
        [outsideIds, OUTSIDE]
      )
    : [];
  const outsideGiven = new Set(outside.map((o) => o.id));

  const insideAll = touching.length - outwardAll.length;
  const shares = await rawQuery<{ slug: string; name: string; nodes: number }>(
    `WITH members AS (${MEMBERS_SQL})
     SELECT o.slug, min(t.name) AS name, count(*)::int AS nodes
       FROM members m
       JOIN members o ON o.node_id = m.node_id AND o.slug <> m.slug
       JOIN tags t ON t.slug = o.slug AND t.status = 'active'${oneTagForSlugSql("t")}
      WHERE m.slug = $1
      GROUP BY o.slug ORDER BY 3 DESC, 1 LIMIT 8`,
    [tag.slug]
  );
  const joined = await rawQuery<{ slug: string; name: string; edges: number }>(
    `WITH members AS (${MEMBERS_SQL}),
          mine AS (SELECT node_id FROM members WHERE slug = $1),
          edges AS (SELECT row_number() OVER () AS k, e.* FROM (${EDGES_SQL}) e),
          out_ends AS (
            SELECT e.k, CASE WHEN e.parent IN (SELECT node_id FROM mine) THEN e.child ELSE e.parent END AS other
              FROM edges e
             WHERE (e.parent IN (SELECT node_id FROM mine)) <> (e.child IN (SELECT node_id FROM mine)))
     SELECT m.slug, min(t.name) AS name, count(DISTINCT x.k)::int AS edges
       FROM out_ends x
       JOIN members m ON m.node_id = x.other AND m.slug <> $1
       JOIN tags t ON t.slug = m.slug AND t.status = 'active'${oneTagForSlugSql("t")}
      GROUP BY m.slug ORDER BY 3 DESC, 1 LIMIT 8`,
    [tag.slug]
  );

  const { pieces, alone } = tagPieces(shown, inside);
  return {
    tag: { slug: tag.slug, name: tag.name, description: tag.description },
    requested_slug: tag.slug === slug ? null : slug,
    count: members.length,
    nodes: shown,
    pieces,
    alone,
    edges: [
      ...inside,
      ...outward.filter((e) => outsideGiven.has(e.parent) || outsideGiven.has(e.child)),
    ],
    outside: outside.map((o) => ({
      id: o.id,
      text: o.text,
      kind: o.kind,
      status: o.status,
      importance: Number(o.importance),
      tag: o.tag_slug && o.tag_name ? { slug: o.tag_slug, name: o.tag_name } : null,
    })),
    edges_inside: insideAll,
    edges_out: outwardAll.length,
    shares_nodes_with: shares,
    joined_to: joined,
  };
}
