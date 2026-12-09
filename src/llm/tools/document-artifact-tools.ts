/**
 * The tools of the Steward of an artifact that keeps a document
 * (constitution §II.6): a model (#488) and an artifact of no recurring kind
 * (#1324). Each acts on the run's own node and takes no node id for the
 * artifact, so a Steward cannot write to another node's artifact (Part VII,
 * "Working Together").
 *
 * Both keep a document with write_artifact_document. A model's Steward also
 * keeps its relations to other models (set_model_relation), and a judgment
 * with more parts than the fidelity every artifact has
 * (update_model_assessment).
 *
 * artifact-document-service.ts and model-service.ts hold the invariants;
 * these tools turn a model's call into a service call and a refusal into a
 * message it can act on. `executeDocumentArtifactTool` returns null for a
 * name it does not own. Nothing here counts or caps how far a document or
 * a model grows beyond what a saved page may hold: the run's budget bounds
 * the work, and the run is told it (docs/allocation.md).
 */
import type Anthropic from "@anthropic-ai/sdk";
import { ZodError } from "zod";
import { refusalForCaller } from "../../db/clearance.js";
import {
  recordOtherAssessment,
  restateOtherSpec,
  writeArtifactDocument,
  type DocumentEdit,
} from "../../services/artifact-document-service.js";
import { mirroredRefusalForAgent } from "../../services/mirrored-node-service.js";
import {
  recordModelAssessment,
  removeModelRelation,
  restateModelSpec,
  setModelRelation,
} from "../../services/model-service.js";
import { KindError } from "../../services/node-kind.js";
import { postMessage } from "../../services/inbox-service.js";
import { PAGE_MAX_BODY_CHARS, PAGE_MAX_DECOMPOSITIONS, PAGE_MAX_NODES } from "../../services/page-service.js";
import {
  ARTIFACT_FIDELITIES,
  MODEL_ADEQUACIES,
  MODEL_COHERENCES,
  MODEL_HEADLINES,
  MODEL_ORIENTATIONS,
  MODEL_RELATIONS,
  type ArtifactFidelity,
  type ArtifactSubtype,
  type ModelCoherence,
  type ModelHeadline,
  type ModelRegime,
  type ModelRelation,
} from "../../schemas/kinds.js";
import { getUsageContext } from "../usage-context.js";
import { MARGINAL_YIELD_DESCRIPTION } from "./judgment-fields.js";

type Tool = Anthropic.Tool;

/** How a relation reads, from the model that records it. */
const RELATION_PHRASE: Record<ModelRelation, string> = {
  rival: "is a rival of",
  refines: "refines",
  special_case_of: "is a special case of",
  variant_of: "is a variant of",
};

export const WRITE_DOCUMENT_TOOL = "write_artifact_document";
export const MODEL_ASSESSMENT_TOOL = "update_model_assessment";
export const OTHER_ASSESSMENT_TOOL = "update_artifact_assessment";

const FIDELITY_WORDS =
  "faithful; incomplete (say what is missing in gaps); misleading (its selection or framing would mislead and you cannot " +
  "yet repair it); ill_specified (its specification cannot be checked against)";

function writeDocumentDefinition(noun: "model" | "artifact"): Tool {
  return {
    name: WRITE_DOCUMENT_TOOL,
    description:
      `Write this ${noun}'s ${noun === "model" ? "description" : "document"}. Markdown, with the embeds a saved page uses ` +
      "([claim:<uuid>] inline; {{node <uuid>}}, {{nodes <uuid> <uuid> ...}} or {{decomposition <uuid>}} on a line of its own), " +
      "and figures: a fenced block whose info string is svg holds one SVG figure, and the text after svg on the fence line is " +
      "its caption. An embedded node is shown with its own judgment, and its change reaches you. " +
      `At most ${PAGE_MAX_NODES} distinct nodes, ${PAGE_MAX_DECOMPOSITIONS} decompositions and ${PAGE_MAX_BODY_CHARS} characters; ` +
      "no artifact embeds itself or another artifact. Give the whole body, or edits to it as it stands (each old_text found " +
      "exactly once); nothing is written if an edit cannot be applied.",
    input_schema: {
      type: "object",
      properties: {
        body: { type: "string", description: "The whole document. Omit when you give edits." },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string", description: "Text in the document as it stands, found exactly once." },
              new_text: { type: "string", description: "What replaces it; empty to delete it." },
            },
            required: ["old_text", "new_text"],
          },
          description: "Replacements applied in order, each to the text the one before left. Omit when you give the body.",
        },
        reasoning: { type: "string", description: "What this revision changes and why, for the decision trail." },
      },
      required: ["reasoning"],
    },
  };
}

