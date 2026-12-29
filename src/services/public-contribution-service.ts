/**
 * What an agent of a private graph contributes to the graph its host serves
 * (constitution §VIII.6; docs/private-graphs.md, "Acting on the public
 * graph"): evidence, an argument, a challenge, a request, a better wording,
 * a node, or one of this graph's own nodes offered as a node there.
 *
 * The agent uses submit_contribution, file_request or the tool that makes a
 * node, with `public` set (llm/public-acts.ts). A contribution is kept at
 * the graph's label (graph_contributions), its words go through the graph's
 * gate as an item of the kind `proposal`, and once they are through as
 * written it is filed there by the contributor made for the graph, to be
 * reviewed like anyone's. The mandate behind the run pays for the review, as
 * it would for one of its own (contribution-service.ts, reserveReview).
 * Where no mandate can, it is a free contribution, held to the count free
 * contributions are held to: one the count keeps back is filed on a later
 * look.
 *
 * Whoever made it is told what became of it, and which node a proposed node
 * became, so that a page here can link it.
 */
import { rawQuery, withTransaction } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { baseLabel } from "../labels.js";
import { currentLabel, runAtLabel } from "../llm/usage-context.js";
import {
  insertPreparedContribution,
  NODE_PROPOSAL_TYPES,
  prepareContribution,
  reserveReview,
  reviewCostEstimateMicroUsd,
  type PreparedContribution,
} from "./contribution-service.js";
import { askerHere, graphContributor, graphOfLabel, itemOutcome, NOT_ALLOWED, onTheOtherSide, tellTheAsker } from "./graph-acts.js";

const REASON =
  "A private graph's contribution to the graph its host serves is kept at its own label and filed at the other, and no label writes both. The graph's owner has allowed its agents to act there.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

export type PublicActResult = { ok: true; id: string; message: string } | { ok: false; message: string };

interface Row {
  id: string;
  graph_id: string;
  contribution_type: string;
  node_id: string | null;
  input: Record<string, unknown>;
  grant_id: string | null;
  from_node_id: string | null;
  item_id: string | null;
  state: "offered" | "filed" | "accepted" | "rejected" | "not_filed";
  contribution_id: string | null;
  public_node_id: string | null;
  note: string | null;
  label: string;
}
const COLUMNS = `id, graph_id, contribution_type, node_id, input, grant_id, from_node_id, item_id, state, contribution_id, public_node_id, note, sensitivity_label AS label`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Check it against what public readers read, which is what its reviewer and its Steward will read. */
const prepareThere = (input: Record<string, unknown>) => runAtLabel(baseLabel(), "checking a contribution to the public graph", () => prepareContribution(input));

/** Contribute to the graph everyone reads, from the run in progress at a private graph's label. */
export async function contributeInPublic(input: Record<string, unknown>): Promise<PublicActResult> {
  const here = currentLabel();
  const graph = await graphOfLabel(here);
  if (!graph) return { ok: false, message: "This label is not a private graph's." };
  if (!graph.acts_in_public) return { ok: false, message: NOT_ALLOWED };

  // One of this graph's own nodes, named: the node itself is what is proposed.
  const type = typeof input.contribution_type === "string" ? input.contribution_type : "";
  const nodeId = typeof input.claim_id === "string" ? input.claim_id.trim() : "";
  if ((NODE_PROPOSAL_TYPES as readonly string[]).includes(type) && nodeId) return offerOwnNodes([nodeId]);

  const checked = await prepareThere(input);
  if (!checked.ok) return { ok: false, message: checked.message };
  const asker = await askerHere();
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO graph_contributions (graph_id, contribution_type, node_id, input, grant_id, from_node_id, agent, sensitivity_label)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8) RETURNING id`,
    [graph.id, checked.prepared.type, checked.prepared.claimId, JSON.stringify(input), asker.grantId, asker.nodeId, asker.agent, here]
  );
  const id = row!.id;
  const { offerToGate } = await import("./gate-service.js");
  const item = await offerToGate({
    kind: "proposal",
    fromLabel: here,
    toLabel: baseLabel(),
    subject: { graphContributionId: id },
    ...(asker.grantId ? { payer: { grantId: asker.grantId } } : {}),
  }).catch((err: unknown) => {
    console.error(`[public-contribution] contribution ${id} was not offered: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (!item) {
    await settle(id, "not_filed", { note: "Its words could not be offered at the gate." });
    return { ok: false, message: "Its words could not be offered at this graph's gate, so it was not submitted." };
  }
  await rawQuery(`UPDATE graph_contributions SET item_id = $2 WHERE id = $1`, [id, item.item_id]);
  return {
    ok: true,
    id,
    message:
      "Its words are at this graph's gate. Through as written, it is filed on the public graph and reviewed there like anyone's; with a " +
      `passage removed it is not filed. ${toldLater(asker)}`,
  };
}

