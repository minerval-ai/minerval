/**
 * A source followed from its submission to the assessment of what it brings
 * in (docs/accounts.md, "Reading a source and assessing its claims").
 *
 * Reading a source and assessing the nodes it states are separate work at
 * separate prices: an ingest runs the Extractor and the Matcher and judges
 * nothing. A submission can ask for both (`assess_claims`, the most nodes
 * to assess): when the reading finishes, an assessment order is placed in
 * the submitter's name on each node the document states that has no
 * judgment, the most important first, up to that many. Each is an ordinary
 * order (order-service.ts): charged as its pass starts, at most the
 * assessment cap, cancellable free while pending.
 *
 * getSourceProgress is the one read of where all this stands, for the
 * source page, GET /sources/:source_id/progress and the MCP tool made from
 * it: where the reading is, and each stated node as assessed, being
 * assessed, queued or unassessed.
 */
import { loadConfig } from "../config.js";
import { rawQuery } from "../db/client.js";
import { getClaimCards } from "./claim-card-service.js";
import { createOrder } from "./order-service.js";
import { statusOf, type SourceListStatus } from "./source-list-service.js";

/**
 * The most nodes one submission can ask to have assessed. An order is a
 * charge against the submitter's balance as its pass starts, so the count
 * asked for is the bound on what a submission can come to cost, and it is
 * shown as a price before the submission is made; a document that states
 * more is followed up node by node, or by a mandate.
 */
export const MAX_ASSESS_CLAIMS = 25;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The nodes listed in one progress read; the rest are counted. */
const PROGRESS_NODES = 100;

export const SOURCE_PROGRESS_DESCRIPTION =
  "Where a source stands, from submission to the assessment of what it brought in. `reading`: " +
  "pending_review (waiting for the Contribution Reviewer), not_admitted, queued, reading, extracted (read), " +
  "failed, or recorded (held without a reading of its own). `assess_claims`: where the submission asked for the " +
  "nodes it brings in to be assessed, how many it asked for and how many orders have been placed; null where it " +
  "asked for a reading only. `nodes`: each node the document states, with its page_url, its judgment's status " +
  "and its `state`: assessed, running (a pass is under way), queued (an order is waiting to start) or " +
  "unassessed (nothing is placed on it; order_assessment places an order). `counts` totals the four. " +
  "A reading assesses nothing by itself: the nodes it brings in stay unassessed until a pass is ordered or a " +
  "mandate funds one. Read it again for each update.";

export type SourceNodeState = "assessed" | "running" | "queued" | "unassessed";

export interface SourceProgress {
  source_id: string;
  page_url: string;
  reading: SourceListStatus;
  /** When the reading finished, where it has. */
  read_at: string | null;
  assess_claims: { asked: number; ordered: number } | null;
  counts: { stated: number; assessed: number; running: number; queued: number; unassessed: number };
  nodes: Array<{
    id: string;
    kind: string;
    text: string;
    page_url: string;
    status: string | null;
    state: SourceNodeState;
  }>;
}

function webBase(): string {
  return loadConfig().publicWebBaseUrl.replace(/\/$/, "");
}

/** The latest submission of the source, and its latest reading. */
async function submissionOf(sourceId: string) {
  const [contribution] = await rawQuery<{
    id: string;
    contributor_id: string;
    review_status: string;
    assess_claims_max: number | null;
    grant_id: string | null;
  }>(
    `SELECT id, contributor_id, review_status, assess_claims_max, grant_id
       FROM contributions
      WHERE source_id = $1 AND contribution_type = 'propose_source'
      ORDER BY submitted_at DESC LIMIT 1`,
    [sourceId]
  );
  const [job] = await rawQuery<{ status: string; completed_at: Date | null }>(
    `SELECT status, completed_at FROM jobs
      WHERE type = 'url_extraction' AND input->>'sourceId' = $1
      ORDER BY created_at DESC LIMIT 1`,
    [sourceId]
  );
  return { contribution: contribution ?? null, job: job ?? null };
}

