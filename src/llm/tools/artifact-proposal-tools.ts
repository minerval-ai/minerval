/**
 * propose_artifact for the graph's own agents (constitution §II.6, Part VII,
 * #1324): a Steward or the Curator that finds the graph needs an artifact it
 * does not hold proposes one the way it mints any node, by asking the
 * Matcher first ("Working Together": no admin creates a node without asking
 * the Matcher whether it already exists). A match names the artifact the
 * graph already holds; otherwise the artifact is minted with the
 * specification's words and any parts given, and handed to its own Steward.
 *
 * It does not pass the Contribution Reviewer: that gate is for what comes
 * from outside the graph's agents (§II.6, "One proposed from outside passes
 * the Contribution Reviewer"). The proposing agent does not keep what it
 * proposes: the new artifact has a Steward of its own, and its first pass is
 * commissioned like any node's, by an order, a mandate's plan or the graph's
 * own allocation. The tool says so in its answer.
 *
 * Offered to every Steward (of a claim, quantity, question or artifact) and
 * to the Curator. Not offered to the agents that mint no node of any kind:
 * the Extractor proposes and the Matcher decides identity at ingestion, the
 * Researcher writes sources and provenance (§VII.2), the Contribution
 * Reviewer, Dispute Arbitrator, Consistency Checker, Redactor and Audit judge
 * what others did and write no node, and a mandate's agents write nothing to
 * the graph except findings and contribute through the Reviewer (§VI.3), as
 * submit_contribution and their plans' propose items already let them.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { loadConfig } from "../../config.js";
import { rawQuery } from "../../db/client.js";
import { generateEmbedding } from "../../services/embedding-service.js";
import {
  ARTIFACT_MATERIAL_MAX_CHARS,
  ARTIFACT_NOUNS,
  ARTIFACT_SUBTYPES,
  proposedArtifactSchema,
  type ArtifactSubtype,
} from "../../schemas/kinds.js";
import { artifactIdentityText } from "../../services/artifact-service.js";
import { mintArtifact, sendProposalMaterial } from "../../services/artifact-mint.js";
import { platformFaultOf } from "../../services/deployment-fault.js";
import { artifactPartLines } from "../../services/intake-service.js";
import { KindError } from "../../services/node-kind.js";
import { conclusionOf } from "../../services/safety-case-service.js";
import { matchClaim } from "../agents/matcher.js";
import { matcherUnavailable } from "./matcher-tools.js";
import { VIEW_SCHEMA_WORDS } from "./view-tools.js";

type Tool = Anthropic.Tool;

export const PROPOSE_ARTIFACT_TOOL = "propose_artifact";

export function getArtifactProposalToolDefinition(): Tool {
  return {
    name: PROPOSE_ARTIFACT_TOOL,
    description:
      "Propose an artifact the graph does not hold (§II.6): knowledge not best held as one claim, quantity or question. " +
      "A list (entries that meet stated criteria), a timeline (a list whose entries are dated, read in the order of their dates), a safety case (one conclusion about one system in one deployment, to a stated " +
      "standard), a view (content in a form a JSON Schema states, for another program such as a site to read), a model (an explicit account of how something works: its moving parts, how they interact, and what that " +
      "explains or predicts), or other (an artifact of another kind, whose Steward keeps a document). The Matcher decides " +
      "first whether the graph already holds the same artifact, searching artifacts of that kind only: " +
      "a match names it and nothing is made. Otherwise the artifact is minted and handed to a Steward of its own; you do not " +
      "keep it, and its first pass waits until someone commissions one (an order, a mandate's plan, or the graph's own " +
      "allocation). A claim, quantity or question is minted with propose_node, not here. Its words are all its Steward will " +
      "have of your context. A model or other is identified by its title alone (§II.6): what it says and how " +
      "far it goes are its Steward's to judge, and an account of it goes as material, which its Steward reads as a source.",
    input_schema: {
      type: "object" as const,
      properties: {
        subtype: { type: "string", enum: [...ARTIFACT_SUBTYPES], description: "Which kind of artifact." },
        specification: {
          type: "string",
          description:
            "For a list, a timeline, a safety case or a view, its specification: what it is for and what it covers, in words a reader " +
            "could check a candidate against (for a list, what qualifies an entry; for a timeline, what it is the timeline of, over " +
            "what period, and what counts as an event; for a safety case, the conclusion about which system in which deployment, " +
            "to whose standard; for a view, what reads it and what it covers). For a model or other, its title, which names it and says what tells it from others and no more.",
        },
        parts: {
          type: "object",
          additionalProperties: true,
          description:
            "Optional, for a list, a timeline, a safety case or a view: parts of the kind's structure; its Steward writes what you leave out. A list: purpose and inclusion together, " +
            "with exclusion, ordering, entry_description and entry_fields optional. A timeline: purpose, span and " +
            "inclusion together, with exclusion and entry_description optional. A safety case: conclusion_claim_id, framework (assurance_2_cae or " +
            "none), not_covered, and system, deployment, standard and standard_of together. A view: json_schema, the form its use needs. " +
            `${VIEW_SCHEMA_WORDS} A model or other takes none.`,
        },
        material: {
          type: "string",
          description:
            `Optional, for a model or other: what its Steward should read, in markdown that may name nodes as ` +
            `[claim:<uuid>]; at most ${ARTIFACT_MATERIAL_MAX_CHARS} characters. It goes to the new Steward as a message.`,
        },
        reasoning: { type: "string", description: "Why the graph needs this artifact: what a reader would use it for." },
      },
      required: ["subtype", "specification", "reasoning"],
    },
  };
}

/** Who is proposing: the role, recorded as the new node's creator. */
export interface ArtifactProposalContext {
  role: "claim_steward" | "question_steward" | "artifact_steward" | "curator";
  /** The proposing agent's own node, where it has one: an artifact is not a proposal of itself. */
  claimId?: string | null;
}