const toldLater = (asker: { grantId: string | null; nodeId: string | null }) =>
  asker.nodeId || asker.grantId ? `${asker.nodeId ? "This node's inbox" : "The mandate's inbox"} is told what became of it.` : "What becomes of it is on the graph's gate.";

/**
 * Offer nodes of this graph to the public graph, by their wording alone.
 * Those offered at one label for one payer before the scheduler's next look
 * are one item at the gate (graph-gate-service.ts, putProposalsToTheGate).
 */
export async function offerOwnNodes(nodeIds: readonly string[]): Promise<PublicActResult> {
  const here = currentLabel();
  const graph = await graphOfLabel(here);
  if (!graph) return { ok: false, message: "This label is not a private graph's." };
  if (!graph.acts_in_public) return { ok: false, message: NOT_ALLOWED };
  const asker = await askerHere();
  const offered: string[] = [];
  const problems: string[] = [];
  for (const nodeId of new Set(nodeIds)) {
    const [node] = UUID.test(nodeId)
      ? await rawQuery<{ id: string; text: string; kind: string; state: string; merged_into: string | null; label: string }>(
          `SELECT id, text, kind, state, merged_into, sensitivity_label AS label FROM claims WHERE id = $1`,
          [nodeId]
        )
      : [];
    if (!node) problems.push(`No node ${nodeId}.`);
    else if (node.label === baseLabel()) problems.push(`Node ${nodeId} is on the public graph already.`);
    else if (node.label !== here) problems.push(`Node ${nodeId} is at another label of this graph. It is proposed by a run at that label.`);
    else if (node.state !== "active" || node.merged_into) problems.push(`Node ${nodeId} is not an active node.`);
    else if (!["claim", "quantity", "question"].includes(node.kind)) problems.push(`Node ${nodeId} is an artifact, which its wording alone does not propose. Propose it with propose_artifact, its specification in proposed_text and no claim_id.`);
    else {
      const [mine] = await rawQuery<{ id: string }>(
        `INSERT INTO graph_proposals (graph_id, node_id, node_kind, text, batch_id, grant_id, from_node_id, sensitivity_label)
         SELECT $1, $2, $3, $4, gen_random_uuid(), $5, $6, $7
          WHERE NOT EXISTS (SELECT 1 FROM graph_proposals WHERE node_id = $2 AND state IN ('offered', 'proposed', 'admitted'))
         ON CONFLICT DO NOTHING RETURNING id`,
        [graph.id, node.id, node.kind, node.text.trim(), asker.grantId, asker.nodeId, here]
      );
      if (mine) offered.push(node.id);
      else problems.push(`Node ${nodeId} is offered there already.`);
    }
  }
  if (offered.length === 0) return { ok: false, message: problems.join(" ") || "No node was named." };
  return {
    ok: true,
    id: offered[0]!,
    message:
      `${offered.length === 1 ? "The node's wording, and nothing else of it, goes" : `The wordings of ${offered.length} nodes, and nothing else of them, go`} through this graph's gate, then ` +
      "to review on the public graph like anyone's proposal. Admitted, the node here is that public node from then on, and a link to it is a link to the public page. " +
      `${toldLater(asker)}${problems.length ? ` ${problems.join(" ")}` : ""}`,
  };
}

// ---- through the gate -----------------------------------------------------------

/** What becomes of a contribution once it is through, in the item's header where the Redactor and both sides read it. */
export const CONTRIBUTION_ARRIVES =
  "This is a contribution an agent of a private graph makes on the public graph. Every part is public once it is through: its reviewer, " +
  "the node's Steward and anyone who opens the contribution read it, under a name that says only that a private graph made it. With a " +
  "passage removed it is not filed.";

