/**
 * Graph reads for agents: the shared free-read toolset.
 *
 * These are the reads any agent reasoning ABOUT the graph needs: find claims,
 * open one in full, walk down into what it rests on, walk up into what rests
 * on it, and open one of its arguments (#541). They cost no LLM tokens of
 * their own and touch no money, so every agent gets the same five
 * regardless of what else it is allowed to do.
 *
 * The reads themselves are defined once and served to outside callers over
 * MCP too: get_claim in services/claim-view-service.ts (#774), and
 * search_claims, get_decomposition and get_dependents in
 * services/graph-read-service.ts (#726). The mandate agents once hand-rolled
 * a weaker search than MCP's, and later the agents' search lacked MCP's
 * filters while MCP's lacked contestation, because the two were separate
 * code. This module only adapts them to an agent's tool loop.
 */
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import {
  CLAIM_VIEW_DESCRIPTION,
  CLAIM_VIEW_LAYERS_DESCRIPTION,
  CLAIM_VIEW_INCLUDE_DESCRIPTION,
  CLAIM_VIEW_INCLUDES,
  DEFAULT_DEPENDENTS_PAGE,
  MAX_DEPENDENTS_PAGE,
  getClaimView,
} from "../../services/claim-view-service.js";
import { graphReadDefinitions, runGraphRead } from "../../services/graph-read-service.js";
import {
  ARGUMENT_VIEW_DESCRIPTION,
  ARGUMENT_VIEW_INCLUDE_DESCRIPTION,
  ARGUMENT_VIEW_INCLUDES,
  DEFAULT_INSTANCES_PAGE,
  MAX_INSTANCES_PAGE,
  getArgumentView,
} from "../../services/argument-view-service.js";
import { describeIdShape, isMalformedIdError } from "../seen-ids.js";
import { repairRead, type IdTarget } from "./id-repair.js";
import { overlaid } from "../../services/overlay-service.js";
import { annotateOpenActions } from "../../services/open-actions-service.js";
import { listCommonNotes, staleness } from "../../services/common-notes-service.js";
import { noteOut } from "./common-notes-tools.js";

export const GRAPH_READ_TOOL_NAMES = [
  "search_claims",
  "get_claim",
  "get_decomposition",
  "get_dependents",
  "get_argument",
] as const;

/**
 * The one `get_claim` (#774). Every agent that reads a node carries this
 * definition, and MCP registers the same description and sections, so a
 * skill that says `get_claim` means the same payload to every reader.
 */
export function getClaimToolDefinition(): Tool {
  return {
    name: "get_claim",
    description: CLAIM_VIEW_DESCRIPTION + (overlaid() ? CLAIM_VIEW_LAYERS_DESCRIPTION : "") + ID_REPAIR_NOTE,
    input_schema: {
      type: "object" as const,
      properties: {
        claim_id: { type: "string" },
        include: {
          type: "array",
          items: { type: "string", enum: [...CLAIM_VIEW_INCLUDES] },
          description: CLAIM_VIEW_INCLUDE_DESCRIPTION,
        },
        dependents_limit: {
          type: "number",
          description: `With include "dependents": how many, ${DEFAULT_DEPENDENTS_PAGE} by default, ${MAX_DEPENDENTS_PAGE} at most.`,
        },
        dependents_offset: {
          type: "number",
          description: `With include "dependents": how many to skip, for the next page.`,
        },
      },
      required: ["claim_id"],
    },
  };
}

/** The one `get_argument` (#541), shared with MCP as get_claim is. */
export function getArgumentToolDefinition(): Tool {
  return {
    name: "get_argument",
    description: ARGUMENT_VIEW_DESCRIPTION + ID_REPAIR_NOTE,
    input_schema: {
      type: "object" as const,
      properties: {
        argument_id: { type: "string" },
        include: {
          type: "array",
          items: { type: "string", enum: [...ARGUMENT_VIEW_INCLUDES] },
          description: ARGUMENT_VIEW_INCLUDE_DESCRIPTION,
        },
        instances_limit: {
          type: "number",
          description: `With include "instances": how many, ${DEFAULT_INSTANCES_PAGE} by default, ${MAX_INSTANCES_PAGE} at most.`,
        },
        instances_offset: { type: "number", description: `With include "instances": how many to skip.` },
      },
      required: ["argument_id"],
    },
  };
}