const COMMON_JUDGMENT_PROPERTIES = {
  assessment: {
    type: "string",
    description: "Reader-facing, shown with the judgment on the page. Link nodes as [[claim:<uuid>|phrase]].",
  },
  reasoning_trace: {
    type: "string",
    description: "The audit record: what you read and checked, and what you left out and why.",
  },
  gaps: { type: "string", description: "What you know is missing. Required when incomplete." },
  confidence: { type: "number", description: "How sure you are of the judgment, 0..1." },
  marginal_yield: { type: "number", description: MARGINAL_YIELD_DESCRIPTION },
} as const;

/** The tools of an artifact of no recurring kind's Steward. */
export function getOtherArtifactToolDefinitions(): Tool[] {
  return [
    {
      name: "restate_artifact_spec",
      description:
        "Restate this artifact's specification more clearly, for the same artifact, and say what it does not cover. " +
        "Another purpose or scope is another artifact: say so with escalate_to_curator.",
      input_schema: {
        type: "object",
        properties: {
          statement: {
            type: "string",
            description: "The specification restated. Omit to keep it.",
          },
          not_covered: {
            type: "string",
            description: "What the artifact does not cover, where a reader might expect it to. Omit to keep it; empty to clear it.",
          },
          reasoning: { type: "string", description: "Why these words state the same specification, or state it better." },
        },
        required: ["reasoning"],
      },
    },
    writeDocumentDefinition("artifact"),
    {
      name: OTHER_ASSESSMENT_TOOL,
      description:
        `Record this artifact's judgment: how far it can be relied on (§II.6). fidelity: ${FIDELITY_WORDS}. ` +
        "With no document yet it can be judged only ill_specified.",
      input_schema: {
        type: "object",
        properties: {
          fidelity: { type: "string", enum: [...ARTIFACT_FIDELITIES] },
          ...COMMON_JUDGMENT_PROPERTIES,
        },
        required: ["fidelity", "assessment", "reasoning_trace"],
      },
    },
  ];
}

/** The tools of a model's Steward. */
export function getModelToolDefinitions(): Tool[] {
  return [
    {
      name: "restate_model_spec",
      description:
        "Write out this model's specification in its parts, or restate it, for the same model (§II.6). The orientation is " +
        "set once. Another phenomenon or another model is another artifact: say so with escalate_to_curator.",
      input_schema: {
        type: "object",
        properties: {
          phenomenon: { type: "string", description: "What the model accounts for: the phenomenon, system or behaviour, in a sentence." },
          orientation: {
            type: "string",
            enum: [...MODEL_ORIENTATIONS],
            description: "descriptive: how the thing works. prescriptive: how it was designed or is meant to work.",
          },
          held_by: { type: "string", description: "Optional: who uses the model, where that helps a reader place it." },
          not_covered: { type: "string", description: "What the model does not account for, where a reader might expect it to." },
          statement: {
            type: "string",
            description: "Optional: the specification's words restated. Omit to keep them.",
          },
          reasoning: { type: "string", description: "Why these state the same model, or state it better." },
        },
        required: ["phenomenon", "orientation", "reasoning"],
      },
    },
    writeDocumentDefinition("model"),
    {
      name: "set_model_relation",
      description:
        "Record how this model stands to another the graph holds: rival (recorded once, read from both sides), refines, " +
        "special_case_of or variant_of. Recording again for the same model replaces it. Its Steward is told.",
      input_schema: {
        type: "object",
        properties: {
          other_model_id: { type: "string" },
          relation: { type: "string", enum: [...MODEL_RELATIONS] },
          note: { type: "string", description: "How the two differ." },
        },
        required: ["other_model_id", "relation", "note"],
      },
    },
    {
      name: "remove_model_relation",
      description: "Take back a relation recorded between this model and another. Say why in reason.",
      input_schema: {
        type: "object",
        properties: { other_model_id: { type: "string" }, reason: { type: "string" } },
        required: ["other_model_id", "reason"],
      },
    },
    {
      name: MODEL_ASSESSMENT_TOOL,
      description:
        `Record this model's judgment (§II.6). fidelity, of the description to the model: ${FIDELITY_WORDS}. ` +
        "coherence: whether its parts fit together (coherent, strained, incoherent). regimes: how well it does in each regime " +
        "or use (reliable, useful_approximation, contested, poor, untested). comparison: how it stands among its rivals. " +
        "headline, optional: the adequacy of a regime that dominates how the model is used, or superseded.",
      input_schema: {
        type: "object",
        properties: {
          fidelity: { type: "string", enum: [...ARTIFACT_FIDELITIES] },
          coherence: { type: "string", enum: [...MODEL_COHERENCES] },
          coherence_basis: { type: "string", description: "Why, or where they do not." },
          regimes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                regime: { type: "string", description: "Where or for what the model is used." },
                adequacy: { type: "string", enum: [...MODEL_ADEQUACIES] },
                basis: { type: "string", description: "Why, with what it rests on linked." },
              },
              required: ["regime", "adequacy", "basis"],
            },
            description: "One entry for each regime the model is used in.",
          },
          comparison: {
            type: "string",
            description: "How it stands among its rivals. Required with headline superseded.",
          },
          headline: { type: "string", enum: [...MODEL_HEADLINES] },
          ...COMMON_JUDGMENT_PROPERTIES,
        },
        required: ["fidelity", "coherence", "coherence_basis", "regimes", "assessment", "reasoning_trace"],
      },
    },
  ];
}