/** The parts of a contribution, for the gate: each text that would be filed. Run at the graph's label. */
export async function composeContribution(id: string): Promise<{ at: Date; header: Record<string, unknown>; parts: Array<{ kind: string; text: string }> } | null> {
  const [row] = await rawQuery<Row & { made_at: Date }>(`SELECT ${COLUMNS}, made_at FROM graph_contributions WHERE id = $1`, [id]);
  if (!row) return null;
  const checked = await prepareThere(row.input);
  if (!checked.ok) return null;
  const c = checked.prepared;
  const [node] = c.claimId ? await rawQuery<{ text: string }>(`SELECT text FROM claims WHERE id = $1`, [c.claimId]) : [];
  return {
    at: row.made_at,
    header: {
      arrives: CONTRIBUTION_ARRIVES,
      contribution_type: c.type,
      ...(c.claimId ? { on_public_node: { id: c.claimId, text: node?.text ?? "" } } : {}),
    },
    parts: [
      ...(c.proposedText ? [{ kind: "proposed", text: c.proposedText }] : []),
      ...(c.proposedArtifact?.parts ? [{ kind: "contribution", text: JSON.stringify(c.proposedArtifact.parts, null, 2) }] : []),
      { kind: "contribution", text: c.content },
      ...c.urls.map((text) => ({ kind: "evidence_address", text })),
    ],
  };
}

async function settle(id: string, state: Row["state"], more: { note?: string | null; contributionId?: string; publicNodeId?: string | null } = {}): Promise<void> {
  await asOwner(() =>
    rawQuery(
      `UPDATE graph_contributions SET state = $2, note = $3, contribution_id = COALESCE($4, contribution_id), public_node_id = COALESCE($5, public_node_id),
              settled_at = CASE WHEN $2 IN ('accepted', 'rejected', 'not_filed') THEN now() END WHERE id = $1`,
      [id, state, more.note ?? null, more.contributionId ?? null, more.publicNodeId ?? null]
    )
  );
}

const IN_WORDS: Record<string, string> = { propose_request: "request", propose_claim: "proposed claim", propose_question: "proposed question", propose_quantity: "proposed quantity", propose_artifact: "proposed artifact" };

async function tell(id: string, what: string): Promise<void> {
  const [row] = await asOwner(() => rawQuery<Row>(`SELECT ${COLUMNS} FROM graph_contributions WHERE id = $1`, [id]));
  if (!row) return;
  const named = typeof row.input.proposed_text === "string" && row.input.proposed_text ? ` "${row.input.proposed_text}"` : "";
  const kind = IN_WORDS[row.contribution_type] ?? `contribution (${row.contribution_type})`;
  await tellTheAsker({
    label: row.label,
    grantId: row.grant_id,
    nodeId: row.from_node_id,
    targetNodeId: row.public_node_id ?? row.node_id,
    summary: `Your ${kind}${named}${row.node_id ? ` on public node ${row.node_id}` : ""}, sent to the public graph, ${what}`,
  });
}

/**
 * File something the gate let through at the public graph, as the graph's
 * contributor. `paid` where its mandate's escrow covers the review; free,
 * and under the count on free contributions, where none does. Null where
 * that count keeps it back for now. Called as the owner.
 */
export async function fileThere(graphId: string, grantId: string | null, prepared: PreparedContribution): Promise<string | null> {
  const estimate = await reviewCostEstimateMicroUsd();
  const [graph] = await rawQuery<{ id: string; contributor_id: string | null }>(`SELECT id, contributor_id FROM private_graphs WHERE id = $1`, [graphId]);
  const contributorId = await graphContributor(graph!);
  const [contributor] = await rawQuery<{ id: string; reputationScore: number; createdAt: Date; is_suspended: boolean; standing: string }>(
    `SELECT id, reputation_score AS "reputationScore", created_at AS "createdAt", is_suspended, contribution_standing AS standing FROM contributors WHERE id = $1`,
    [contributorId]
  );
  if (contributor!.is_suspended) return null;
  const { checkContributionRateLimit } = await import("./reputation-service.js");
  const id = await onTheOtherSide("filing a private graph's contribution", () =>
    withTransaction(async (tx) => {
      const paid = grantId ? await reserveReview(tx, grantId, estimate) : null;
      // Unpaid it is a free contribution, as at any door (contributor-gate.ts).
      if (!paid?.ok && (contributor!.standing === "must_pay" || checkContributionRateLimit(contributor!).limited)) return null;
      return insertPreparedContribution(tx, prepared, { contributorId, fundedByJobId: paid?.ok ? paid.jobId : null, assessOnAccept: false });
    })
  );
  if (!id) return null;
  const { enqueueContribution } = await import("./queue-service.js");
  await onTheOtherSide("sending a private graph's contribution to review", () => enqueueContribution({ contributionId: id }));
  return id;
}