const fail = (message: string) => JSON.stringify({ success: false, message });

export async function executeArtifactProposalTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ArtifactProposalContext
): Promise<string | null> {
  if (name !== PROPOSE_ARTIFACT_TOOL) return null;
  const subtype = String(input.subtype ?? "") as ArtifactSubtype;
  if (!(ARTIFACT_SUBTYPES as readonly string[]).includes(subtype)) {
    return fail(`Unknown kind of artifact "${subtype}": one of ${ARTIFACT_SUBTYPES.join(", ")}.`);
  }
  const statement = typeof input.specification === "string" ? input.specification.trim() : "";
  if (!statement) return fail("Give the specification, or for a model or other its title.");
  if (typeof input.reasoning !== "string" || !input.reasoning.trim()) return fail("Say why the graph needs this artifact.");
  const materialBody = typeof input.material === "string" && input.material.trim() ? input.material : null;
  if (materialBody && subtype !== "model" && subtype !== "other") {
    return fail("Material is for a model or an artifact of no kind. Any other artifact is proposed by its specification and parts.");
  }
  const parsed = proposedArtifactSchema.safeParse({
    subtype,
    ...(input.parts != null ? { parts: input.parts } : {}),
    ...(materialBody ? { material: { body: materialBody } } : {}),
  });
  if (!parsed.success) {
    return fail(
      `Nothing was proposed: it is not in a ${ARTIFACT_NOUNS[subtype]} proposal's shape: ` +
        parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")
    );
  }
  const proposed = parsed.data;
  try {
    const conclusion =
      proposed.subtype === "safety_case" && proposed.parts?.conclusion_claim_id
        ? await conclusionOf(proposed.parts.conclusion_claim_id)
        : null;
    const parts = artifactPartLines(proposed, conclusion?.text ?? null);
    const match = await matchClaim({
      extractedText: statement,
      proposedCanonical: statement,
      kind: "artifact",
      artifact: { subtype: proposed.subtype, parts },
      ...(ctx.claimId ? { excludeClaimId: ctx.claimId } : {}),
    });
    if (match.outcome === "undecided") {
      return JSON.stringify({
        success: false,
        outcome: "undecided",
        message:
          "The Matcher reached no identity verdict (its budget ran out). Nothing was made: an artifact minted unmatched may " +
          "duplicate one the graph holds. Propose it again, or leave it for a later pass.",
      });
    }
    if (match.is_match && match.matched_claim_id) {
      const [held] = await rawQuery<{ text: string }>(`SELECT text FROM claims WHERE id = $1`, [match.matched_claim_id]);
      return JSON.stringify({
        success: true,
        outcome: "match",
        artifact_id: match.matched_claim_id,
        title: held?.text ?? null,
        reasoning: match.reasoning,
        message:
          `The graph already holds this ${ARTIFACT_NOUNS[proposed.subtype]}; nothing was made. Where your words say ` +
          `something it should absorb, tell its Steward with notify_steward.`,
      });
    }
    const title = (match.new_canonical_form ?? statement).trim().split(/\n/)[0]!.slice(0, 300);
    let embedding: number[] | undefined;
    try {
      embedding = await generateEmbedding(artifactIdentityText(title, statement, proposed.subtype === "view" ? [] : parts));
    } catch {
      // Minted without an embedding, as a proposed claim is.
    }
    const { pipelineEpoch, proposedClaimImportancePrior } = loadConfig();
    const { id } = await mintArtifact({
      title,
      statement,
      proposed,
      createdBy: ctx.role,
      embedding,
      importance: proposedClaimImportancePrior,
      pipelineEpoch,
    });
    await sendProposalMaterial({
      artifactId: id,
      proposed,
      specification: statement,
      trigger: "steward_note",
      sender: ctx.role === "curator" ? { kind: "curator" } : { kind: "steward", nodeId: ctx.claimId ?? null },
      minted: true,
    });
    // A near-miss the Matcher could not rule out goes to the Curator (#738),
    // as for an artifact proposed from outside. Lazy, as intake's is.
    const { requestNearMissCuration } = await import("../../workers/url-extraction.js");
    await requestNearMissCuration(id, match).catch(() => 0);
    return JSON.stringify({
      success: true,
      outcome: "created",
      artifact_id: id,
      title,
      message:
        `Minted the ${ARTIFACT_NOUNS[proposed.subtype]} "${title}". It has a Steward of its own, who writes it ` +
        `on its first pass; that pass waits until someone commissions it. Log why with log_stewardship_decision.`,
    });
  } catch (err) {
    if (err instanceof KindError) return fail(err.message);
    const fault = platformFaultOf(err);
    if (fault) return JSON.stringify(matcherUnavailable(fault));
    return fail(err instanceof Error ? err.message : String(err));
  }
}
