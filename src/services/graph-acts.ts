/**
 * What an agent of a private graph does on the graph its host serves
 * (constitution §VIII.6; docs/private-graphs.md, "Acting on the public
 * graph"): the part common to paying for work there
 * (public-funding-service.ts), contributing there
 * (public-contribution-service.ts) and proposing the graph's own nodes there
 * (graph-gate-service.ts).
 *
 * The agent decides what is worth doing there, with the tools it has
 * anywhere (llm/public-acts.ts). The graph's owner decides whether its
 * agents do at all (private_graphs.acts_in_public), and whether the Redactor
 * or a person decides at the gate what words go. What an act costs is its
 * mandate's. Each act is kept at the label of the run that made it, and
 * whoever made it is told what became of it.
 */
import { randomUUID } from "node:crypto";
import { rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { baseLabel } from "../labels.js";
import { getUsageContext, runAtLabel, runWithUsageContext } from "../llm/usage-context.js";
import { runPayer } from "../llm/run-funding.js";
import type { CommissionPayer } from "./commission-service.js";
import { STARTING_MODE_GRAPH } from "./gate-kinds.js";

const REASON =
  "What an agent of a private graph does on the graph its host serves is kept at its own label and done at the other, and no label writes both. The graph's owner has allowed its agents to act there.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

/** A private graph's label: its key, then `0` or a random part (private-graph-service.ts). */
const GRAPH_LABEL = /^g[0-9a-f]{10}-[0-9a-f]+$/;
export const isPrivateGraphLabel = (label: string): boolean => GRAPH_LABEL.test(label);

export interface ActingGraph {
  id: string;
  acts_in_public: boolean;
  named: boolean;
  stake: string | null;
  owner_name: string | null;
  contributor_id: string | null;
}

/** The private graph a label is of, as it acts on the other side; null for any other label. */
export async function graphOfLabel(label: string): Promise<ActingGraph | null> {
  if (!isPrivateGraphLabel(label)) return null;
  const [row] = await asOwner(() =>
    rawQuery<ActingGraph>(
      `SELECT g.id, g.acts_in_public, g.named_in_public AS named, g.declared_stake AS stake, c.display_name AS owner_name, g.contributor_id
         FROM labels l JOIN private_graphs g ON g.id = l.graph_id JOIN contributors c ON c.id = g.owner_id WHERE l.name = $1`,
      [label]
    )
  );
  return row ?? null;
}

/** What an agent is told where its graph's owner has said that the graph's agents do not act there. */
export const NOT_ALLOWED =
  "This graph's owner has set it so that its agents do not act on the public graph (constitution §VIII.6). Its administrators set that on the graph's gate.";

/**
 * The contributor the graph acts as on the other side. Its name says that
 * it is a private graph and gives a handle of its own, which is not the
 * graph's key and names nothing in the graph.
 */
export async function graphContributor(graph: { id: string; contributor_id: string | null }): Promise<string> {
  if (graph.contributor_id) return graph.contributor_id;
  return asOwner(async () => {
    const handle = randomUUID().replace(/-/g, "").slice(0, 8);
    const [made] = await rawQuery<{ id: string }>(`INSERT INTO contributors (external_id, kind, display_name) VALUES ($1, 'person', $2) RETURNING id`, [
      `private-graph:${handle}`,
      `A private graph (${handle})`,
    ]);
    const [kept] = await rawQuery<{ contributor_id: string }>(
      `UPDATE private_graphs SET contributor_id = COALESCE(contributor_id, $2) WHERE id = $1 RETURNING contributor_id`,
      [graph.id, made!.id]
    );
    return kept!.contributor_id;
  });
}

/** How a graph's gate decides what its agents send from one of its labels, and how long what it lets through waits. */
export async function gateModeAt(label: string): Promise<{ mode: "redactor" | "person"; waitHours: number }> {
  const [row] = await asOwner(() =>
    rawQuery<{ mode: "redactor" | "person"; delay_hours: number }>(
      `SELECT s.mode, s.delay_hours FROM redaction_policies p JOIN gate_settings s ON s.boundary_id = p.boundary_id
        WHERE p.side = 'page' AND p.from_label = $1 AND p.to_label = $2
          AND s.ended_at IS NULL AND s.kind = 'proposal' AND s.scope = 'boundary' AND s.party_id IS NULL
        ORDER BY s.set_at DESC LIMIT 1`,
      [label, baseLabel()]
    )
  );
  return { mode: row?.mode ?? (STARTING_MODE_GRAPH.proposal as "redactor" | "person"), waitHours: row?.delay_hours ?? 0 };
}

/** Do `fn` on the other side, as work of that label and not of the run or mandate that asked for it. */
export function onTheOtherSide<T>(why: string, fn: () => Promise<T>): Promise<T> {
  return runAtLabel(baseLabel(), why, () =>
    runWithUsageContext(
      { agent: undefined, runId: null, trace: undefined, session: undefined, passBudget: undefined, meter: undefined, claimId: null, requestId: null, jobId: null },
      () => asOwner(fn)
    )
  );
}

/** The mandate whose money pays, where one does: the payer itself, or the mandate with the most in a run or a node's fund. */
export async function mandateBehind(payer: CommissionPayer | null): Promise<string | null> {
  if (payer?.kind === "grant") return payer.grantId;
  if (payer?.kind === "run") {
    const [row] = await rawQuery<{ grant_id: string | null }>(
      `SELECT al.grant_id FROM minerval_whole.allocation_money al JOIN actions a ON a.id = $1
        WHERE al.exclusion_group = a.exclusion_group AND (al.action_id IS NULL OR al.action_id = a.id)
          AND al.released_at IS NULL AND al.grant_id IS NOT NULL
        GROUP BY al.grant_id ORDER BY SUM(al.amount_micro_usd) DESC LIMIT 1`,
      [payer.actionId]
    );
    return row?.grant_id ?? null;
  }
  return null;
}

/** Who asks for an act on the other side: the agent, the mandate that pays for its run, and the node whose Steward it is. */
export interface Asker {
  agent: string;
  grantId: string | null;
  nodeId: string | null;
}

/** The run in progress, as the one who asks. A mandate's own agents carry its budget job and no payer of a run. */
export async function askerHere(): Promise<Asker> {
  const ctx = getUsageContext();
  let grantId = await mandateBehind(runPayer());
  if (!grantId && ctx.jobId) grantId = (await rawQuery<{ id: string }>(`SELECT id FROM grants WHERE budget_job_id = $1`, [ctx.jobId]))[0]?.id ?? null;
  return { agent: ctx.agent ?? "agent", grantId, nodeId: ctx.claimId ?? null };
}

/** Tell whoever asked what became of an act that waited: the node's Steward in the node's inbox, or the mandate in its own. */
export async function tellTheAsker(input: { label: string; grantId: string | null; nodeId: string | null; summary: string; targetNodeId?: string | null; targetRef?: string | null }): Promise<void> {
  await runAtLabel(input.label, "what became of an act on the public graph", async () => {
    if (input.nodeId) {
      const { postMessage } = await import("./inbox-service.js");
      if (await postMessage({ nodeId: input.nodeId, trigger: "public_act_settled", body: input.summary, sender: { kind: "system" } })) return;
    }
    if (!input.grantId) return;
    const { raiseToMandate } = await import("./mandate-inbox-service.js");
    await raiseToMandate({
      grantId: input.grantId,
      kind: "notice",
      targetNodeId: input.targetNodeId ?? null,
      targetRef: input.targetRef ?? null,
      source: "this graph's gate",
      summary: input.summary,
    });
  }).catch((err: unknown) => console.error(`[graph-acts] could not tell of an act at ${input.label}: ${err instanceof Error ? err.message : String(err)}`));
}

/**
 * Where an item of an agent's words stands at the gate: `whole` where every
 * part is through as written, `cut` where all are through and a passage was
 * removed from one. Called as the owner.
 */
export async function itemOutcome(itemId: string): Promise<"waiting" | "held" | "whole" | "cut"> {
  const parts = await rawQuery<{ released_at: Date | null; marks: unknown[] | null; text: string | null; original: string }>(
    `SELECT rc.released_at, rc.marks, rc.text, rp.original FROM release_parts rp LEFT JOIN received_parts rc ON rc.id = rp.id WHERE rp.page_id = $1`,
    [itemId]
  );
  if (parts.length > 0 && parts.every((p) => p.released_at)) return parts.every((p) => (p.marks ?? []).length === 0 && p.text === p.original) ? "whole" : "cut";
  const { itemStanding, partStandings } = await import("./release-gate-service.js");
  const held = (await itemStanding(itemId)).held !== null || (await partStandings([itemId])).some((p) => p.held !== null);
  return held ? "held" : "waiting";
}