/** An item at the gate has something new released: where it is a contribution and all of it is through as written, file it. */
export async function contributionCameThrough(itemId: string): Promise<boolean> {
  const [row] = await asOwner(() => rawQuery<Row>(`SELECT ${COLUMNS} FROM graph_contributions WHERE item_id = $1 AND state = 'offered'`, [itemId]));
  if (!row) return false;
  const outcome = await asOwner(() => itemOutcome(itemId));
  if (outcome === "held" && !row.note) {
    // Said once: the note is what says that it was.
    await asOwner(() => rawQuery(`UPDATE graph_contributions SET note = 'Held at the gate.' WHERE id = $1`, [row.id]));
    await tell(row.id, "is held at this graph's gate. It is filed if the hold is lifted.");
  }
  if (outcome === "held" || outcome === "waiting") return false;
  // Two looks at once file it once: the row is taken before anything is filed, and given back where nothing was.
  const [mine] = await asOwner(() => rawQuery<{ id: string }>(`UPDATE graph_contributions SET state = 'filed' WHERE id = $1 AND state = 'offered' RETURNING id`, [row.id]));
  if (!mine) return false;
  if (outcome === "cut") {
    await settle(row.id, "not_filed", { note: "A passage was removed at the gate." });
    await tell(row.id, "was not filed: a passage was removed from it at this graph's gate.");
    return true;
  }
  try {
    const checked = await prepareThere(row.input);
    if (!checked.ok) {
      await settle(row.id, "not_filed", { note: checked.message });
      await tell(row.id, `was not filed: ${checked.message}`);
      return true;
    }
    const id = await asOwner(() => fileThere(row.graph_id, row.grant_id, checked.prepared));
    await settle(row.id, id ? "filed" : "offered", { contributionId: id ?? undefined, note: row.note });
    return id !== null;
  } catch (err) {
    await settle(row.id, "offered", { note: row.note });
    throw err;
  }
}

/** The scheduler's look: file what came through, and take in what review made of what was filed. */
export async function followPublicContributions(): Promise<number> {
  let done = 0;
  const waiting = await asOwner(() => rawQuery<{ item_id: string }>(`SELECT item_id FROM graph_contributions WHERE state = 'offered' AND item_id IS NOT NULL`));
  for (const w of waiting) {
    const filed = await contributionCameThrough(w.item_id).catch((err: unknown) => {
      console.error(`[public-contribution] item ${w.item_id} was not filed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    if (filed) done++;
  }
  const reviewed = await asOwner(() =>
    rawQuery<{ id: string; type: string; review_status: string; claim_id: string | null; reasoning: string | null }>(
      `SELECT g.id, g.contribution_type AS type, c.review_status, c.claim_id,
              (SELECT r.reasoning FROM contribution_reviews r WHERE r.contribution_id = c.id ORDER BY r.reviewed_at DESC LIMIT 1) AS reasoning
         FROM graph_contributions g JOIN contributions c ON c.id = g.contribution_id
        WHERE g.state = 'filed' AND c.review_status IN ('accepted', 'rejected')`
    )
  );
  for (const r of reviewed) {
    const node = (NODE_PROPOSAL_TYPES as readonly string[]).includes(r.type) ? r.claim_id : null;
    await settle(r.id, r.review_status as "accepted" | "rejected", { publicNodeId: node });
    await tell(
      r.id,
      r.review_status === "accepted" ? `was accepted there.${node ? ` It is public node ${node}.` : ""}` : `was not accepted there.${r.reasoning ? ` The review: ${r.reasoning}` : ""}`
    );
    done++;
  }
  return done;
}

// ---- what the graph's people are shown ----------------------------------------------

export interface PublicContributionView {
  id: string;
  contribution_type: string;
  node_id: string | null;
  text: string;
  state: Row["state"];
  note: string | null;
  contribution_id: string | null;
  became_node_id: string | null;
  made_at: string;
}

/** The newest contributions made at these labels of a graph. Called as the owner, for labels the caller has checked the reader reads. */
export async function publicContributionsAt(graphId: string, labels: readonly string[]): Promise<PublicContributionView[]> {
  const rows = await rawQuery<Row & { made_at: Date }>(
    `SELECT ${COLUMNS}, made_at FROM graph_contributions WHERE graph_id = $1 AND sensitivity_label = ANY($2::text[]) ORDER BY made_at DESC, id LIMIT 100`,
    [graphId, [...labels]]
  );
  return rows.map((r) => ({
    id: r.id,
    contribution_type: r.contribution_type,
    node_id: r.node_id,
    text: String(r.input.proposed_text || r.input.content || ""),
    state: r.state,
    note: r.note,
    contribution_id: r.contribution_id,
    became_node_id: r.public_node_id,
    made_at: r.made_at.toISOString(),
  }));
}
