/**
 * The agents' reads of one document, offered with the graph reads to every
 * agent that carries them (graph-read-tools.ts), and to the Stewards and the
 * Curator beside their kind tools:
 *
 * - get_source_nodes: what the graph holds from the document, node by node,
 *   with the passages recorded from it and each node's judgment
 *   (services/source-nodes-service.ts; GET /sources/:source_id/nodes).
 * - get_source_usage: how the document is used across the graph: its
 *   lineage, its reach and where it stands in the nodes' provenance, the
 *   reviews and requests bearing on it, and a dated history
 *   (services/source-context-service.ts; GET /sources/:source_id/context).
 *
 * Both take a source_id, or a url for a document the graph may hold.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { getSourceContext } from "../../services/source-context-service.js";
import {
  DEFAULT_SOURCE_NODES_PAGE,
  MAX_SOURCE_NODES_PAGE,
  SOURCE_NODES_DESCRIPTION,
  getSourceNodes,
  sourceIdForUrl,
} from "../../services/source-nodes-service.js";

type Tool = Anthropic.Tool;

export const SOURCE_READ_TOOL_NAMES = ["get_source_nodes", "get_source_usage"] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_HISTORY_PAGE = 30;
const MAX_HISTORY_PAGE = 200;

const SOURCE_FIELDS = {
  source_id: { type: "string", description: "The source's id, from a node's instances, provenance map or another read." },
  url: { type: "string", description: "The document's address, where you have no source_id." },
};

export function getSourceReadToolDefinitions(): Tool[] {
  return [
    {
      name: "get_source_nodes",
      description: SOURCE_NODES_DESCRIPTION,
      input_schema: {
        type: "object" as const,
        properties: {
          ...SOURCE_FIELDS,
          limit: { type: "number", description: `Nodes a page, ${DEFAULT_SOURCE_NODES_PAGE} by default, ${MAX_SOURCE_NODES_PAGE} at most.` },
          offset: { type: "number", description: "Nodes to skip, for the next page." },
        },
      },
    },
    {
      name: "get_source_usage",
      description:
        "How one document is used across the graph. lineage: the documents it draws on and that draw on it, " +
        "by relation and fidelity, on how many nodes, and where a use departs from what it says. prominence: " +
        "its republished copies, how many nodes' provenance maps it is in and where it stands in them (origin, " +
        "drawn on), and the Stewards' readings of it with their most recent notes. reviews: reviews of it for " +
        "its own sake (the request each was asked in, how much of it each covered), examinations commissioned " +
        "while assessing a node, and the requests bearing on it. history: a dated log of what was done to and " +
        `about it, newest first, ${DEFAULT_HISTORY_PAGE} entries by default (history_limit, history_offset). ` +
        "Counts, not lists, of the nodes: get_source_nodes lists them.",
      input_schema: {
        type: "object" as const,
        properties: {
          ...SOURCE_FIELDS,
          history_limit: { type: "number", description: `History entries, ${DEFAULT_HISTORY_PAGE} by default, ${MAX_HISTORY_PAGE} at most.` },
          history_offset: { type: "number", description: "History entries to skip." },
        },
      },
    },
  ];
}

function refuse(error: string): string {
  return JSON.stringify({ success: false, error });
}

async function sourceIdOf(input: Record<string, unknown>): Promise<{ id: string } | { error: string }> {
  const id = typeof input.source_id === "string" ? input.source_id.trim() : "";
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (id) {
    return UUID_RE.test(id) ? { id } : { error: `source_id "${id}" is not a source id. Copy it exactly from a result.` };
  }
  if (url) {
    const found = await sourceIdForUrl(url);
    return found ? { id: found } : { error: `The graph holds no source at ${url}.` };
  }
  return { error: "Name the document: source_id, or url." };
}

function clamp(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Run one of these reads; null when `name` is not one of them. */
export async function executeSourceReadTool(name: string, input: Record<string, unknown>): Promise<string | null> {
  if (!(SOURCE_READ_TOOL_NAMES as readonly string[]).includes(name)) return null;
  const which = await sourceIdOf(input);
  if ("error" in which) return refuse(which.error);

  if (name === "get_source_nodes") {
    const nodes = await getSourceNodes(which.id, {
      limit: clamp(input.limit, 1, MAX_SOURCE_NODES_PAGE, DEFAULT_SOURCE_NODES_PAGE),
      offset: clamp(input.offset, 0, Number.MAX_SAFE_INTEGER, 0),
    });
    return nodes ? JSON.stringify(nodes) : refuse(`No source ${which.id} exists.`);
  }

  const context = await getSourceContext(which.id);
  if (!context) return refuse(`No source ${which.id} exists.`);
  const limit = clamp(input.history_limit, 1, MAX_HISTORY_PAGE, DEFAULT_HISTORY_PAGE);
  const offset = clamp(input.history_offset, 0, Number.MAX_SAFE_INTEGER, 0);
  return JSON.stringify({
    source_id: which.id,
    ...context,
    history: context.history.slice(offset, offset + limit),
    history_total: context.history.length,
  });
}
