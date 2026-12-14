/**
 * propose_node: mint a claim, quantity or question through the Matcher
 * (constitution Part VII, "Working Together": no admin creates a node
 * without first asking the Matcher whether it already exists).
 *
 * match_claim asks the question and creates nothing. The Claim and Question
 * Stewards mint a node together with its place (add_decomposition_edge,
 * add_parent_claim, add_presupposition, add_answer) and the Curator splits
 * with create_claim, but an agent whose work needs a node with no edge of
 * its own to hang it on had no way to make it (#1387, #1388, #1390, #1392,
 * #1397): an Artifact Steward stating as a node a point its artifact relies
 * on (§II.6), a Steward minting a rival to link laterally (§VI.1), a
 * Researcher recording what a source says on the node it says it about
 * (§II.7, "created if need be"). This is that call. It runs the Matcher
 * itself, so a caller need not call match_claim first: a match names the
 * node the graph holds and nothing is made; "new" mints under the Matcher's
 * canonical wording and hands the node to its own Steward; "undecided"
 * makes nothing (#419).
 *
 * The new node's first pass is opened on the ledger like any node's and runs
 * when someone commissions it (§VI.3), unless its importance is below the
 * decomposition threshold, which leaves it a deferred stub as
 * add_decomposition_edge does (§VI.2). A seed credence and note are
 * attributed to the caller's own node, so only a caller with one may give
 * them.
 *
 * Offered to every agent (CLAUDE.md, "Constraints on agents"): every
 * Steward, the Curator, the Consistency Checker, the Contribution Reviewer,
 * the Dispute Arbitrator, the Redactor, Audit, and the Researcher on its own
 * account (§VII.2). Not offered to:
 * - the Researcher as an instrument (a Steward's, or a mandate's, Curator's
 *   or Audit's): "It produces evidence and analysis; it decides nothing
 *   about what the graph says. What it finds bears on what the graph says
 *   only as something the admin reasoned about and recorded" (§VII.3). A
 *   node it minted would be a decision about what the graph holds, so the
 *   admin that launched it has this call;
 * A node's lookout has it too: it is posted by the node's Steward, not by a
 * mandate, and the rule below binds a mandate's agents.
 * - a mandate's agents (Grantmaker, program officers, a mandate's lookouts,
 *   correspondents): they "write nothing to the graph directly, except that
 *   they may note a finding", and contribute through the Contribution
 *   Reviewer (§VI.3), so that what a mandate's money buys is not judged by
 *   those who spend it;
 * - the Assistant, which acts for a person outside the graph's
 *   administration: a node proposed from outside passes the Contribution
 *   Reviewer (§II.6, Part VII), which its user reaches with propose_claim;
 * - the Matcher: this call runs the Matcher, and the Matcher decides
 *   identity, not whether a node is needed (§VII.2); it is kept lean
 *   (agents/matcher.ts);
 * - the Extractor, whose record tool is how what it reads becomes nodes:
 *   ingestion sends each proposal through the Matcher with the source's
 *   instance attached (§II.7), and a node minted here would carry none.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { loadConfig } from "../../config.js";
import { rawQuery, withTransaction } from "../../db/client.js";
import { claims } from "../../db/schema.js";
import { generateEmbedding } from "../../services/embedding-service.js";
import { enqueueClaimPipeline } from "../../services/queue-service.js";
import { platformFaultOf } from "../../services/deployment-fault.js";
import { quantityDefinitionSchema, TEXT_NODE_KINDS, type NodeKind } from "../../schemas/kinds.js";
import { matchClaim } from "../agents/matcher.js";
import { currentLabel } from "../usage-context.js";
import { matcherUnavailable } from "./matcher-tools.js";
import { CLAIM_TYPE_VALUES, clampUnit, parseDomains } from "./steward-tools.js";

type Tool = Anthropic.Tool;

export const PROPOSE_NODE_TOOL = "propose_node";

/** Who is proposing: the role, recorded as the new node's creator. */
export interface NodeProposalContext {
  role:
    | "claim_steward"
    | "question_steward"
    | "artifact_steward"
    | "curator"
    | "researcher"
    | "consistency_checker"
    | "contribution_reviewer"
    | "dispute_arbitrator"
    | "audit"
    | "redactor"
    // A node's lookout, posted by its Steward; never a mandate's (§VI.3).
    | "lookout";
  /** The caller's own node, where it has one: excluded from the match, and the source of a seed. */
  claimId?: string | null;
  /** The domains the caller knows (its node's tags), for the Matcher's skills. */
  domains?: readonly string[];
  /** Told the id of each node the call names, matched or minted (a Researcher may then record on it). */
  onNode?: (nodeId: string) => void;
}

