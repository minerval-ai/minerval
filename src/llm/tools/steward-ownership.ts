/**
 * Only a node's own Steward writes to it (Part VII, "Working Together"):
 * writes across a boundary are proposals. The Steward's write tools take
 * the target node from the model's input, so this module checks that
 * target against the node the run stewards and refuses the rest with the
 * route that does reach the other node (#757).
 *
 * The run's node is read from the usage context runClaimSteward sets, so a
 * researcher a Steward launches is held to the same node. With no node in
 * the context (a caller outside a Steward run) there is nothing to check.
 */
import { rawQuery } from "../../db/client.js";
import { getUsageContext } from "../usage-context.js";

/** Where each Steward write tool names its target node. */
const TARGET: Record<string, { field: string; via?: "argument" | "instance" | "passage" }> = {
  update_claim_assessment: { field: "claim_id" },
  // record_claim_instance, record_question_instance and
  // record_argument_instance are absent on purpose: an instance is created
  // whenever a statement in a source is matched to a node, however the
  // source came to be read, and which instances a node's page carries is
  // its Steward's judgment (§II.7). So an admin that reads a source may
  // record what it states on the node it states it about, its Steward is
  // told (§VII.4; instance-review-service.ts), and the Steward curates the
  // set with the tools below. Correcting an instance already recorded
  // through those record tools (instance_id) is the Steward's, checked in
  // each tool with instanceSetRefusal.
  update_claim_instance: { field: "instance_id", via: "instance" },
  detach_claim_instance: { field: "instance_id", via: "instance" },
  reattach_claim_instance: { field: "instance_id", via: "instance" },
  set_instance_order: { field: "claim_id" },
  update_canonical_form: { field: "claim_id" },
  add_argument: { field: "claim_id" },
  write_argument: { field: "argument_id", via: "argument" },
  place_argument_passage: { field: "instance_id", via: "passage" },
  evaluate_argument: { field: "argument_id", via: "argument" },
  add_relationship_edge: { field: "parent_id" },
  add_related_claim: { field: "claim_id" },
  add_decomposition_edge: { field: "parent_id" },
  add_parent_claim: { field: "claim_id" },
  propose_parent_edge: { field: "claim_id" },
  set_claim_importance: { field: "claim_id" },
  set_claim_domains: { field: "claim_id" },
  log_stewardship_decision: { field: "claim_id" },
  leave_judgment_standing: { field: "claim_id" },
  // Kind tools (kind-tools.ts). record_estimate and record_quantity_reading
  // are absent on purpose: a figure or a reading met in a source belongs on
  // the quantity it bears on, whoever meets it.
  set_quantity_definition: { field: "claim_id" },
  update_quantity_estimate: { field: "claim_id" },
  set_argument_shows: { field: "argument_id", via: "argument" },
  record_cut: { field: "claim_id" },
  add_presupposition: { field: "question_id" },
  add_subquestion: { field: "question_id" },
  add_answer: { field: "question_id" },
  remove_answer: { field: "question_id" },
  set_answer_relation: { field: "question_id" },
  update_question_assessment: { field: "claim_id" },
};

/** The agent name a Steward's run carries (claim-steward.ts, withAgent). */
const STEWARD_AGENT = "steward";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run's own node, when a Steward run set one. */
export function runNodeId(): string | null {
  return getUsageContext().claimId ?? null;
}

/**
 * The refusal for a write to `nodeId` from a run that stewards another
 * node, or null when the write is the run's own (or no run node is known).
 * `what` names the thing written ("that edge", "argument <id>").
 */
export function notYourNode(nodeId: string, what: string): string | null {
  const own = runNodeId();
  if (!own || own === nodeId) return null;
  return JSON.stringify({
    success: false,
    message:
      `Not written: ${what} is on node ${nodeId}, not on ${own}, the node you steward. Only a node's own ` +
      `Steward writes to it (Part VII). If you think its judgment or structure is wrong, say so ` +
      `in your reasoning and route it there: propose an edge into it with propose_parent_edge, ` +
      `file a request on it (file_request), or raise a structural concern with ` +
      `escalate_to_curator. A source's statement of a node may be recorded on it by any agent that read the source: ` +
      `record_claim_instance, record_question_instance, record_argument_instance, and on a quantity ` +
      `record_estimate or record_quantity_reading.`,
  });
}

/**
 * Who an instance is recorded as (claim_instances.created_by): the agent
 * recording it, "claim_steward" for a Steward (the column's value for one
 * since #278), the agent's own name for any other.
 */
export function instanceRecorder(): string {
  const agent = getUsageContext().agent;
  return !agent || agent === STEWARD_AGENT ? "claim_steward" : agent;
}

/**
 * The refusal for correcting an instance already recorded on `nodeId` (its
 * stance, its role, its reading), or null. Which instances a node's page
 * carries, and how each reads its source, is the node's Steward's judgment
 * (§II.7): recording one is open to an admin that read the source (§VII.4), correcting one
 * is the Steward's, as update_claim_instance and detach_claim_instance are.
 * A run of any other agent is refused, and a Steward's run on another node.
 */
export function instanceSetRefusal(nodeId: string, what: string): string | null {
  const agent = getUsageContext().agent;
  if (agent && agent !== STEWARD_AGENT) {
    return JSON.stringify({
      success: false,
      message:
        `Not changed: ${what} is already recorded on node ${nodeId}, and correcting a node's instances is ` +
        `its Steward's (§II.7). Nothing was written.`,
    });
  }
  return notYourNode(nodeId, what);
}

/**
 * The refusal for `toolName` writing to a node other than the run's own, or
 * null. Tools not in the table (reads, escalate_to_curator, the request
 * tools, record_estimate, record_quantity_reading, the instance record
 * tools) are never refused here.
 */
export async function ownershipRefusal(toolName: string, input: Record<string, unknown>): Promise<string | null> {
  const target = TARGET[toolName];
  const own = runNodeId();
  if (!target || !own) return null;
  const raw = input[target.field];
  if (typeof raw !== "string" || raw.trim() === "") return null; // the tool reports the missing id itself
  const id = raw.trim();
  if (!target.via) return notYourNode(id, `this ${toolName} call`);
  if (!UUID_RE.test(id)) return null; // malformed: the tool's own lookup refuses it
  const [row] =
    target.via === "argument"
      ? await rawQuery<{ claim_id: string }>(`SELECT claim_id FROM arguments WHERE id = $1`, [id])
      : target.via === "passage"
        ? await rawQuery<{ claim_id: string }>(
            `SELECT claim_id FROM argument_instances WHERE id = $1 AND claim_id IS NOT NULL`,
            [id]
          )
        : await rawQuery<{ claim_id: string }>(`SELECT claim_id FROM claim_instances WHERE id = $1`, [id]);
  if (!row) return null; // not found: the tool's own refusal says so
  return notYourNode(
    row.claim_id,
    target.via === "argument" ? `Argument ${id}` : target.via === "passage" ? `Passage ${id}` : `Instance ${id}`
  );
}