/**
 * What a read answers when no node has the id it was given (#884). A model
 * that retypes a uuid can splice two ids into one that names nothing; told
 * only "claim not found", it has filed the miss as a fault in the graph. The
 * text says what happened and what to do, and `code` lets the read repair
 * (id-repair.ts) and the run's record of ids (seen-ids.ts) tell a miss from
 * any other result without reading prose.
 */
export const CLAIM_READ_MISS_CODES = ["CLAIM_NOT_FOUND", "INVALID_CLAIM_ID"] as const;
export type ClaimReadMissCode = (typeof CLAIM_READ_MISS_CODES)[number];
const ARGUMENT_READ_MISS_CODES = ["ARGUMENT_NOT_FOUND", "INVALID_ARGUMENT_ID"] as const;
type ReadMissCode = ClaimReadMissCode | (typeof ARGUMENT_READ_MISS_CODES)[number];
const READ_MISS_CODES: readonly string[] = [...CLAIM_READ_MISS_CODES, ...ARGUMENT_READ_MISS_CODES];

export function claimNotFoundError(claimId: unknown): { code: ClaimReadMissCode; error: string } {
  return {
    code: "CLAIM_NOT_FOUND",
    error:
      `No node has the id ${JSON.stringify(claimId ?? "")}. Nothing is missing from the graph: ` +
      `this id names no claim, quantity or question, which is what a retyped or shortened id ` +
      `looks like. Copy the id exactly from a tool result (a search hit, another node's view) ` +
      `and read again.`,
  };
}

function invalidClaimIdError(claimId: unknown): { code: ClaimReadMissCode; error: string } {
  const shape = describeIdShape(claimId);
  return {
    code: "INVALID_CLAIM_ID",
    error:
      `claim_id ${JSON.stringify(claimId ?? "")} is not a node's id: ${shape ?? "it is not a uuid"}. ` +
      `Nothing is missing from the graph: this is what a retyped id looks like. Copy the id exactly ` +
      `from a tool result and read again.`,
  };
}

function argumentMissError(argumentId: unknown, malformed: boolean): { code: ReadMissCode; error: string } {
  return malformed
    ? {
        code: "INVALID_ARGUMENT_ID",
        error:
          `argument_id ${JSON.stringify(argumentId ?? "")} is not an argument's id: ` +
          `${describeIdShape(argumentId) ?? "it is not a uuid"}. Copy it exactly from a get_claim ` +
          `result (include "arguments") and read again.`,
      }
    : {
        code: "ARGUMENT_NOT_FOUND",
        error:
          `No argument has the id ${JSON.stringify(argumentId ?? "")}. Copy it exactly from a get_claim ` +
          `result (include "arguments") and read again.`,
      };
}

/** The miss a read's JSON result carries, or null when it is anything else. */
function readMiss(result: string | null): ReadMissCode | null {
  if (!result) return null;
  try {
    const code = (JSON.parse(result) as { code?: unknown } | null)?.code;
    return typeof code === "string" && READ_MISS_CODES.includes(code) ? (code as ReadMissCode) : null;
  } catch {
    return null;
  }
}

/**
 * Said on every read that takes an id, in an agent's toolset only: an MCP
 * caller has no run record and gets no repair.
 */