export const MODEL_TOOL_NAMES = new Set(getModelToolDefinitions().map((t) => t.name));
export const OTHER_ARTIFACT_TOOL_NAMES = new Set(getOtherArtifactToolDefinitions().map((t) => t.name));

/** Who is calling: the artifact's own Steward, on its own node. */
export interface DocumentArtifactToolContext {
  claimId: string;
  subtype: Extract<ArtifactSubtype, "model" | "other">;
  model?: string | null;
  trigger?: string | null;
  context?: string | null;
}

function ok(message: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ success: true, message, ...extra });
}
function refuse(message: string): string {
  return JSON.stringify({ success: false, message });
}
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const optStr = (v: unknown): string | undefined => str(v) || undefined;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export async function executeDocumentArtifactTool(
  name: string,
  input: Record<string, unknown>,
  ctx: DocumentArtifactToolContext
): Promise<string | null> {
  const names = ctx.subtype === "model" ? MODEL_TOOL_NAMES : OTHER_ARTIFACT_TOOL_NAMES;
  if (!names.has(name)) return null;
  try {
    return await executeImpl(name, input, ctx);
  } catch (err) {
    if (err instanceof ZodError) return refuse(`Not recorded: ${err.issues.map((i) => i.message).join("; ")}.`);
    if (err instanceof KindError) return refuse(err.message);
    const refusal = mirroredRefusalForAgent(err) ?? refusalForCaller(err);
    if (refusal) return refuse(refusal);
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function executeImpl(name: string, input: Record<string, unknown>, ctx: DocumentArtifactToolContext): Promise<string> {
  const id = ctx.claimId;
  const usage = getUsageContext();
  switch (name) {
    case WRITE_DOCUMENT_TOOL: {
      if (!str(input.reasoning)) return refuse("Say what this revision changes and why.");
      const edits = Array.isArray(input.edits)
        ? (input.edits as unknown[]).map((e) => {
            const r = (e ?? {}) as Record<string, unknown>;
            return { old_text: typeof r.old_text === "string" ? r.old_text : "", new_text: typeof r.new_text === "string" ? r.new_text : "" };
          })
        : null;
      const { revision, embeds } = await writeArtifactDocument({
        claimId: id,
        body: typeof input.body === "string" ? input.body : null,
        edits: edits as DocumentEdit[] | null,
        createdBy: "artifact_steward",
      });
      return ok(
        `Wrote revision ${revision} of the document; it embeds ${embeds} node${embeds === 1 ? "" : "s"}. Log the change with log_stewardship_decision.`
      );
    }
    case "restate_artifact_spec": {
      if (!str(input.reasoning)) return refuse("Say why the new words state the same specification.");
      await restateOtherSpec({
        claimId: id,
        statement: optStr(input.statement) ?? null,
        notCovered: typeof input.not_covered === "string" ? input.not_covered : undefined,
        createdBy: "artifact_steward",
      });
      return ok("Restated the artifact's specification. Log the change with log_stewardship_decision.");
    }
    case OTHER_ASSESSMENT_TOOL: {
      const fidelity = str(input.fidelity) as ArtifactFidelity;
      const { id: assessmentId } = await recordOtherAssessment({
        claimId: id,
        fidelity,
        summary: optStr(input.assessment) ?? null,
        reasoningTrace: str(input.reasoning_trace),
        gaps: optStr(input.gaps) ?? null,
        confidence: num(input.confidence),
        marginalYield: num(input.marginal_yield),
        model: ctx.model ?? null,
        fundedByJobId: usage.jobId ?? null,
        trigger: ctx.trigger ?? null,
        triggerContext: ctx.context ?? null,
      });
      return ok(`Recorded the artifact's assessment: ${fidelity}.`, { assessment_id: assessmentId });
    }
    case "restate_model_spec": {
      if (!str(input.reasoning)) return refuse("Say why the new parts and words state the same model.");
      await restateModelSpec({
        claimId: id,
        spec: {
          phenomenon: str(input.phenomenon),
          orientation: str(input.orientation) as never,
          held_by: optStr(input.held_by) ?? null,
          not_covered: optStr(input.not_covered) ?? null,
        },
        statement: optStr(input.statement) ?? null,
        createdBy: "artifact_steward",
      });
      return ok("Restated the model's specification. Log the change with log_stewardship_decision.");
    }
    case "set_model_relation": {
      const otherId = str(input.other_model_id);
      const relation = str(input.relation) as ModelRelation;
      await setModelRelation({ modelId: id, otherModelId: otherId, relation, note: str(input.note), createdBy: "artifact_steward" });
      // The relation shows on both models' pages, and the other is not this
      // Steward's to write (§VII.4): its Steward is told, and says so if it
      // reads the two models differently.
      await postMessage({
        nodeId: otherId,
        trigger: "steward_note",
        sender: { kind: "steward", nodeId: id },
        body:
          `The Steward of model ${id} recorded that it ${RELATION_PHRASE[relation]} this model, which both models' pages show: ` +
          `"${str(input.note)}". If you read how the two stand differently, answer with your reasons.`,
      });
      return ok(
        `Recorded: this model ${RELATION_PHRASE[relation]} ${otherId}. Its Steward has been told, since both pages show it.`
      );
    }
    case "remove_model_relation": {
      const otherId = str(input.other_model_id);
      if (!str(input.reason)) return refuse("Say why the relation no longer holds.");
      await removeModelRelation({ modelId: id, otherModelId: otherId });
      await postMessage({
        nodeId: otherId,
        trigger: "steward_note",
        sender: { kind: "steward", nodeId: id },
        body: `The Steward of model ${id} took back the relation it had recorded to this model: "${str(input.reason)}".`,
      });
      return ok(`Took back the relation to ${otherId}. Its Steward has been told.`);
    }
    case MODEL_ASSESSMENT_TOOL: {
      const fidelity = str(input.fidelity) as ArtifactFidelity;
      const coherence = str(input.coherence) as ModelCoherence;
      const { id: assessmentId } = await recordModelAssessment({
        claimId: id,
        fidelity,
        coherence,
        coherenceBasis: str(input.coherence_basis),
        regimes: (Array.isArray(input.regimes) ? input.regimes : []) as ModelRegime[],
        comparison: optStr(input.comparison) ?? null,
        headline: (optStr(input.headline) as ModelHeadline | undefined) ?? null,
        summary: optStr(input.assessment) ?? null,
        reasoningTrace: str(input.reasoning_trace),
        gaps: optStr(input.gaps) ?? null,
        confidence: num(input.confidence),
        marginalYield: num(input.marginal_yield),
        model: ctx.model ?? null,
        fundedByJobId: usage.jobId ?? null,
        trigger: ctx.trigger ?? null,
        triggerContext: ctx.context ?? null,
      });
      return ok(`Recorded the model's assessment: ${fidelity}, ${coherence.replace(/_/g, " ")}.`, { assessment_id: assessmentId });
    }
    default:
      return refuse(`Unknown tool ${name}.`);
  }
}
