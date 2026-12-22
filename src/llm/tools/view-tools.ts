/**
 * The tools of a view's Steward (constitution §II.6, "Views", #1807). Each
 * acts on the run's own node and takes no node id for the view, so a
 * Steward cannot write to another node's artifact (Part VII, "Working
 * Together").
 *
 * write_view writes the schema and the content; restate_view_spec keeps the
 * specification's words; update_artifact_assessment records the judgment,
 * as it does for an artifact of another kind. view-service.ts holds the
 * invariants, and its refusals name the paths that failed, so that a call
 * can be mended in one go.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { refusalForCaller } from "../../db/clearance.js";
import { ARTIFACT_FIDELITIES, type ArtifactFidelity } from "../../schemas/kinds.js";
import {
  KEYWORDS,
  NODE_KEYWORD,
  NODE_REF_KEY,
  VIEW_SCHEMA_MAX_CHARS,
  type ContentEdit,
  type Json,
} from "../../schemas/view-schema.js";
import { mirroredRefusalForAgent } from "../../services/mirrored-node-service.js";
import { KindError } from "../../services/node-kind.js";
import { recordViewAssessment, restateViewSpec, writeView } from "../../services/view-service.js";
import { getUsageContext } from "../usage-context.js";
import { COMMON_JUDGMENT_PROPERTIES, OTHER_ASSESSMENT_TOOL } from "./document-artifact-tools.js";

type Tool = Anthropic.Tool;

export const WRITE_VIEW_TOOL = "write_view";
export const RESTATE_VIEW_TOOL = "restate_view_spec";

/** How a view's schema is written, for every tool that takes one. */
export const VIEW_SCHEMA_WORDS =
  `JSON Schema 2020-12, in these keywords: ${KEYWORDS.join(", ")}. Another keyword is refused, since nothing would check it ` +
  `($ref names "#" or "#/$defs/<name>"; format is date, date-time, uri or uuid). At most ${VIEW_SCHEMA_MAX_CHARS} characters, ` +
  `because a reviewer reads a proposed one whole. "${NODE_KEYWORD}": true marks a place that holds a node of the graph, and ` +
  `"${NODE_KEYWORD}": ["claim"] one that holds a node of the kinds named; only annotations stand beside it. A place that may ` +
  `hold no node is {"anyOf": [{"${NODE_KEYWORD}": true}, {"type": "null"}]}.`;

export function getViewToolDefinitions(): Tool[] {
  return [
    {
      name: WRITE_VIEW_TOOL,
      description:
        "Write this view's schema, its content, or both. Content is checked against the schema that will hold it, and nothing is " +
        "written unless it matches; the refusal names each path that does not. A schema that differs from the current one makes a " +
        "new version: the content as it stands goes with it unless you give other content or edits, and must match it. The version " +
        "it replaces goes on being served to programs that ask for it, with its last content and its nodes' judgments as they stood, " +
        "marked as superseded with your schema_reason. In the content, a node is " +
        `{"${NODE_REF_KEY}": "<uuid>"}, at a place the schema marks for one. Whoever reads the view is given there the node's words, ` +
        "address, kind, state and judgment as the graph holds them at that moment (status, credence, estimate, unit, standing, " +
        "fidelity), so none of these is copied into the content. Every node the content holds is one the view draws on: its change " +
        "reaches you.",
      input_schema: {
        type: "object",
        properties: {
          json_schema: { type: "object", additionalProperties: true, description: `Optional: the schema. ${VIEW_SCHEMA_WORDS}` },
          schema_reason: {
            type: "string",
            description: "Required when the schema replaces another: why, for the people whose program reads the earlier one.",
          },
          content: { description: "Optional: the whole content, as JSON that matches the schema. Not with edits." },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: 'A JSON Pointer into the content, such as "/states/AR/status"; "/rows/-" adds to the end of a list.' },
                value: { description: "What to set there." },
                remove: { type: "boolean", description: "true to remove what is there instead." },
              },
              required: ["path"],
            },
            description: "Optional: changes to the content as it stands, applied in order. Not with content.",
          },
          reasoning: { type: "string", description: "What this write changes and why, for the decision trail." },
        },
        required: ["reasoning"],
      },
    },
    {
      name: RESTATE_VIEW_TOOL,
      description: "Restate this view's specification in clearer words. The words replace the ones it has; its schema and content are not touched.",
      input_schema: {
        type: "object",
        properties: {
          statement: { type: "string", description: "The specification: what the view is for and what it covers." },
          reasoning: { type: "string", description: "What was unclear, and why these words say the same thing." },
        },
        required: ["statement", "reasoning"],
      },
    },
    {
      name: OTHER_ASSESSMENT_TOOL,
      description:
        "Record this view's judgment: how far it can be relied on (§II.6). fidelity: faithful; incomplete (say what is missing in " +
        "gaps); misleading (its selection, its framing or its form would mislead and you cannot yet repair it); ill_specified (its " +
        "specification does not say what belongs in it, and you cannot restate it so that it does). With no content yet it can be " +
        "judged only ill_specified. Programs that read the view are given the fidelity beside the content.",
      input_schema: {
        type: "object",
        properties: { fidelity: { type: "string", enum: [...ARTIFACT_FIDELITIES] }, ...COMMON_JUDGMENT_PROPERTIES },
        required: ["fidelity", "assessment", "reasoning_trace"],
      },
    },
  ];
}

