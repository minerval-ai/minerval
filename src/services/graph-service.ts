/**
 * The reads behind /graph (docs/graph-view.md): the whole graph as places,
 * its edges, its tags as areas, and one tag laid out.
 *
 * Every read runs at the reader's clearance, as every read does: a reader
 * is given the nodes, edges, tags and places they may read and nothing
 * else. Counts are made at read time from what came back, never stored, so
 * a count never says how many nodes a reader cannot see.
 *
 * Each read may be made at one label the reader reads (`at`): the graph as
 * that label's readers have it. Only rows at the labels it reads are
 * given, so labels that do not read each other are never drawn together;
 * a node's status is the judgment standing at that label; and each node is
 * marked as the label's own, as one below that the label also judges (with
 * the judgment standing below it, beside), or neither. Nothing here writes,
 * and no judgment below is changed or replaced (§VIII.4).
 *
 * Status is colour and importance is size; a node with work under way is
 * marked. Who pays for the work is not said here: funding stays on the
 * node's page, away from its verdict (§VI.3).
 */
import { rawQuery } from "../db/client.js";
import { COMMISSIONED_SQL } from "./action-service.js";
import { STEWARD_LEASE_STALE_MINUTES } from "./steward-lease.js";
import { importanceSql, notSetAsideSql } from "./overlay-service.js";
import { oneTagForSlugSql } from "./layer-service.js";
import { resolveTagBySlug } from "./tag-service.js";
import { tagPieces } from "./graph-tag-pieces.js";

/** Reading at a label: its name, and the placeholders of the name and of the labels it reads in one statement. */
interface At {
  label: string;
  p: string;
  reads: string;
}

/** A label read at, with the labels its readers read (itself among them), found once a request. */
interface Reading {
  label: string;
  reads: string[];
}

/**
 * The labels `label`'s readers read, found once a request and bound to each
 * statement as an array, so no statement asks for them again a row.
 */
async function reading(label: string | null | undefined): Promise<Reading | null> {
  if (!label) return null;
  const [row] = await rawQuery<{ reads: string[] }>(
    `SELECT minerval_labels_readable_from(ARRAY[$1::text]) AS reads`,
    [label]
  );
  return { label, reads: row?.reads ?? [label] };
}

/** Binds a reading as the last of `params`, for a read at that label; null for a read of all the reader reads. */
function bindAt(r: Reading | null, params: unknown[]): At | null {
  if (!r) return null;
  params.push(r.label, r.reads);
  const label = `$${params.length - 1}::text`;
  // The label is among its reads already; naming it here too keeps it used, and so typed, in every statement.
  return { label: r.label, p: label, reads: `array_append($${params.length}::text[], ${label})` };
}

/** The labels a label's readers read, itself among them. */
const readsOf = (at: At) => at.reads;

/** ` AND` the row's label is one the label read at reads; empty for a read of everything. */
const inLayer = (at: At | null, labelCol: string) => (at ? ` AND ${labelCol} = ANY (${readsOf(at)})` : "");

/** A node that is drawn: active, not merged, and at a label read at. */
const drawn = (c: string, at: At | null = null) =>
  `${c}.state = 'active' AND ${c}.merged_into IS NULL${inLayer(at, `${c}.sensitivity_label`)}`;

/** A node's importance: the nearest layer's, at the label read at where there is one. */
const importance = (at: At | null) => importanceSql("c", at?.p);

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

const VERSION_VIEWS = [
  "assessments_versions",
  "quantity_estimates_versions",
  "question_assessments_versions",
  "artifact_assessments_versions",
] as const;

/**
 * The claim's verdict that stands among the versions at `labels` (an SQL
 * array): the rule of minerval_version_standing, among those labels only.
 * A version stands unless another was made at a label that reads its label
 * (and is not read by it); where several stand, the most recently made.
 */
function standingVerdict(labels: string, alias: string, extra = ""): string {
  return `LEFT JOIN LATERAL (
      SELECT v.status FROM assessments_versions v
       WHERE v.claim_id = c.id AND v.sensitivity_label = ANY (${labels})${extra.replace(/\$v/g, "v")}
         AND NOT EXISTS (
           SELECT 1 FROM assessments_versions o
            WHERE o.claim_id = c.id AND o.sensitivity_label <> v.sensitivity_label
              AND o.sensitivity_label = ANY (${labels})${extra.replace(/\$v/g, "o")}
              AND v.sensitivity_label = ANY (minerval_labels_readable_from(ARRAY[o.sensitivity_label]))
              AND NOT o.sensitivity_label = ANY (minerval_labels_readable_from(ARRAY[v.sensitivity_label])))
       ORDER BY v.assessed_at DESC, v.id DESC
       LIMIT 1) ${alias} ON TRUE`;
}

