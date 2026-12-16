/**
 * What the graph holds from one document: the nodes it states, each with the
 * passages recorded from it, their stance, what the Steward found reading
 * each, and the node's judgment in force; and the nodes whose provenance map
 * the document is in without stating them (it is drawn on for them).
 *
 * One read for every reader: GET /sources/:source_id/nodes, the MCP tool made
 * from it, and the agents' get_source_nodes (graph-read-tools.ts). The source
 * page's figures about a document (source-context-service.ts) count these
 * nodes; this lists them.
 *
 * Rows are held to the reader's clearance by the database (db/clearance.ts).
 * The passages are what the agents recorded from the document, which reading
 * at its label covers (src/raw-sources.ts); no stored text of the document is
 * returned.
 */
import { loadConfig } from "../config.js";
import { rawQuery } from "../db/client.js";
import { getClaimCards } from "./claim-card-service.js";
import { oneReadingForInstanceSql, oneSourceForAddressSql } from "./layer-service.js";

export const DEFAULT_SOURCE_NODES_PAGE = 50;
export const MAX_SOURCE_NODES_PAGE = 200;

/** Passages listed under one node; the rest are counted. */
const PASSAGES_PER_NODE = 5;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SOURCE_NODES_DESCRIPTION =
  "What the graph holds from one document. `stated`: the nodes the document states, each with the passages " +
  "recorded from it (its words, and its stance toward the node: affirms, denies, mentions...), what the " +
  "Steward found reading each passage where one was read (`reading`: does the document support the node), " +
  "and the node's judgment in force (a claim's status, confidence and credence, a quantity's estimate, a " +
  "question's standing). `drawn_on`: nodes whose provenance map the document is in without stating them. " +
  "By source_id, or url for a document the graph may hold. Nodes are ordered by how many passages the " +
  `document has on each; ${DEFAULT_SOURCE_NODES_PAGE} a page by default, ${MAX_SOURCE_NODES_PAGE} at most, ` +
  "with limit and offset. What the graph recorded is not the whole document: get_source_document reads " +
  "its text.";

export interface SourceNodePassage {
  instance_id: string;
  passage: string;
  stance: string;
  /** What the Steward found reading this passage; null where it has not been read. */
  reading: { support: string; note: string | null } | null;
}

export interface SourceNodeJudgment {
  status: string | null;
  confidence: number | null;
  credence: number | null;
  estimate: Record<string, unknown> | null;
  unit: Record<string, unknown> | null;
  standing: string | null;
  contestation: number | null;
  assessed_at: string | null;
}

export interface SourceNode {
  id: string;
  kind: string;
  text: string;
  page_url: string;
  judgment: SourceNodeJudgment;
  passages: SourceNodePassage[];
  /** All the passages the document has on the node, where more than are listed. */
  passages_total?: number;
}

export interface SourceNodes {
  source: { id: string; title: string | null; url: string | null; source_type: string | null; published_date: string | null };
  stated: { total: number; offset: number; limit: number; nodes: SourceNode[] };
  drawn_on: { total: number; nodes: Array<Omit<SourceNode, "passages" | "passages_total">> };
}

function pageUrl(id: string): string {
  return `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/claims/${id}`;
}

/** The source the graph holds at a url, the nearest layer's where several are. */
export async function sourceIdForUrl(url: string): Promise<string | null> {
  const [row] = await rawQuery<{ id: string }>(
    `SELECT id FROM sources WHERE url = $1${oneSourceForAddressSql() || " ORDER BY retrieved_at LIMIT 1"}`,
    [url]
  );
  return row?.id ?? null;
}

async function credencesOf(ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const rows = await rawQuery<{ claim_id: string; claim_credence: number | null }>(
    `SELECT claim_id, claim_credence FROM assessments_in_force WHERE claim_id = ANY($1::uuid[])`,
    [ids]
  );
  return new Map(rows.filter((r) => r.claim_credence !== null).map((r) => [r.claim_id, Number(r.claim_credence)]));
}

async function judged(ids: string[]) {
  const [cards, credences] = await Promise.all([getClaimCards(ids), credencesOf(ids)]);
  return (id: string) => {
    const card = cards.get(id);
    if (!card) return null;
    return {
      id,
      kind: card.kind,
      text: card.text,
      page_url: pageUrl(id),
      judgment: {
        status: card.assessment_status,
        confidence: card.assessment_confidence,
        credence: credences.get(id) ?? null,
        estimate: card.estimate,
        unit: card.unit,
        standing: card.standing,
        contestation: card.contestation,
        assessed_at: card.assessed_at,
      },
    };
  };
}