/** Longest seed note, as add_decomposition_edge allows: a paragraph or two, not an assessment. */
const SEED_NOTE_MAX = 2000;

export function getNodeProposalToolDefinition(): Tool {
  return {
    name: PROPOSE_NODE_TOOL,
    description:
      "Get or mint a claim, quantity or question. The Matcher decides first, as match_claim does: where the graph " +
      "holds the proposition under any wording or as its negation, the result names that node (instance_stance " +
      "denies when it is held as the denial of what you wrote) and nothing is made. Where it is new, the node is " +
      "minted under the Matcher's canonical wording, with the importance, contestation and domains given, and " +
      "returned with its id; it has a Steward of its own, and its first pass waits on the ledger until someone " +
      "commissions it, or it is left a deferred stub where its importance is below the decomposition threshold. " +
      "Where the Matcher judges it another kind, or reaches no verdict, or is unavailable, nothing is made and the " +
      "result says which. A seed is attributed to the node the run stewards, and is refused where there is none.",
    input_schema: {
      type: "object" as const,
      properties: {
        text: {
          type: "string",
          description:
            "The proposition, worded to stand on its own (§II.3): a claim's proposition, a question's neutral " +
            "wording, or a quantity's definition in words.",
        },
        kind: { type: "string", enum: [...TEXT_NODE_KINDS], description: "The node's kind (default claim)." },
        definition: {
          type: "object",
          description:
            "For a quantity, required: {measures, population, conditions, unit}, where unit is {kind: proportion|" +
            "count|currency|temperature|year|duration|rate|measure, symbol, noun, currency, per, scale, min, max}.",
        },
        claim_type: {
          type: "string",
          enum: [...CLAIM_TYPE_VALUES],
          description: "The proposition's type (optional; defaults to empirical_derived).",
        },
        importance: {
          type: "number",
          description:
            "How much it is worth getting the node right, 0..1, judged as set_claim_importance describes (§VI.2). Below " +
            "the decomposition threshold the node is left a deferred stub. Defaults to the prior for a proposed node.",
        },
        contestation: {
          type: "number",
          description: "How live the node is in the discourse at large, 0..1, recorded separately from importance.",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "The node's domain tags, from the closed list of domains that have a skill. Optional.",
        },
        seed_credence: {
          type: "number",
          description:
            "Optional, for a claim, where you steward a node: a prior credence (0..1) that it is true as worded. The " +
            "page shows it as preliminary, naming your node, until the node's own Steward judges it.",
        },
        seed_note: {
          type: "string",
          description: `Optional brief note with the seed (under ${SEED_NOTE_MAX} characters), reader-facing; not an assessment.`,
        },
      },
      required: ["text"],
    },
  };
}

const fail = (message: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ success: false, ...extra, message });