/**
 * The status, and the layer marks, of the node aliased `c`. Read of
 * everything: the judgment in force for the reader, and no marks. Read at a
 * label: the judgment standing at that label; `layer` 'own' for a node at
 * the label, 'judged' for a node below that the label has a judgment of,
 * null otherwise; and for a node it judges, `below`, the verdict standing
 * among the labels beneath it.
 */
function judgment(at: At | null): { joins: string; status: string; layer: string; below: string } {
  if (!at) return { joins: JUDGMENT_JOINS, status: STATUS_SQL, layer: "NULL::text", below: "NULL::text" };
  const any = (view: string, cond: string) =>
    `EXISTS (SELECT 1 FROM ${view} j WHERE j.claim_id = c.id AND ${cond})`;
  const inReads = `j.sensitivity_label = ANY (${readsOf(at)})`;
  const atLabel = `j.sensitivity_label = ${at.p}`;
  return {
    joins:
      standingVerdict(readsOf(at), "a") +
      "\n  " +
      standingVerdict(readsOf(at), "ab", ` AND $v.sensitivity_label <> ${at.p}`),
    status: `CASE c.kind
    WHEN 'claim' THEN a.status
    WHEN 'quantity' THEN CASE WHEN ${any("quantity_estimates_versions", inReads)} THEN 'judged' END
    WHEN 'question' THEN CASE WHEN ${any("question_assessments_versions", inReads)} THEN 'judged' END
    WHEN 'artifact' THEN CASE WHEN ${any("artifact_assessments_versions", inReads)} THEN 'judged' END
  END`,
    layer: `CASE WHEN c.sensitivity_label = ${at.p} THEN 'own'
    WHEN ${VERSION_VIEWS.map((v) => any(v, atLabel)).join(" OR ")} THEN 'judged' END`,
    below: `CASE WHEN c.sensitivity_label <> ${at.p} AND (${VERSION_VIEWS.map((v) => any(v, atLabel)).join(" OR ")})
    THEN CASE c.kind WHEN 'claim' THEN ab.status
      WHEN 'quantity' THEN CASE WHEN ${any("quantity_estimates_versions", `${inReads} AND j.sensitivity_label <> ${at.p}`)} THEN 'judged' END
      WHEN 'question' THEN CASE WHEN ${any("question_assessments_versions", `${inReads} AND j.sensitivity_label <> ${at.p}`)} THEN 'judged' END
      WHEN 'artifact' THEN CASE WHEN ${any("artifact_assessments_versions", `${inReads} AND j.sensitivity_label <> ${at.p}`)} THEN 'judged' END
    END END`,
  };
}

/**
 * Work under way on the node: a Steward run on it now (its lease fresh), an
 * action on it running, an open action on it that a live commission pays
 * for, which an executor will pick (nextRunnableAction), or an order for it
 * queued or running (assessmentUnderWay). An open row nobody has paid for is
 * work the ledger keeps open and visible, which may wait indefinitely
 * (constitution §VI.3), and is not under way.
 */
const WORK_SQL = `((c.steward_state = 'running' AND c.stewarded_at > now() - interval '${STEWARD_LEASE_STALE_MINUTES} minutes')
    OR EXISTS (SELECT 1 FROM actions a WHERE a.claim_id = c.id
                AND (a.status = 'running' OR (a.status = 'open' AND ${COMMISSIONED_SQL})))
    OR EXISTS (SELECT 1 FROM assessment_orders o WHERE o.claim_id = c.id AND o.status IN ('pending', 'running')))`;

/** The edges between drawn nodes, once each whatever layers record them, none set aside. */
const edgesSql = (at: At | null) => `
  SELECT DISTINCT cr.parent_claim_id AS parent, cr.child_claim_id AS child, cr.relation_type AS relation
    FROM claim_relationships cr
    JOIN claims cp ON cp.id = cr.parent_claim_id
    JOIN claims cc ON cc.id = cr.child_claim_id
   WHERE ${drawn("cp", at)} AND ${drawn("cc", at)}${inLayer(at, "cr.sensitivity_label")}${notSetAsideSql("claim_relationships", "cr.id", at?.p)}`;