/** The active nodes a document states, with where each one's assessment stands. */
async function statedNodes(sourceId: string): Promise<SourceProgress["nodes"]> {
  const rows = await rawQuery<{ id: string; running: boolean; queued: boolean }>(
    `SELECT c.id,
            ((c.steward_state = 'running' AND c.stewarded_at > now() - interval '15 minutes')
              OR EXISTS (SELECT 1 FROM assessment_orders o WHERE o.claim_id = c.id AND o.status = 'running')) AS running,
            EXISTS (SELECT 1 FROM assessment_orders o WHERE o.claim_id = c.id AND o.status = 'pending') AS queued
       FROM claims c
      WHERE c.state = 'active'
        AND EXISTS (SELECT 1 FROM claim_instances ci
                     WHERE ci.claim_id = c.id AND ci.source_id = $1 AND ci.detached_at IS NULL)
      ORDER BY c.importance DESC, c.id`,
    [sourceId]
  );
  const cards = await getClaimCards(rows.map((r) => r.id));
  const nodes: SourceProgress["nodes"] = [];
  for (const r of rows) {
    const card = cards.get(r.id);
    if (!card) continue;
    const state: SourceNodeState = r.running ? "running" : r.queued ? "queued" : card.assessed_at ? "assessed" : "unassessed";
    nodes.push({
      id: r.id,
      kind: card.kind,
      text: card.text,
      page_url: `${webBase()}/claims/${r.id}`,
      status: card.assessment_status,
      state,
    });
  }
  return nodes;
}

/** Where a source stands, or null where the graph holds no such source for this reader. */
export async function getSourceProgress(sourceId: string): Promise<SourceProgress | null> {
  if (!UUID_RE.test(sourceId)) return null;
  const [source] = await rawQuery<{ id: string }>(`SELECT id FROM sources WHERE id = $1`, [sourceId]);
  if (!source) return null;
  const [{ contribution, job }, nodes] = await Promise.all([submissionOf(sourceId), statedNodes(sourceId)]);
  const asked = contribution?.assess_claims_max ?? 0;
  let ordered = 0;
  if (contribution && asked > 0) {
    const [row] = await rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM assessment_orders WHERE contribution_id = $1`,
      [contribution.id]
    );
    ordered = row?.n ?? 0;
  }
  const count = (s: SourceNodeState) => nodes.filter((n) => n.state === s).length;
  return {
    source_id: sourceId,
    page_url: `${webBase()}/sources/${sourceId}`,
    reading: statusOf(contribution?.review_status ?? null, job?.status ?? null),
    read_at: job?.status === "completed" && job.completed_at ? new Date(job.completed_at).toISOString() : null,
    assess_claims: asked > 0 ? { asked, ordered } : null,
    counts: {
      stated: nodes.length,
      assessed: count("assessed"),
      running: count("running"),
      queued: count("queued"),
      unassessed: count("unassessed"),
    },
    nodes: nodes.slice(0, PROGRESS_NODES),
  };
}

/**
 * Place the assessment orders a source's submission asked for, once its
 * reading has finished. Idempotent: orders already placed for the
 * submission count against what it asked for, and a node with an open
 * order of the submitter's is left as it is. Returns how many were placed.
 */
export async function orderAssessmentsForSource(sourceId: string): Promise<number> {
  const { contribution } = await submissionOf(sourceId);
  const asked = contribution?.assess_claims_max ?? 0;
  if (!contribution || asked <= 0 || contribution.grant_id || contribution.review_status !== "accepted") return 0;
  const [already] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM assessment_orders WHERE contribution_id = $1`,
    [contribution.id]
  );
  let left = asked - (already?.n ?? 0);
  let placed = 0;
  for (const node of await statedNodes(sourceId)) {
    if (left <= 0) break;
    if (node.state !== "unassessed") continue;
    const made = await createOrder({
      userId: contribution.contributor_id,
      claimId: node.id,
      contributionId: contribution.id,
    });
    if (made.ok) {
      placed++;
      left--;
    }
  }
  return placed;
}
