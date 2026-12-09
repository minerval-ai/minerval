/**
 * The tools of the Steward of an artifact that keeps a document
 * (constitution §II.6): a model (#488) and an artifact of no recurring kind
 * (#1324). Each acts on the run's own node and takes no node id for the
 * artifact, so a Steward cannot write to another node's artifact (Part VII,
 * "Working Together").
 *
 * Both keep a document with write_artifact_document. A model's Steward also
 * keeps its gears (write_model_component), its relations to other models
 * (set_model_relation), and a judgment with more parts than the fidelity
 * every artifact has (update_model_assessment).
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
import { rawQuery } from "../../db/client.js";
import { mergedAliasRefusal } from "../../services/claim-alias-service.js";
import {
  recordOtherAssessment,
  restateOtherSpec,
  writeArtifactDocument,
  type DocumentEdit,
} from "../../services/artifact-document-service.js";
import { mirroredRefusalForAgent } from "../../services/mirrored-node-service.js";
import {
  recordModelAssessment,
  removeModelComponent,
  removeModelRelation,
  restateModelSpec,
  setModelRelation,
  writeModelComponent,
} from "../../services/model-service.js";
import { KindError } from "../../services/node-kind.js";
import { postMessage } from "../../services/inbox-service.js";
import { PAGE_MAX_BODY_CHARS, PAGE_MAX_DECOMPOSITIONS, PAGE_MAX_NODES } from "../../services/page-service.js";
import {
  ARTIFACT_FIDELITIES,
  MODEL_ADEQUACIES,
  MODEL_COHERENCES,
  MODEL_COMPONENT_ROLES,
  MODEL_HEADLINES,
  MODEL_ORIENTATIONS,
  MODEL_RELATIONS,
  type ArtifactFidelity,
  type ArtifactSubtype,
  type ModelCoherence,
  type ModelComponentRole,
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
  "faithful (accurate to what it presents and to the nodes it draws on, complete for its specification, current, " +
  "and fair in what it selects and how it presents it); incomplete (something its specification covers is missing: " +
  "say what in gaps); misleading (its selection, order or framing would lead a reader to a conclusion what it draws " +
  "on does not support, and you cannot yet repair it); ill_specified (its specification cannot be checked against, " +
  "or quietly asserts something contested)";

function writeDocumentDefinition(noun: "model" | "artifact"): Tool {
  const what =
    noun === "model"
      ? "the model's description: its gears and how they fit together, as those who hold it would recognise it"
      : "the artifact's content, whatever its specification asks for";
  return {
    name: WRITE_DOCUMENT_TOOL,
    description:
      `Write this ${noun}'s document: ${what}. Markdown, with the embeds a saved page uses: ` +
      "[claim:<uuid>] inline, and on a line of its own {{node <uuid>}}, {{nodes <uuid> <uuid> ...}} or " +
      "{{decomposition <uuid>}}. Each embedded node is shown to the reader as the graph holds it when they read, " +
      "so write no verdict of your own beside it; link a node you discuss as [[claim:<uuid>|phrase]]. Every node the " +
      `document embeds becomes one the ${noun} draws on, and its change reaches you. At most ${PAGE_MAX_NODES} distinct ` +
      `nodes and ${PAGE_MAX_DECOMPOSITIONS} decompositions, ${PAGE_MAX_BODY_CHARS} characters, as a page; no artifact ` +
      "embeds itself or another artifact. Give the whole body, or edits to the body as it stands (each old_text " +
      "found exactly once); nothing is written if an edit cannot be applied. Everything here is yours: material a " +
      "proposer gave reached you as a message, a source to read, and none of it is in the document unless you write it.",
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
    description:
      "Reader-facing, shown first on the page: how far the artifact can be relied on and what a reader should know " +
      "before relying on it. Link nodes as [[claim:<uuid>|phrase]].",
  },
  reasoning_trace: {
    type: "string",
    description: "The audit record: what you read, what you checked the document against, what you left out and why.",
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
        "Restate this artifact's specification in clearer words, keeping what it is for and what it covers (§II.6), " +
        "and say what it does not cover. The specification is the artifact's identity: another purpose or another " +
        "scope is another artifact; say so with escalate_to_curator rather than change it here.",
      input_schema: {
        type: "object",
        properties: {
          statement: {
            type: "string",
            description: "The specification's words restated: what the artifact is for and what it covers. Omit to keep them.",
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
        "Record this artifact's judgment: how far it can be relied on under its specification (§II.6). fidelity is one of: " +
        `${FIDELITY_WORDS}. An artifact with no document yet can be judged only ill_specified, with why.`,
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
        "Write this model's specification out in its parts, or restate it in clearer words, for the same model (§II.6). " +
        "A model proposed without its parts has its words alone: write the parts those words commit to, no more. " +
        "The orientation is set once: a model of how something was designed to work and one of how it does work are " +
        "two models. Another phenomenon, or another set of gears, is another model; say so with escalate_to_curator.",
      input_schema: {
        type: "object",
        properties: {
          phenomenon: { type: "string", description: "What the model accounts for: the phenomenon, system or behaviour, in a sentence." },
          orientation: {
            type: "string",
            enum: [...MODEL_ORIENTATIONS],
            description: "descriptive: how the thing works. prescriptive: how it was designed or is meant to work.",
          },
          held_by: {
            type: "string",
            description:
              "Whose model it is, where it is held by some and not others: a school, a field, a tradition, an institution, " +
              "named as they would name themselves. Never a private person (§II.8). Omit where it is everyone's.",
          },
          not_covered: { type: "string", description: "What the model does not account for, where a reader might expect it to." },
          statement: {
            type: "string",
            description: "Optional: the specification's words restated, naming the model and what it accounts for. Omit to keep them.",
          },
          reasoning: { type: "string", description: "Why these parts and words state the same model, or state it better." },
        },
        required: ["phenomenon", "orientation", "reasoning"],
      },
    },
    writeDocumentDefinition("model"),
    {
      name: "write_model_component",
      description:
        "Record a node as one of this model's gears, or change the part it plays. A gear is a claim, or a quantity " +
        "where the gear is a value; find it with match_claim, or propose it there worded to stand on its own " +
        "(§III.1), since its words are all its own Steward will have. The node keeps its own Steward and its own " +
        "assessment: what you record is the model's, the role and what the model needs of the node. Roles: " +
        "mechanism (a causal or structural part the model posits), assumption (what the model takes as given), " +
        "prediction (what the model implies that could be checked), scope_condition (where the model is meant to apply). " +
        "Changing what is recorded for a node already a component replaces it.",
      input_schema: {
        type: "object",
        properties: {
          node_id: { type: "string", description: "The claim or quantity." },
          role: { type: "string", enum: [...MODEL_COMPONENT_ROLES] },
          statement: {
            type: "string",
            description: "What the model needs of this node: the part it plays here, in a sentence a holder of the model would accept.",
          },
          position: { type: "integer", description: "Where it is shown among the components. Omit to put a new one last." },
        },
        required: ["node_id", "role", "statement"],
      },
    },
    {
      name: "remove_model_component",
      description: "Take a node out of this model's components. Say why in reason.",
      input_schema: {
        type: "object",
        properties: { node_id: { type: "string" }, reason: { type: "string" } },
        required: ["node_id", "reason"],
      },
    },
    {
      name: "set_model_relation",
      description:
        "Record how this model stands to another model the graph holds: rival (they account for the same phenomenon " +
        "with different gears; recorded once, read from both sides), refines (this model is the other with more " +
        "detail or a correction), special_case_of (this model is the other under a narrower scope condition), " +
        "variant_of (this model shares the other's core and differs in a part). Recording again for the same other " +
        "model replaces the relation. Find the other with search_claims; where the graph does not hold it, propose it " +
        "with propose_artifact.",
      input_schema: {
        type: "object",
        properties: {
          other_model_id: { type: "string" },
          relation: { type: "string", enum: [...MODEL_RELATIONS] },
          note: { type: "string", description: "How the two differ in their gears: what one posits that the other does not." },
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
        "Record this model's judgment (§II.6). fidelity says whether the description is faithful to the model as " +
        `those who hold it hold it, neither weaker nor stronger: ${FIDELITY_WORDS}; a model with no description yet ` +
        "cannot be judged faithful. coherence says whether its gears fit together as held: " +
        "coherent; strained (they fit only with an assumption the model does not state, or pull against each other " +
        "somewhere); incoherent_as_held (two of them cannot both hold). regimes says how well the model does in each " +
        "regime or on each question it is used for: reliable, useful_approximation (wrong in its details and good " +
        "enough for the use), contested (informed judges disagree on the evidence), poor, untested. comparison says " +
        "how it stands among its rivals. headline is optional: the adequacy of the one regime that dominates how the " +
        "model is used, or superseded where another model does what this one does and better; omit it where neither " +
        "is honest. None of this is a verdict on any component: each keeps its own assessment.",
      input_schema: {
        type: "object",
        properties: {
          fidelity: { type: "string", enum: [...ARTIFACT_FIDELITIES] },
          coherence: { type: "string", enum: [...MODEL_COHERENCES] },
          coherence_basis: { type: "string", description: "Why the gears fit together as you judged, or where they do not." },
          regimes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                regime: { type: "string", description: "Where or for what the model is used, named as its users name it." },
                adequacy: { type: "string", enum: [...MODEL_ADEQUACIES] },
                basis: { type: "string", description: "Why, with the predictions and evidence it rests on linked." },
              },
              required: ["regime", "adequacy", "basis"],
            },
            description: "One entry for each regime the model is used in. Empty only where you cannot yet name one, with why in reasoning_trace.",
          },
          comparison: {
            type: "string",
            description: "How the model stands among its rivals: where it does better, where worse, and on what evidence. Required with headline superseded.",
          },
          headline: { type: "string", enum: [...MODEL_HEADLINES], description: "Optional; see above." },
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

async function activeNodeRefusal(nodeId: string): Promise<string | null> {
  const [node] = await rawQuery<{ state: string }>(`SELECT state FROM claims WHERE id::text = $1`, [nodeId]);
  if (node && node.state === "active") return null;
  return (await mergedAliasRefusal(nodeId))?.message ?? `No active node ${nodeId}.`;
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
    case "write_model_component": {
      const nodeId = str(input.node_id);
      const missing = await activeNodeRefusal(nodeId);
      if (missing) return refuse(missing);
      const position = typeof input.position === "number" && Number.isInteger(input.position) ? input.position : null;
      await writeModelComponent({
        modelId: id,
        nodeId,
        role: str(input.role) as ModelComponentRole,
        statement: str(input.statement),
        position,
        createdBy: "artifact_steward",
      });
      return ok(`Node ${nodeId} is a component of the model, as a ${str(input.role).replace(/_/g, " ")}.`);
    }
    case "remove_model_component": {
      const nodeId = str(input.node_id);
      if (!str(input.reason)) return refuse("Say why the node is no longer one of the model's gears.");
      await removeModelComponent({ modelId: id, nodeId, createdBy: "artifact_steward" });
      return ok(`Took node ${nodeId} out of the model's components.`);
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