/**
 * Which drawn nodes carry which tag, by slug: the same slug recorded at
 * two layers is one tag to a reader of both (layer-service.ts).
 */
const membersSql = (at: At | null) => `
  SELECT DISTINCT t.slug, tg.subject_id AS node_id
    FROM taggings tg
    JOIN tags tt ON tt.id = tg.tag_id
    JOIN tags t ON t.slug = tt.slug AND t.status = 'active'${oneTagForSlugSql("t")}${inLayer(at, "t.sensitivity_label")}
    JOIN claims c ON c.id = tg.subject_id
   WHERE tg.subject_kind = 'claim' AND ${drawn("c", at)}${inLayer(at, "tg.sensitivity_label")}${inLayer(at, "tt.sensitivity_label")}`;

/** A label holding nodes the reader reads, with how many. */
export interface GraphLabel {
  name: string;
  nodes: number;
}

/**
 * The labels the reader may read the map at: those holding drawn nodes the
 * reader reads, largest first. One, on the public graph.
 */
export async function graphLabels(): Promise<GraphLabel[]> {
  return rawQuery<GraphLabel>(
    `SELECT c.sensitivity_label AS name, count(*)::int AS nodes FROM claims c
      WHERE ${drawn("c")} GROUP BY 1 ORDER BY 2 DESC, 1`
  );
}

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
    /** Read at a label: 'own' for its own nodes, 'judged' for a node below it judges, else null. */
    layer?: Array<"own" | "judged" | null>;
    /** Read at a label: for a node below it judges, the status standing beneath it. */
    below?: Array<string | null>;
  };
  /** Drawn nodes the reader may read that have no place yet (new, or without an embedding). */
  unplaced: number;
  /** The label read at, or null. */
  at: string | null;
  /** The labels the map may be read at. */
  labels: GraphLabel[];
}