/**
 * The nodes a document states and is drawn on for, or null where the graph
 * holds no such source for this reader.
 */
export async function getSourceNodes(
  sourceId: string,
  opts: { limit?: number; offset?: number } = {}
): Promise<SourceNodes | null> {
  if (!UUID_RE.test(sourceId)) return null;
  const [source] = await rawQuery<SourceNodes["source"]>(
    `SELECT id, title, url, source_type, published_date::text AS published_date FROM sources WHERE id = $1`,
    [sourceId]
  );
  if (!source) return null;
  const limit = Math.min(MAX_SOURCE_NODES_PAGE, Math.max(1, Math.floor(Number(opts.limit) || DEFAULT_SOURCE_NODES_PAGE)));
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));

  // The nodes stated, most-quoted first, a page of them.
  const statedRows = await rawQuery<{ claim_id: string; passages: string; total: string }>(
    `SELECT ci.claim_id, COUNT(*) AS passages, COUNT(*) OVER () AS total
       FROM claim_instances ci
       JOIN claims c ON c.id = ci.claim_id AND c.state = 'active'
      WHERE ci.source_id = $1 AND ci.detached_at IS NULL
      GROUP BY ci.claim_id
      ORDER BY COUNT(*) DESC, ci.claim_id
      LIMIT $2 OFFSET $3`,
    [sourceId, limit, offset]
  );
  const statedIds = statedRows.map((r) => r.claim_id);
  const statedTotal = statedRows[0] ? Number(statedRows[0].total) : await countStated(sourceId);

  // Their passages, with the Steward's reading of each.
  const passageRows = statedIds.length
    ? await rawQuery<{
        claim_id: string;
        instance_id: string;
        passage: string;
        stance: string;
        support: string | null;
        note: string | null;
      }>(
        `SELECT ci.claim_id, ci.id AS instance_id, ci.verbatim_text AS passage, ci.stance,
                r.support, r.note
           FROM claim_instances ci
           LEFT JOIN claim_instance_readings r ON r.instance_id = ci.id${oneReadingForInstanceSql("r")}
          WHERE ci.source_id = $1 AND ci.detached_at IS NULL AND ci.claim_id = ANY($2::uuid[])
          ORDER BY ci.claim_id, ci.created_at`,
        [sourceId, statedIds]
      )
    : [];

  // The nodes whose provenance map the document is in, not stated by it.
  const drawnRows = await rawQuery<{ claim_id: string }>(
    `SELECT DISTINCT ci.claim_id
       FROM claim_provenance_edges e
       JOIN claim_instances ci ON ci.id = e.from_instance_id AND ci.detached_at IS NULL
       JOIN claims c ON c.id = ci.claim_id AND c.state = 'active'
      WHERE e.to_source_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM claim_instances own
           WHERE own.source_id = $1 AND own.claim_id = ci.claim_id AND own.detached_at IS NULL)
      ORDER BY ci.claim_id
      LIMIT ${MAX_SOURCE_NODES_PAGE}`,
    [sourceId]
  );
  const drawnIds = drawnRows.map((r) => r.claim_id);

  const view = await judged([...statedIds, ...drawnIds]);
  const byNode = new Map<string, SourceNodePassage[]>();
  for (const p of passageRows) {
    const list = byNode.get(p.claim_id) ?? [];
    list.push({
      instance_id: p.instance_id,
      passage: p.passage,
      stance: p.stance,
      reading: p.support ? { support: p.support, note: p.note } : null,
    });
    byNode.set(p.claim_id, list);
  }

  const nodes: SourceNode[] = [];
  for (const id of statedIds) {
    const node = view(id);
    if (!node) continue;
    const passages = byNode.get(id) ?? [];
    nodes.push({
      ...node,
      passages: passages.slice(0, PASSAGES_PER_NODE),
      ...(passages.length > PASSAGES_PER_NODE ? { passages_total: passages.length } : {}),
    });
  }
  const drawn = drawnIds.map(view).filter((n): n is NonNullable<typeof n> => n !== null);

  return {
    source,
    stated: { total: statedTotal, offset, limit, nodes },
    drawn_on: { total: drawn.length, nodes: drawn },
  };
}

async function countStated(sourceId: string): Promise<number> {
  const [row] = await rawQuery<{ n: string }>(
    `SELECT COUNT(DISTINCT ci.claim_id) AS n
       FROM claim_instances ci JOIN claims c ON c.id = ci.claim_id AND c.state = 'active'
      WHERE ci.source_id = $1 AND ci.detached_at IS NULL`,
    [sourceId]
  );
  return Number(row?.n ?? 0);
}
