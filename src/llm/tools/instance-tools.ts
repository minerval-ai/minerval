/**
 * The instance tools, one definition each for every agent that carries them:
 * record_claim_instance (steward-tools.ts), record_question_instance
 * (kind-tools.ts) and record_argument_instance (argument-instance-tools.ts).
 *
 * An instance is created whenever a statement in a source is matched to a
 * node, "however the source came to be read (at ingestion, in a Steward's
 * research, or through a contribution)", and "how a source came into the
 * graph gives it no standing among a claim's sources: which instances a
 * claim's page carries, and in what order, is its Steward's judgment"
 * (§II.7). So each tool records on the node the call names, whoever calls
 * it, and the node's Steward curates the set: update_claim_instance,
 * detach_claim_instance, reattach_claim_instance and set_instance_order stay
 * its own (steward-ownership.ts), as does correcting a recorded instance
 * through a record tool's instance_id. A quantity's figures are recorded
 * with record_estimate, which every Steward already carries. An instance
 * recorded by anyone but the node's Steward is live at once, marked as not
 * yet reviewed by the Steward, who is sent a note (§VII.4;
 * instance-review-service.ts).
 *
 * The Stewards carry these with the rest of their tools (claim-steward.ts)
 * and the Researcher on the runs that record on the graph (researcher.ts).
 * This module gives
 * them to the other agents that read sources: the
 * Curator, the Consistency Checker, the Contribution Reviewer, the Dispute
 * Arbitrator, Audit, the Redactor and every lookout, a mandate's and a
 * node's (agents/lookout.ts). A mandate's lookout has them although §VI.3,
 * as written, says a mandate's agents write nothing to the graph directly;
 * that sentence does not yet make the exception. Not offered to:
 * - a mandate's other agents (the Grantmaker in its sessions, planning and
 *   reviews, program officers, correspondents): they "write
 *   nothing to the graph directly, except that they may note a finding",
 *   and contribute through the Contribution
 *   Reviewer (§VI.3), so that what a mandate's money buys is not judged by
 *   those who spend it. An instance is a write to the graph;
 * - the Assistant, which acts for a person outside the graph's
 *   administration: what its user would add reaches the graph as a
 *   contribution (§II.7, "through a contribution"; Part VII);
 * - the Extractor, whose record tool is how what it reads becomes instances:
 *   ingestion sends each statement through the Matcher with its instance
 *   attached (§II.7, §VII.2);
 * - the Matcher, which decides identity and reads no source (§VII.2); it is
 *   kept lean (agents/matcher.ts);
 * - the solver, which runs with no network and reads no source (§VII.3);
 * - the Tagger and the request matcher, narrow agents that read a node or a
 *   request against a vocabulary or a list of suppliers, and no source.
 * Where an agent has a run that leaves the graph as it found it (a
 * Consistency Checker's dry run, a Redactor's trial), that run goes without.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { executeArgumentInstanceTool, getArgumentInstanceToolDefinition, RECORD_ARGUMENT_INSTANCE } from "./argument-instance-tools.js";
import { executeKindTool, getQuestionToolDefinitions, type KindToolContext } from "./kind-tools.js";
import { executeStewardTool, getStewardToolDefinitions } from "./steward-tools.js";

type Tool = Anthropic.Tool;

export const RECORD_CLAIM_INSTANCE = "record_claim_instance";
export const RECORD_QUESTION_INSTANCE = "record_question_instance";
export { RECORD_ARGUMENT_INSTANCE };

export const INSTANCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  RECORD_CLAIM_INSTANCE,
  RECORD_QUESTION_INSTANCE,
  RECORD_ARGUMENT_INSTANCE,
]);

/** The three instance tools, as every Steward carries them. */
export function getInstanceToolDefinitions(): Tool[] {
  return [
    getStewardToolDefinitions().find((t) => t.name === RECORD_CLAIM_INSTANCE)!,
    getQuestionToolDefinitions().find((t) => t.name === RECORD_QUESTION_INSTANCE)!,
    getArgumentInstanceToolDefinition(),
  ];
}

/**
 * Run an instance tool, or return null for a name this module does not own.
 * `role` is the caller's, recorded on what the question tool writes.
 */
export async function executeInstanceTool(
  name: string,
  input: Record<string, unknown>,
  ctx: { role: KindToolContext["role"]; model?: string | null; trigger?: string; context?: string }
): Promise<string | null> {
  if (name === RECORD_CLAIM_INSTANCE) {
    return executeStewardTool(name, input, {
      trigger: ctx.trigger,
      context: ctx.context,
      model: ctx.model ?? undefined,
    });
  }
  if (name === RECORD_QUESTION_INSTANCE) {
    return executeKindTool(name, input, {
      role: ctx.role,
      model: ctx.model ?? null,
      trigger: ctx.trigger ?? null,
      context: ctx.context ?? null,
    });
  }
  if (name === RECORD_ARGUMENT_INSTANCE) return executeArgumentInstanceTool(name, input);
  return null;
}