export const ID_REPAIR_NOTE =
  " An id that names nothing is read against the ids this run's tool results " +
  "have shown you: when exactly one of them is one character away from it " +
  "(added, dropped or changed) or begins with the same first group, that one " +
  "is read instead and `id_corrected` names both ids, so check it is the one " +
  "you meant. Otherwise the miss lists `nearest_seen_ids` with their wording; " +
  "copy the one you meant exactly. A miss is a mistyped id, not a fault in " +
  "the graph. Writes are never corrected this way.";

function optionalNumber(raw: unknown): number | undefined {
  const n = Number(raw);
  return raw == null || !Number.isFinite(n) ? undefined : n;
}

export function getGraphReadToolDefinitions(): Tool[] {
  const [search, decomposition, dependents] = graphReadDefinitions("agent").map((d) => ({
    name: d.name,
    description: d.name === "search_claims" ? d.description : d.description + ID_REPAIR_NOTE,
    input_schema: d.input_schema,
  }));
  return [search!, getClaimToolDefinition(), decomposition!, dependents!, getArgumentToolDefinition(), listCommonNotesToolDefinition()];
}

/**
 * The notes Correspondents proposed for Common Notes, as the public API lists
 * them: what each said beside which passage, what became of it, and the
 * manager's reason where one was held back. A Grantmaker reads back its
 * mandate's here; any agent may read them.
 */