export async function executeNodeProposalTool(
  name: string,
  input: Record<string, unknown>,
  ctx: NodeProposalContext
): Promise<string | null> {
  if (name !== PROPOSE_NODE_TOOL) return null;
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) return fail("Give the text of the node: what it says, worded to stand on its own.");
  const kind = (typeof input.kind === "string" && input.kind.trim() ? input.kind.trim().toLowerCase() : "claim") as NodeKind;
  if (!(TEXT_NODE_KINDS as readonly string[]).includes(kind)) {
    return fail(`Unknown kind "${kind}". Use one of: ${TEXT_NODE_KINDS.join(", ")}.`);
  }
  let definition: ReturnType<typeof quantityDefinitionSchema.parse> | null = null;
  if (kind === "quantity") {
    const parsed = quantityDefinitionSchema.safeParse(input.definition);
    if (!parsed.success) {
      return fail(
        "A quantity needs its definition: " +
          parsed.error.issues.map((i) => `${i.path.join(".") || "definition"}: ${i.message}`).join("; ") +
          ". Nothing was proposed."
      );
    }
    definition = parsed.data;
  }
  const claimType = typeof input.claim_type === "string" && input.claim_type.trim() ? input.claim_type.trim().toLowerCase() : undefined;
  if (claimType !== undefined && !CLAIM_TYPE_VALUES.includes(claimType)) {
    return fail(`Unknown claim_type "${claimType}". Use one of: ${CLAIM_TYPE_VALUES.join(", ")}.`);
  }
  let domains: string[] | null = null;
  if (input.domains !== undefined) {
    const parsed = parseDomains(input.domains);
    if ("error" in parsed) return fail(parsed.error);
    domains = parsed.domains;
  }
  const importance = clampUnit(input.importance);
  const contestation = clampUnit(input.contestation);
  const seedCredence = clampUnit(input.seed_credence);
  const seedNote = typeof input.seed_note === "string" && input.seed_note.trim() ? input.seed_note.trim() : undefined;
  if ((seedCredence !== undefined || seedNote !== undefined) && !ctx.claimId) {
    return fail("A seed is attributed to the node you steward, and this run stewards none: propose the node without one.");
  }
  if (seedNote && seedNote.length > SEED_NOTE_MAX) {
    return fail(`seed_note is ${seedNote.length} characters; keep it under ${SEED_NOTE_MAX}. It is a brief note, not an assessment.`);
  }

  try {
    const matchDomains = domains && domains.length > 0 ? domains : ctx.domains ? [...ctx.domains] : [];
    const decision = await matchClaim({
      extractedText: text,
      proposedCanonical: text,
      kind,
      ...(ctx.claimId ? { excludeClaimId: ctx.claimId } : {}),
      ...(matchDomains.length > 0 ? { domains: matchDomains } : {}),
    });
    if (decision.outcome === "undecided") {
      return fail(
        "The Matcher reached no identity verdict (its budget ran out). Nothing was made: a node minted unmatched may " +
          "duplicate one the graph holds. Propose it again, reworded if that helps, or leave it in prose for a later pass.",
        { outcome: "undecided" }
      );
    }
    if (decision.is_match && decision.matched_claim_id) {
      const [held] = await rawQuery<{ text: string; kind: NodeKind }>(`SELECT text, kind FROM claims WHERE id = $1`, [
        decision.matched_claim_id,
      ]);
      ctx.onNode?.(decision.matched_claim_id);
      return JSON.stringify({
        success: true,
        outcome: "match",
        node_id: decision.matched_claim_id,
        kind: held?.kind ?? null,
        text: held?.text ?? null,
        instance_stance: decision.instance_stance,
        reasoning: decision.reasoning,
        alternative_matches: decision.alternative_matches ?? [],
        message:
          "The graph already holds this node; nothing was made. Use it" +
          (decision.instance_stance === "denies"
            ? ": it is held as the denial of what you wrote, so what you wrote is its negation."
            : ".") +
          (held && held.kind !== kind ? ` It is a ${held.kind}, not a ${kind}.` : ""),
      });
    }
    // The Matcher may judge the node another kind (a question that asks how
    // much is a quantity). A quantity needs its definition, which only the
    // caller can give, so nothing is minted under a kind the caller did not ask for.
    if (decision.kind && decision.kind !== kind && (TEXT_NODE_KINDS as readonly string[]).includes(decision.kind)) {
      return fail(
        `The graph does not hold it, and the Matcher judges it a ${decision.kind}, not a ${kind}. Nothing was made: ` +
          `propose it again as a ${decision.kind}` +
          (decision.kind === "quantity" ? ", with its definition," : "") +
          " if you agree, or reword it so it is the kind you meant.",
        { outcome: "new", kind_for_new_node: decision.kind, new_canonical_form: decision.new_canonical_form ?? null }
      );
    }

    const canonical = (decision.new_canonical_form ?? text).trim() || text;
    let embedding: number[] | undefined;
    try {
      embedding = await generateEmbedding(canonical);
    } catch {
      // Minted without an embedding, as a proposed claim is; retried in the pipeline.
    }
    const { stewardEnqueueMinImportance, pipelineEpoch, proposedClaimImportancePrior } = loadConfig();
    const effectiveImportance = importance ?? proposedClaimImportancePrior;
    // The economic brake (§VI.2), as add_decomposition_edge applies it: a
    // node judged below the threshold is a deferred stub, out of the drain.
    const gated = stewardEnqueueMinImportance > 0 && effectiveImportance < stewardEnqueueMinImportance;
    const label = currentLabel();
    const directionNote =
      typeof decision.direction_note === "string" && decision.direction_note.trim() ? decision.direction_note.trim() : null;

    const created = await withTransaction(async (tx) => {
      const [row] = await tx.db
        .insert(claims)
        .values({
          text: canonical,
          kind,
          claimType: (claimType ?? "empirical_derived") as (typeof claims.$inferInsert)["claimType"],
          embedding: embedding ?? undefined,
          importance: effectiveImportance,
          ...(contestation !== undefined ? { contestation } : {}),
          ...(seedCredence !== undefined ? { seedCredence } : {}),
          ...(seedNote !== undefined ? { seedNote } : {}),
          ...(seedCredence !== undefined || seedNote !== undefined ? { seedSourceClaimId: ctx.claimId! } : {}),
          ...(gated ? { stewardState: "deferred" } : {}),
          ...(domains !== null ? { domains, domainsSource: "steward" } : {}),
          ...(directionNote ? { canonicalDirectionNote: directionNote } : {}),
          pipelineEpoch,
          createdBy: ctx.role,
          sensitivityLabel: label,
        })
        .returning({ id: claims.id });
      if (definition) {
        await tx.query(
          `INSERT INTO quantity_definitions (claim_id, measures, population, conditions, unit, created_by, sensitivity_label)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            row!.id,
            definition.measures,
            definition.population ?? null,
            definition.conditions ?? null,
            JSON.stringify(definition.unit),
            ctx.role,
            label,
          ]
        );
      }
      return row!;
    });
    if (!gated) await enqueueClaimPipeline({ claimId: created.id, jobId: "steward" });
    // A near-miss the Matcher could not rule out goes to the Curator (#738),
    // as for a node minted at ingestion. Lazy, as propose_artifact's is.
    const { requestNearMissCuration } = await import("../../workers/url-extraction.js");
    await requestNearMissCuration(created.id, decision).catch(() => 0);
    ctx.onNode?.(created.id);
    return JSON.stringify({
      success: true,
      outcome: "created",
      node_id: created.id,
      kind,
      text: canonical,
      ...(canonical !== text ? { reworded: true } : {}),
      message:
        `Minted the ${kind} "${canonical}"` +
        (canonical !== text ? " (the Matcher's canonical wording of what you wrote)" : "") +
        (gated
          ? `. Its importance (${effectiveImportance}) is below the decomposition threshold, so it is kept as a deferred stub.`
          : ". It has a Steward of its own, whose first pass waits until someone commissions it.") +
        " Link or embed it by node_id.",
    });
  } catch (err) {
    const fault = platformFaultOf(err);
    if (fault) return JSON.stringify(matcherUnavailable(fault));
    return fail(err instanceof Error ? err.message : String(err));
  }
}
