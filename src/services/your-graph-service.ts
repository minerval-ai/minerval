/**
 * "Your graph": what a signed-in person's home on the site is drawn from
 * (docs/private-graphs.md, "Your graph").
 *
 * One read gathers what the person has added (the nodes they proposed, the
 * sources they filed, their other contributions), the private graphs they
 * belong to with what each label holds, what the graph has since concluded
 * about the nodes their additions touch, and the keys and connections their
 * own agents work through. It asks for no private material: a person who
 * has only ever used the public graph gets the same read, with no graphs
 * in it.
 *
 * Every query here runs as the request does, so a row at a label is counted
 * or returned only where the caller reads that label.
 */
import { rawQuery } from "../db/client.js";
import { NODE_PROPOSAL_TYPES } from "./contribution-service.js";
import { listGraphChanges, type GraphChange } from "./graph-change-service.js";
import { graphsMayBeMade, listGraphs, type GraphView } from "./private-graph-service.js";

/** How many recent rows each list of the home carries. */
const RECENT = 8;
/** How many changes the home carries, newest first. */
const CHANGES = 30;
/**
 * How many of the person's most recently touched nodes the change stream is
 * asked about: the stream's own cap on `under` (graph-change-service.ts).
 */
const FOLLOWED_NODES = 100;

export interface YourGraphLabel {
  name: string;
  local_name: string;
  description: string;
  is_base: boolean;
  /** Active nodes filed at the label. */
  nodes: number;
  /** Sources filed at the label. */
  sources: number;
}

export interface YourGraphGraph {
  id: string;
  owner: GraphView["owner"];
  you_administer: boolean;
  /**
   * Whether the graph's own mandate is keeping it assessed (graph-upkeep-service.ts): `not_started` until its owner
   * first funds it, `out_of_money` where it has run out, and null for a graph that has no such mandate here.
   */
  kept: "running" | "out_of_money" | "not_started" | null;
  labels: YourGraphLabel[];
}

export interface YourGraphAddition {
  contribution_id: string;
  kind: string;
  /** The node it is on, or the node it became; null while a proposal is pending. */
  claim_id: string | null;
  claim_text: string | null;
  source_id: string | null;
  source_title: string | null;
  source_url: string | null;
  review_status: string;
  label: string;
  submitted_at: string;
}

export interface YourGraph {
  graphs: YourGraphGraph[];
  /** Whether the account may make a private graph of its own now: graphs are made here, and it has none. */
  may_make_graph: boolean;
  added: {
    /** Nodes proposed (claims, questions, quantities, artifacts). */
    nodes: number;
    sources: number;
    /** Everything else put on a node: evidence, arguments, corrections. */
    contributions: number;
    /** Of all of the above, how many await review. */
    pending: number;
  };
  /** The most recent nodes proposed and contributions made, newest first. */
  recent: YourGraphAddition[];
  /** The most recent sources filed, newest first. */
  material: YourGraphAddition[];
  changes: {
    /** Changes are those after this time. */
    since: string;
    /** How many of the person's nodes the stream was asked about. */
    following: number;
    /** Newest first. */
    changes: Array<Omit<GraphChange, "cursor">>;
    has_more: boolean;
  };
  connections: {
    api_keys: Array<{ label: string; keys: number }>;
    apps: Array<{ label: string; apps: number }>;
  };
}

interface AdditionRow {
  id: string;
  contribution_type: string;
  claim_id: string | null;
  claim_text: string | null;
  source_id: string | null;
  source_title: string | null;
  source_url: string | null;
  review_status: string;
  sensitivity_label: string;
  submitted_at: Date;
}

const ADDITION_SQL = `
  SELECT c.id, c.contribution_type, c.claim_id, cl.text AS claim_text,
         c.source_id, s.title AS source_title, s.url AS source_url,
         c.review_status, c.sensitivity_label, c.submitted_at
    FROM contributions c
    LEFT JOIN claims cl ON cl.id = c.claim_id
    LEFT JOIN sources s ON s.id = c.source_id
   WHERE c.contributor_id = $1`;

function addition(r: AdditionRow): YourGraphAddition {
  return {
    contribution_id: r.id,
    kind: r.contribution_type,
    claim_id: r.claim_id,
    claim_text: r.claim_text,
    source_id: r.source_id,
    source_title: r.source_title,
    source_url: r.source_url,
    review_status: r.review_status,
    label: r.sensitivity_label,
    submitted_at: r.submitted_at.toISOString(),
  };
}