export function listCommonNotesToolDefinition(): Tool {
  return {
    name: "list_common_notes",
    description:
      "Notes Correspondents proposed for Common Notes, newest first: the post, the passage, the node the note " +
      "cites with the graph's judgment when it was proposed, the note's text, and its status: held for the " +
      "mandate's manager, posted (with readers' votes), not_posted (Common Notes refused it; `outcome` says why) " +
      "or declined (`decision_note` is the manager's reason). A note whose node the graph now judges differently " +
      "is marked stale. Narrow with `mandate_id`, `correspondent_id` or `status`.",
    input_schema: {
      type: "object",
      properties: {
        mandate_id: { type: "string" },
        correspondent_id: { type: "string" },
        status: { type: "string", enum: ["held", "posted", "not_posted", "declined"] },
        limit: { type: "number", description: "Default 20, at most 100." },
        offset: { type: "number" },
      },
    },
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function listCommonNotesRead(input: Record<string, unknown>): Promise<string> {
  const id = (v: unknown, field: string): string | undefined | { error: string } => {
    if (v === undefined || v === null || v === "") return undefined;
    return typeof v === "string" && UUID_RE.test(v) ? v : { error: `${field} is not an id: ${String(v)}` };
  };
  const grantId = id(input.mandate_id, "mandate_id");
  const correspondentId = id(input.correspondent_id, "correspondent_id");
  for (const v of [grantId, correspondentId]) if (typeof v === "object") return JSON.stringify(v);
  const status = typeof input.status === "string" && input.status ? input.status : undefined;
  const notes = await listCommonNotes({
    grantId: grantId as string | undefined,
    correspondentId: correspondentId as string | undefined,
    status,
    limit: Math.min(100, Math.max(1, Number(input.limit ?? 20) || 20)),
    offset: Math.max(0, Number(input.offset ?? 0) || 0),
  });
  const stale = await staleness(notes);
  return JSON.stringify({ notes: notes.map((n) => noteOut(n, stale.get(n.id))) });
}

/** The id each read takes, and what it names. */
const READ_ID_FIELDS: Record<string, { field: "claim_id" | "argument_id"; target: IdTarget }> = {
  get_claim: { field: "claim_id", target: "node" },
  get_decomposition: { field: "claim_id", target: "node" },
  get_dependents: { field: "claim_id", target: "node" },
  get_argument: { field: "argument_id", target: "argument" },
};

/**
 * Run one graph read. Returns null when `name` is not one of these tools, so
 * an agent's dispatcher can delegate here first and fall through to its own
 * mandate-specific handlers.
 *
 * A read whose id names nothing is repaired against the ids the run has
 * been shown (id-repair.ts, #934): every agent that carries these reads
 * gets it through this one function, inside the tool loop's record of the
 * run. Outside a loop there is no record, and the miss says so.
 */
export async function executeGraphReadTool(
  name: string,
  input: Record<string, unknown>
): Promise<string | null> {
  const result = await executeGraphReadRepaired(name, input);
  // Every agent's reads carry, on each node, the work open there and
  // whether someone has commissioned it (#1345).
  return result === null ? null : annotateOpenActions(name, result);
}

async function executeGraphReadRepaired(
  name: string,
  input: Record<string, unknown>
): Promise<string | null> {
  const first = await executeGraphReadOnce(name, input);
  const idField = READ_ID_FIELDS[name];
  if (first === null || !idField || readMiss(first) === null) return first;
  const miss = JSON.parse(first) as { code: string; error: string };
  return repairRead({
    target: idField.target,
    requested: input[idField.field],
    miss,
    reread: async (id) => {
      const second = await executeGraphReadOnce(name, { ...input, [idField.field]: id });
      return second !== null && readMiss(second) === null ? second : null;
    },
  });
}

async function executeGraphReadOnce(
  name: string,
  input: Record<string, unknown>
): Promise<string | null> {
  try {
    return await executeGraphReadToolUnchecked(name, input);
  } catch (err) {
    // A model that cites a claim by a shortened or mangled id gets a tool
    // error it can recover from, not a query error that ends its run
    // (Postgres rejects the malformed uuid with 22P02).
    if (isMalformedIdError(err)) {
      return JSON.stringify(
        name === "get_argument"
          ? argumentMissError(input.argument_id, true)
          : invalidClaimIdError(input.claim_id)
      );
    }
    throw err;
  }
}

/** What a version keeps when its judgment is the one the read serves as the node's. */
const VERSION_REFERENCE_FIELDS = ["id", "label", "in_force", "made_beside", "versions_since", "made_against_earlier"];

/**
 * On a deployment with more than one label, a node read's `versions` begins
 * with the judgment the read also serves as the node's own. The site shows
 * the versions side by side and needs each whole; an agent reading the node
 * would read that judgment, reasoning and all, twice (#1342). Its read keeps
 * that version's place and what is said of it beside the others, and says
 * where the judgment is.
 */
export function withoutServedJudgmentRepeated<T>(view: T): T {
  const versions = (view as { versions?: unknown }).versions;
  if (!Array.isArray(versions) || versions.length === 0) return view;
  const first = versions[0] as Record<string, unknown>;
  if (!first || first.in_force !== true) return view;
  const reference: Record<string, unknown> = {};
  for (const key of VERSION_REFERENCE_FIELDS) if (key in first) reference[key] = first[key];
  reference.judgment = "the node's judgment served in this read; not repeated here";
  return { ...view, versions: [reference, ...versions.slice(1)] };
}

async function executeGraphReadToolUnchecked(
  name: string,
  input: Record<string, unknown>
): Promise<string | null> {
  if (name === "list_common_notes") return listCommonNotesRead(input);
  if (name === "get_claim") {
    const view = await getClaimView(String(input.claim_id ?? ""), {
      include: Array.isArray(input.include) ? input.include.map(String) : [],
      dependentsLimit: optionalNumber(input.dependents_limit),
      dependentsOffset: optionalNumber(input.dependents_offset),
    });
    return JSON.stringify(view ? withoutServedJudgmentRepeated(view) : claimNotFoundError(input.claim_id));
  }
  if (name === "get_argument") {
    const view = await getArgumentView(String(input.argument_id ?? ""), {
      include: Array.isArray(input.include) ? input.include.map(String) : [],
      instancesLimit: optionalNumber(input.instances_limit),
      instancesOffset: optionalNumber(input.instances_offset),
    });
    return JSON.stringify(view ?? argumentMissError(input.argument_id, false));
  }
  const result = await runGraphRead(name, input);
  if (!result) return null;
  return JSON.stringify(result.ok ? result.payload : claimNotFoundError(input.claim_id));
}