export async function graphLayout(atLabel?: string | null): Promise<GraphLayout> {
  const r = await reading(atLabel);
  const params: unknown[] = [];
  const at = bindAt(r, params);
  const j = judgment(at);
  const rows = await rawQuery<{
    id: string;
    x: number;
    y: number;
    kind: string;
    status: string | null;
    importance: number;
    work: boolean;
    version: number;
    layer: "own" | "judged" | null;
    below: string | null;
  }>(
    `SELECT c.id, p.x, p.y, c.kind, ${j.status} AS status, ${importance(at)} AS importance,
            ${WORK_SQL} AS work, p.layout_version AS version, ${j.layer} AS layer, ${j.below} AS below
       FROM graph_positions p
       JOIN claims c ON c.id = p.node_id
       ${j.joins}
      WHERE ${drawn("c", at)}${inLayer(at, "p.sensitivity_label")}
      ORDER BY ${importance(at)} DESC, c.id`,
    params
  );
  const countParams: unknown[] = [];
  const atCount = bindAt(r, countParams);
  const [count] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM claims c
      WHERE ${drawn("c", atCount)} AND NOT EXISTS (SELECT 1 FROM graph_positions p WHERE p.node_id = c.id${inLayer(atCount, "p.sensitivity_label")})`,
    countParams
  );
  // One node may hold a place at two layers only where two labels that do
  // not read each other placed it; the reader is given the first.
  const seen = new Set<string>();
  const nodes: GraphLayout["nodes"] = {
    id: [],
    x: [],
    y: [],
    kind: [],
    status: [],
    importance: [],
    work: [],
    ...(at ? { layer: [], below: [] } : {}),
  };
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
    if (at) {
      nodes.layer!.push(r.layer);
      nodes.below!.push(r.layer === "judged" ? r.below : null);
    }
    version = Math.max(version ?? 0, Number(r.version));
  }
  return { version, nodes, unplaced: count?.n ?? 0, at: at?.label ?? null, labels: await graphLabels() };
}

export interface GraphEdges {
  parent: string[];
  child: string[];
  relation: string[];
}

export async function graphEdges(atLabel?: string | null): Promise<GraphEdges> {
  const params: unknown[] = [];
  const at = bindAt(await reading(atLabel), params);
  const rows = await rawQuery<{ parent: string; child: string; relation: string }>(edgesSql(at), params);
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
  /** Read at a label: how many of the tag's nodes are the label's own. */
  own?: number;
}

export interface GraphTags {
  tags: GraphTagArea[];
  /** How many edges join two tags, for the heaviest pairs, each drawn as one line. */
  bundles: Array<{ a: string; b: string; edges: number }>;
}

/** The pairs of tags drawn as bundles: the heaviest this many. */
const BUNDLES = 400;

export async function graphTags(atLabel?: string | null): Promise<GraphTags> {
  const r = await reading(atLabel);
  const params: unknown[] = [];
  const at = bindAt(r, params);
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
    own: number;
  }>(
    `WITH members AS (${membersSql(at)}),
          edges AS (SELECT row_number() OVER () AS k, e.* FROM (${edgesSql(at)}) e),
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
            max(i.n) AS inside, max(o.n) AS touching,
            count(*) FILTER (WHERE ${at ? `c.sensitivity_label = ${at.p}` : "FALSE"})::int AS own
       FROM members m
       JOIN tags t ON t.slug = m.slug AND t.status = 'active'${oneTagForSlugSql("t")}${inLayer(at, "t.sensitivity_label")}
       JOIN claims c ON c.id = m.node_id
       LEFT JOIN LATERAL (SELECT gp.x, gp.y FROM graph_positions gp WHERE gp.node_id = m.node_id${inLayer(at, "gp.sensitivity_label")} LIMIT 1) p ON TRUE
       LEFT JOIN inside i ON i.slug = m.slug
       LEFT JOIN touching o ON o.slug = m.slug
      GROUP BY t.slug, t.name
      ORDER BY count(*) DESC, t.name`,
    params
  );
  const bundleParams: unknown[] = [BUNDLES];
  const atBundles = bindAt(r, bundleParams);
  const bundles = await rawQuery<{ a: string; b: string; edges: number }>(
    `WITH members AS (${membersSql(atBundles)}),
          edges AS (SELECT row_number() OVER () AS k, e.* FROM (${edgesSql(atBundles)}) e)
     SELECT LEAST(mp.slug, mc.slug) AS a, GREATEST(mp.slug, mc.slug) AS b, count(DISTINCT e.k)::int AS edges
       FROM edges e
       JOIN members mp ON mp.node_id = e.parent
       JOIN members mc ON mc.node_id = e.child
      WHERE mp.slug <> mc.slug
      GROUP BY 1, 2
      ORDER BY 3 DESC, 1, 2
      LIMIT $1`,
    bundleParams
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
        ...(at ? { own: t.own } : {}),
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
  /** Read at a label: as in the layout's `layer` and `below`. */
  layer?: "own" | "judged" | null;
  below?: string | null;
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
  /** The label read at, or null; and, read at one, how many of the tag's nodes are its own. */
  at: string | null;
  own?: number;
}

/** Outside nodes given with one tag. */
const OUTSIDE = 60;

/** One tag, its most important `limit` nodes laid out as pieces and nodes alone. Null where no such tag. */
export async function graphTag(slug: string, limit: number, atLabel?: string | null): Promise<GraphTagView | null> {
  const tag = await resolveTagBySlug(slug);
  if (!tag) return null;
  const r = await reading(atLabel);
  /** Parameters for one statement: those given, then the label read at. */
  const bound = (...given: unknown[]): [At | null, unknown[]] => {
    const params = [...given];
    return [bindAt(r, params), params];
  };
  const [atAll, allParams] = bound(tag.slug);
  const j = judgment(atAll);
  const all = await rawQuery<Omit<GraphTagNode, "edges_out">>(
    `WITH members AS (${membersSql(atAll)})
     SELECT c.id, c.text, c.kind, ${j.status} AS status, ${importance(atAll)} AS importance,
            ${WORK_SQL} AS work, ${j.layer} AS layer, ${j.below} AS below
       FROM members m
       JOIN claims c ON c.id = m.node_id
       ${j.joins}
      WHERE m.slug = $1
      ORDER BY ${importance(atAll)} DESC, c.id`,
    allParams
  );
  const seen = new Set<string>();
  const members = all.filter((n) => (seen.has(n.id) ? false : (seen.add(n.id), true)));
  const memberIds = new Set(members.map((n) => n.id));

  // Every edge touching the tag, once: the counts and the drawing come from it.
  const [atEdges, edgeParams] = bound([...memberIds]);
  const touching = await rawQuery<{ parent: string; child: string; relation: string }>(
    `SELECT * FROM (${edgesSql(atEdges)}) e WHERE e.parent = ANY ($1::uuid[]) OR e.child = ANY ($1::uuid[])`,
    edgeParams
  );
  const outwardAll = touching.filter((e) => !memberIds.has(e.parent) || !memberIds.has(e.child));
  const edgesOut = new Map<string, number>();
  for (const e of outwardAll) {
    const mine = memberIds.has(e.parent) ? e.parent : e.child;
    edgesOut.set(mine, (edgesOut.get(mine) ?? 0) + 1);
  }

  const shown: GraphTagNode[] = members.slice(0, limit).map(({ layer, below, ...n }) => ({
    ...n,
    importance: Number(n.importance),
    work: n.work === true,
    edges_out: edgesOut.get(n.id) ?? 0,
    ...(atAll ? { layer: layer ?? null, below: layer === "judged" ? (below ?? null) : null } : {}),
  }));
  const shownSet = new Set(shown.map((n) => n.id));
  const inside = touching.filter((e) => shownSet.has(e.parent) && shownSet.has(e.child));
  const outward = outwardAll.filter((e) => shownSet.has(e.parent) || shownSet.has(e.child));
  const outsideIds = [...new Set(outward.map((e) => (memberIds.has(e.parent) ? e.child : e.parent)))];

  const [atOut, outParams] = bound(outsideIds, OUTSIDE);
  const jo = judgment(atOut);
  const outside = outsideIds.length
    ? await rawQuery<{ id: string; text: string; kind: string; status: string | null; importance: number; tag_slug: string | null; tag_name: string | null }>(
        `WITH members AS (${membersSql(atOut)}),
              sizes AS (SELECT slug, count(*) AS n FROM members GROUP BY slug)
         SELECT c.id, c.text, c.kind, ${jo.status} AS status, ${importance(atOut)} AS importance,
                best.slug AS tag_slug, best.name AS tag_name
           FROM claims c
           ${jo.joins}
           LEFT JOIN LATERAL (
             SELECT m.slug, t.name FROM members m
               JOIN sizes s ON s.slug = m.slug
               JOIN tags t ON t.slug = m.slug AND t.status = 'active'${oneTagForSlugSql("t")}${inLayer(atOut, "t.sensitivity_label")}
              WHERE m.node_id = c.id
              ORDER BY s.n DESC, m.slug LIMIT 1) best ON TRUE
          WHERE c.id = ANY ($1::uuid[]) AND ${drawn("c", atOut)}
          ORDER BY ${importance(atOut)} DESC, c.id
          LIMIT $2`,
        outParams
      )
    : [];
  const outsideGiven = new Set(outside.map((o) => o.id));

  const insideAll = touching.length - outwardAll.length;
  const [atShares, shareParams] = bound(tag.slug);
  const shares = await rawQuery<{ slug: string; name: string; nodes: number }>(
    `WITH members AS (${membersSql(atShares)})
     SELECT o.slug, min(t.name) AS name, count(*)::int AS nodes
       FROM members m
       JOIN members o ON o.node_id = m.node_id AND o.slug <> m.slug
       JOIN tags t ON t.slug = o.slug AND t.status = 'active'${oneTagForSlugSql("t")}${inLayer(atShares, "t.sensitivity_label")}
      WHERE m.slug = $1
      GROUP BY o.slug ORDER BY 3 DESC, 1 LIMIT 8`,
    shareParams
  );
  const [atJoined, joinedParams] = bound(tag.slug);
  const joined = await rawQuery<{ slug: string; name: string; edges: number }>(
    `WITH members AS (${membersSql(atJoined)}),
          mine AS (SELECT node_id FROM members WHERE slug = $1),
          edges AS (SELECT row_number() OVER () AS k, e.* FROM (${edgesSql(atJoined)}) e),
          out_ends AS (
            SELECT e.k, CASE WHEN e.parent IN (SELECT node_id FROM mine) THEN e.child ELSE e.parent END AS other
              FROM edges e
             WHERE (e.parent IN (SELECT node_id FROM mine)) <> (e.child IN (SELECT node_id FROM mine)))
     SELECT m.slug, min(t.name) AS name, count(DISTINCT x.k)::int AS edges
       FROM out_ends x
       JOIN members m ON m.node_id = x.other AND m.slug <> $1
       JOIN tags t ON t.slug = m.slug AND t.status = 'active'${oneTagForSlugSql("t")}${inLayer(atJoined, "t.sensitivity_label")}
      GROUP BY m.slug ORDER BY 3 DESC, 1 LIMIT 8`,
    joinedParams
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
    at: atAll?.label ?? null,
    ...(atAll ? { own: members.filter((n) => n.layer === "own").length } : {}),
  };
}