export async function yourGraph(input: {
  accountId: string;
  /** Whose belonging the graphs are listed by, where the account is an organization a member acts as (graphReaderOf). */
  graphsReadAs?: { accountId: string; ownedBy?: string };
  clearance: readonly string[];
  /** Changes after this time; thirty days back when absent. */
  since?: Date;
}): Promise<YourGraph> {
  const { accountId } = input;
  const reader = input.graphsReadAs ?? { accountId };
  const since = input.since ?? new Date(Date.now() - 30 * 86_400_000);

  const [views, counts, recent, material, followed, keys, apps] = await Promise.all([
    listGraphs(reader.accountId, input.clearance, reader.ownedBy),
    rawQuery<{ contribution_type: string; pending: boolean; n: number }>(
      `SELECT contribution_type, (review_status = 'pending') AS pending, count(*)::int AS n
         FROM contributions WHERE contributor_id = $1 GROUP BY 1, 2`,
      [accountId]
    ),
    rawQuery<AdditionRow>(
      `${ADDITION_SQL} AND c.contribution_type <> 'propose_source' ORDER BY c.submitted_at DESC LIMIT ${RECENT}`,
      [accountId]
    ),
    rawQuery<AdditionRow>(
      `${ADDITION_SQL} AND c.contribution_type = 'propose_source' ORDER BY c.submitted_at DESC LIMIT ${RECENT}`,
      [accountId]
    ),
    // The nodes the person's additions touch: the node a contribution is on
    // or became, and the nodes read out of a source they filed.
    rawQuery<{ claim_id: string }>(
      `SELECT claim_id FROM (
         SELECT c.claim_id, c.submitted_at AS at
           FROM contributions c
          WHERE c.contributor_id = $1 AND c.claim_id IS NOT NULL
         UNION ALL
         SELECT ci.claim_id, c.submitted_at AS at
           FROM contributions c
           JOIN claim_instances ci ON ci.source_id = c.source_id AND ci.detached_at IS NULL
          WHERE c.contributor_id = $1 AND c.contribution_type = 'propose_source'
       ) t
       GROUP BY claim_id ORDER BY max(at) DESC LIMIT ${FOLLOWED_NODES}`,
      [accountId]
    ),
    rawQuery<{ label: string; n: number }>(
      `SELECT work_label AS label, count(*)::int AS n FROM api_keys
        WHERE user_id = $1 AND revoked_at IS NULL GROUP BY 1 ORDER BY 1`,
      [accountId]
    ),
    rawQuery<{ label: string; n: number }>(
      `SELECT work_label AS label, count(DISTINCT client_id)::int AS n FROM oauth_tokens
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() GROUP BY 1 ORDER BY 1`,
      [accountId]
    ),
  ]);

  const labelNames = views.flatMap((g) => g.labels.map((l) => l.name));
  const held =
    labelNames.length === 0
      ? []
      : await rawQuery<{ label: string; nodes: number; sources: number }>(
          `SELECT l AS label,
                  (SELECT count(*)::int FROM claims c WHERE c.sensitivity_label = l AND c.state = 'active') AS nodes,
                  (SELECT count(*)::int FROM sources s WHERE s.sensitivity_label = l) AS sources
             FROM unnest($1::text[]) AS l`,
          [labelNames]
        );
  const heldAt = new Map(held.map((h) => [h.label, h]));

  const nodeTypes = new Set<string>(NODE_PROPOSAL_TYPES);
  const added = { nodes: 0, sources: 0, contributions: 0, pending: 0 };
  for (const c of counts) {
    if (nodeTypes.has(c.contribution_type)) added.nodes += c.n;
    else if (c.contribution_type === "propose_source") added.sources += c.n;
    else added.contributions += c.n;
    if (c.pending) added.pending += c.n;
  }

  const under = followed.map((f) => f.claim_id);
  const page =
    under.length === 0
      ? { changes: [] as GraphChange[], has_more: false }
      : await newestChanges(under, since);

  const { graphUpkeep } = await import("./graph-upkeep-service.js");
  const kept = new Map<string, YourGraphGraph["kept"]>();
  for (const g of views) {
    const u = await graphUpkeep(g.id, reader.accountId).catch(() => null);
    kept.set(g.id, !u || u.not_offered ? null : !u.mandate ? "not_started" : u.mandate.state === "running" && u.mandate.left_owls > 0 ? "running" : "out_of_money");
  }

  return {
    may_make_graph: graphsMayBeMade() && !reader.ownedBy && !views.some((g) => g.owner.id === accountId),
    graphs: views.map((g) => ({
      id: g.id,
      owner: g.owner,
      you_administer: g.you_administer,
      kept: kept.get(g.id) ?? null,
      labels: g.labels.map((l) => ({
        name: l.name,
        local_name: l.local_name,
        description: l.description,
        is_base: l.is_base,
        nodes: heldAt.get(l.name)?.nodes ?? 0,
        sources: heldAt.get(l.name)?.sources ?? 0,
      })),
    })),
    added,
    recent: recent.map(addition),
    material: material.map(addition),
    changes: {
      since: since.toISOString(),
      following: under.length,
      changes: page.changes.map(({ cursor: _cursor, ...c }) => c),
      has_more: page.has_more,
    },
    connections: {
      api_keys: keys.map((k) => ({ label: k.label, keys: k.n })),
      apps: apps.map((a) => ({ label: a.label, apps: a.n })),
    },
  };
}

/**
 * The newest changes under the nodes since a time. The stream reads oldest
 * first, so this walks it to its end and keeps the tail; `has_more` says
 * older changes since that time were left out.
 */
async function newestChanges(under: string[], since: Date): Promise<{ changes: GraphChange[]; has_more: boolean }> {
  let after: string | null = null;
  let kept: GraphChange[] = [];
  let dropped = false;
  // The stream pages by at most 200; ten pages is two thousand changes to a
  // hundred nodes in the window, past which the home shows the newest it
  // reached and says there are more.
  for (let i = 0; i < 10; i++) {
    const page = await listGraphChanges({ after, since: after ? null : since, scope: { under }, limit: 200 });
    kept = [...kept, ...page.changes];
    if (kept.length > CHANGES) {
      kept = kept.slice(-CHANGES);
      dropped = true;
    }
    if (!page.has_more || !page.next_cursor) break;
    after = page.next_cursor;
  }
  return { changes: kept.reverse(), has_more: dropped };
}
