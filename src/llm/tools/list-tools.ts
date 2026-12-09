/**
 * The tools of a list's Steward (constitution §II.6, #845): keep the
 * specification clear, put entries on the list and take them off, and judge
 * the list's fidelity. Each acts on the run's own node and takes no node id
 * for the list, so a Steward cannot write to another node's list (Part
 * VIII, "Working Together").
 *
 * artifact-service.ts holds the invariants; these tools turn a model's call
 * into a service call and a refusal into a message it can act on.
 * `executeListTool` returns null for a name it does not own.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { ZodError } from "zod";
import { refusalForCaller } from "../../db/clearance.js";
import { rawQuery } from "../../db/client.js";
import {
  recordListAssessment,
  removeListEntry,
  restateListSpec,
  writeListEntry,
  type ListFieldValue,
} from "../../services/artifact-service.js";
import { mergedAliasRefusal } from "../../services/claim-alias-service.js";
import { mirroredRefusalForAgent } from "../../services/mirrored-node-service.js";
import { KindError } from "../../services/node-kind.js";
import { ARTIFACT_FIDELITIES, type ArtifactFidelity, type LeftOut } from "../../schemas/kinds.js";
import { getUsageContext } from "../usage-context.js";
import { MARGINAL_YIELD_DESCRIPTION } from "./judgment-fields.js";

type Tool = Anthropic.Tool;

export const LIST_ASSESSMENT_TOOL = "update_list_assessment";

const SPEC_PROPERTIES = {
  purpose: {
    type: "string",
    description: "What the list is for: the question a reader brings to it, in a sentence.",
  },
  inclusion: {
    type: "string",
    description:
      "What qualifies an entry, stated so that an entry can be checked against it and the same test " +
      "applies whichever way an entry points.",
  },
  exclusion: { type: "string", description: "What is ruled out even where it would otherwise qualify. Omit when nothing is." },
  ordering: {
    type: "string",
    description: "The stated basis of the order (date, size, importance by a named measure), never which way an entry points.",
  },
  entry_description: {
    type: "string",
    description: "What an entry is: a node of the graph, or a thing such as an event, a person or a dataset. Omit where the inclusion says it.",
  },
  entry_fields: {
    type: "array",
    items: { type: "string" },
    description: "The fields every entry carries, which the list shows as columns (\"years\", \"subtype\", \"estimated deaths\"). Omit for none.",
  },
} as const;

export function getListToolDefinitions(): Tool[] {
  return [
    {
      name: "restate_list_spec",
      description:
        "Write this list's specification out in its parts, or restate it in clearer words, keeping its criteria (§II.6). " +
        "A list proposed without its parts has its words alone: write the purpose and criteria those words commit to, " +
        "no more. The specification is the list's identity: if the criteria themselves should change, that is " +
        "another list; say so with escalate_to_curator rather than change them here.",
      input_schema: {
        type: "object",
        properties: {
          ...SPEC_PROPERTIES,
          statement: {
            type: "string",
            description:
              "Optional: the specification's words restated, what the list is for and what it covers. Omit to keep them as they are.",
          },
          reasoning: { type: "string", description: "Why these parts and words state the same criteria, or state them better." },
        },
        required: ["purpose", "inclusion", "reasoning"],
      },
    },
    {
      name: "write_list_entry",
      description:
        "Put an entry on this list, or change one (give entry_id). An entry is a node of the graph (node_id), " +
        "or a thing the graph holds no node for, named, with a body where it needs one; on what should be a " +
        "node instead, see §II.6. Either carries the list's fields. The note says, against the criteria, why " +
        "it qualifies. Returns the entry's id. On a change, what you give replaces what the entry had and the " +
        "rest is kept.",
      input_schema: {
        type: "object",
        properties: {
          entry_id: { type: "string", description: "The entry to change. Omit to add one." },
          node_id: { type: "string", description: "The node the entry is, found with match_claim or search_claims." },
          name: { type: "string", description: "What the entry is called, where it is not a node." },
          body: {
            type: "string",
            description:
              "Markdown, where the entry needs more than its name and fields. Embeds nodes as a saved page does: " +
              "[claim:<uuid>] inline, {{node <uuid>}} on a line of its own; each is shown with its judgment.",
          },
          fields: {
            type: "object",
            description: "Values for the list's fields, by name: text or numbers. A field the specification does not name is refused.",
            additionalProperties: { type: ["string", "number", "boolean", "null"] },
          },
          note: { type: "string", description: "Why it meets the criteria, in a sentence a reader can check." },
        },
        required: ["note"],
      },
    },
    {
      name: "remove_list_entry",
      description:
        "Take an entry off this list. Say why in reason; when it was considered and does not qualify, " +
        "name it in left_out on your next update_list_assessment too, so the reader sees it.",
      input_schema: {
        type: "object",
        properties: {
          entry_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["entry_id", "reason"],
      },
    },
    {
      name: LIST_ASSESSMENT_TOOL,
      description:
        "Record this list's judgment: how far it can be relied on under its specification (§II.6). " +
        "fidelity is one of: faithful (every entry meets the criteria and is presented accurately, " +
        "everything known that meets them is on it or accounted for in left_out, and the " +
        "order and notes present the entries fairly); incomplete (qualifying entries are known to be " +
        "missing: say which in gaps); misleading (the selection, order or framing would lead a reader " +
        "to a conclusion the entries do not support, and you cannot yet repair it); ill_specified (the " +
        "criteria cannot be checked against, or quietly assert something contested). Also records the " +
        "order the entries are shown in and what was considered and left out, each with why.",
      input_schema: {
        type: "object",
        properties: {
          fidelity: { type: "string", enum: [...ARTIFACT_FIDELITIES] },
          assessment: {
            type: "string",
            description:
              "Reader-facing, shown first on the list's page: how faithful the list is and what a reader " +
              "should know before relying on it. Link nodes as [[claim:<uuid>|phrase]].",
          },
          reasoning_trace: { type: "string", description: "The audit record: how you searched, what you checked each entry against, what you left out and why." },
          gaps: { type: "string", description: "What you know is missing: qualifying entries not yet on the list, searches you could not make. Required when incomplete." },
          entry_order: {
            type: "array",
            items: { type: "string" },
            description: "Entry ids in the order the list shows them, by the stated ordering. Entries you leave out of this follow, in the order they joined.",
          },
          left_out: {
            type: "array",
            items: {
              type: "object",
              properties: { node_id: { type: "string" }, name: { type: "string" }, reason: { type: "string" } },
              required: ["reason"],
            },
            description: "What you considered and did not put on the list, a node (node_id) or a thing named (name), each with why, against the criteria.",
          },
          confidence: { type: "number", description: "How sure you are of the fidelity, 0..1." },
          marginal_yield: { type: "number", description: MARGINAL_YIELD_DESCRIPTION },
        },
        required: ["fidelity", "assessment", "reasoning_trace"],
      },
    },
  ];
}

export const LIST_TOOL_NAMES = new Set(getListToolDefinitions().map((t) => t.name));

/** Who is calling: the list's own Steward, on its own node. */
export interface ListToolContext {
  claimId: string;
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

export async function executeListTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ListToolContext
): Promise<string | null> {
  if (!LIST_TOOL_NAMES.has(name)) return null;
  try {
    return await executeListToolImpl(name, input, ctx);
  } catch (err) {
    if (err instanceof ZodError) return refuse(`Not recorded: ${err.issues.map((i) => i.message).join("; ")}.`);
    if (err instanceof KindError) return refuse(err.message);
    const refusal = mirroredRefusalForAgent(err) ?? refusalForCaller(err);
    if (refusal) return refuse(refusal);
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function executeListToolImpl(name: string, input: Record<string, unknown>, ctx: ListToolContext): Promise<string> {
  const listId = ctx.claimId;
  switch (name) {
    case "restate_list_spec": {
      if (!str(input.reasoning)) return refuse("Say why the new words state the same criteria.");
      await restateListSpec({
        claimId: listId,
        spec: {
          purpose: str(input.purpose),
          inclusion: str(input.inclusion),
          exclusion: optStr(input.exclusion) ?? null,
          ordering: optStr(input.ordering) ?? null,
          entry_description: optStr(input.entry_description) ?? null,
          ...(Array.isArray(input.entry_fields) ? { entry_fields: input.entry_fields.map(String) } : {}),
        },
        statement: optStr(input.statement) ?? null,
        createdBy: "artifact_steward",
      });
      return ok("Restated the list's specification. Log the change with log_stewardship_decision.");
    }
    case "write_list_entry": {
      const nodeId = optStr(input.node_id);
      if (nodeId) {
        const [node] = await rawQuery<{ state: string }>(`SELECT state FROM claims WHERE id::text = $1`, [nodeId]);
        if (!node || node.state !== "active") {
          return refuse((await mergedAliasRefusal(nodeId))?.message ?? `No active node ${nodeId}.`);
        }
      }
      const given = (k: string) => Object.prototype.hasOwnProperty.call(input, k);
      const fields = input.fields;
      if (given("fields") && fields !== null && (typeof fields !== "object" || Array.isArray(fields))) {
        return refuse("fields is an object of values by field name.");
      }
      const { id } = await writeListEntry({
        artifactId: listId,
        entryId: optStr(input.entry_id) ?? null,
        ...(given("node_id") ? { nodeId: nodeId ?? null } : {}),
        ...(given("name") ? { name: typeof input.name === "string" ? input.name : null } : {}),
        ...(given("body") ? { body: typeof input.body === "string" ? input.body : null } : {}),
        ...(given("fields") ? { fields: (fields ?? {}) as Record<string, ListFieldValue> } : {}),
        ...(given("note") ? { note: str(input.note) } : {}),
        createdBy: "artifact_steward",
      });
      return ok(input.entry_id ? `Changed entry ${id}.` : `Entry ${id} is on the list.`, { entry_id: id });
    }
    case "remove_list_entry": {
      const entryId = str(input.entry_id);
      if (!str(input.reason)) return refuse("Say why the entry comes off the list.");
      const removed = await removeListEntry({ artifactId: listId, entryId, createdBy: "artifact_steward" });
      return removed
        ? ok(`Took entry ${entryId} off the list. Name it in left_out on your next ${LIST_ASSESSMENT_TOOL} if a reader should see why.`)
        : refuse(`${entryId} is not an entry of this list.`);
    }
    case LIST_ASSESSMENT_TOOL: {
      const fidelity = str(input.fidelity) as ArtifactFidelity;
      const usage = getUsageContext();
      const { id } = await recordListAssessment({
        claimId: listId,
        fidelity,
        summary: optStr(input.assessment) ?? null,
        reasoningTrace: str(input.reasoning_trace),
        gaps: optStr(input.gaps) ?? null,
        entryOrder: Array.isArray(input.entry_order) ? input.entry_order.map(String) : [],
        leftOut: (Array.isArray(input.left_out) ? input.left_out : []) as LeftOut,
        confidence: num(input.confidence),
        marginalYield: num(input.marginal_yield),
        model: ctx.model ?? null,
        fundedByJobId: usage.jobId ?? null,
        trigger: ctx.trigger ?? null,
        triggerContext: ctx.context ?? null,
      });
      return ok(`Recorded the list's assessment: ${fidelity}.`, { assessment_id: id });
    }
    default:
      return refuse(`Unknown list tool ${name}.`);
  }
}