export const VIEW_TOOL_NAMES = new Set(getViewToolDefinitions().map((t) => t.name));

/** Who is calling: the view's own Steward, on its own node. */
export interface ViewToolContext {
  claimId: string;
  model?: string | null;
  trigger?: string | null;
  context?: string | null;
}

const ok = (message: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ success: true, message, ...extra });
const refuse = (message: string): string => JSON.stringify({ success: false, message });
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** JSON a model sent as text, where it did: some send an object's text in a field that names no type. */
function json(v: unknown): unknown {
  if (typeof v !== "string" || !/^\s*[[{]/.test(v)) return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Run one of the view's tools; null for a name that is not one of them. */
export async function executeViewTool(name: string, input: Record<string, unknown>, ctx: ViewToolContext): Promise<string | null> {
  if (!VIEW_TOOL_NAMES.has(name)) return null;
  try {
    return await executeImpl(name, input, ctx);
  } catch (err) {
    if (err instanceof KindError) return refuse(err.message);
    const refusal = mirroredRefusalForAgent(err) ?? refusalForCaller(err);
    if (refusal) return refuse(refusal);
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function executeImpl(name: string, input: Record<string, unknown>, ctx: ViewToolContext): Promise<string> {
  switch (name) {
    case WRITE_VIEW_TOOL: {
      if (!str(input.reasoning)) return refuse("Say what this write changes and why.");
      const edits = json(input.edits);
      const wrote = await writeView({
        claimId: ctx.claimId,
        schema: json(input.json_schema),
        schemaReason: str(input.schema_reason),
        ...(input.content !== undefined ? { content: json(input.content) as Json } : {}),
        edits: Array.isArray(edits)
          ? edits.map((e) => {
              const edit = (e ?? {}) as ContentEdit;
              return { ...edit, ...(edit.value !== undefined ? { value: json(edit.value) as Json } : {}) };
            })
          : null,
        createdBy: "artifact_steward",
      });
      return ok(
        (wrote.revision === 0
          ? `Wrote schema version ${wrote.version}, which has no content yet.`
          : `Schema version ${wrote.version}, content revision ${wrote.revision}: it matches, and holds ${wrote.nodes} ` +
            `node${wrote.nodes === 1 ? "" : "s"}.`) +
          (wrote.superseded ? ` Version ${wrote.superseded} is superseded and still served to programs that ask for it.` : "") +
          " Log the change with log_stewardship_decision.",
        { schema_version: wrote.version, revision: wrote.revision }
      );
    }
    case RESTATE_VIEW_TOOL: {
      if (!str(input.reasoning)) return refuse("Say what was unclear, and why these words say the same thing.");
      await restateViewSpec({ claimId: ctx.claimId, statement: str(input.statement), createdBy: "artifact_steward" });
      return ok("Restated the specification. Log why with log_stewardship_decision.");
    }
    default: {
      const fidelity = str(input.fidelity) as ArtifactFidelity;
      const { id } = await recordViewAssessment({
        claimId: ctx.claimId,
        fidelity,
        summary: str(input.assessment) || null,
        reasoningTrace: str(input.reasoning_trace),
        gaps: str(input.gaps) || null,
        confidence: num(input.confidence),
        marginalYield: num(input.marginal_yield),
        model: ctx.model ?? null,
        fundedByJobId: getUsageContext().jobId ?? null,
        trigger: ctx.trigger ?? null,
        triggerContext: ctx.context ?? null,
      });
      return ok(`Recorded the view's assessment: ${fidelity}.`, { assessment_id: id });
    }
  }
}
