/**
 * Reading who could supply something (#1330): a search over the accounts
 * (people and organizations) and mandates of this graph by what they say
 * they hold or can do, and a read of one of them. Offered to every agent
 * that has the report tools; the Request Matcher records its matches with
 * them, and any agent may use them to find who could supply what it needs.
 *
 * Not offered to the Solver (llm/agents/math-solver.ts), whose tools are
 * its Lean and computer-algebra instruments and which reads nothing of the
 * graph by design (docs/mathematics.md §7.1).
 */
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import { getCandidate, searchCandidates, type MatchKind, type MeaningSearch } from "../../services/request-matching-service.js";
import { describeIdShape } from "../seen-ids.js";

export const SEARCH_CANDIDATES_TOOL = "search_candidates";
export const GET_CANDIDATE_TOOL = "get_candidate";

const KIND_SCHEMA = { type: "string", enum: ["account", "mandate"] };

export const CANDIDATE_TOOL_DEFINITIONS: Tool[] = [
  {
    name: SEARCH_CANDIDATES_TOOL,
    description:
      "Search the accounts (people and organizations) and mandates of this graph by meaning. A mandate is " +
      "searched by its title, objective and capability note; an account by its capability note and the nodes " +
      "of its most recent accepted contributions. The whole query is also matched as a phrase in notes and in " +
      "mandates' titles, objectives and scope keywords, which finds a candidate whose vector is not yet made " +
      "(a new mandate, a note just changed). Returns up to `limit` accounts and up to `limit` mandates, " +
      "closest first, each with its id, name, note and similarity, and for a mandate its money in owls: its " +
      "budget, what of it is uncommitted, and what is held for work under way, some of which may come back. A " +
      "mandate that has ended or spent its budget is not returned. When the query could not be searched by " +
      "meaning, the results are those that share any of its words, and `note` says so and why.",
    input_schema: {
      type: "object" as const,
      properties: {
        query: { type: "string", description: "What a candidate would hold or be able to do" },
        limit: { type: "number", description: "How many of each kind to return (default 8, at most 20)" },
      },
      required: ["query"],
    },
  },
  {
    name: GET_CANDIDATE_TOOL,
    description:
      "One account or mandate in full: its capability note; for a mandate, its objective, scope and money; for an " +
      "account, up to five of its accepted contributions with the node each is on: those to the nodes " +
      "`request_id`'s request bears on when given, else its most recent. A mandate that has ended or spent its " +
      "budget is not returned.",
    input_schema: {
      type: "object" as const,
      properties: {
        kind: KIND_SCHEMA,
        id: { type: "string" },
        request_id: { type: "string", description: "A request whose nodes to read the account's contributions on" },
      },
      required: ["kind", "id"],
    },
  },
];

export interface CandidateTools {
  definitions: Tool[];
  /** The tool's result, or null when `name` is not one of these tools. */
  execute(name: string, input: Record<string, unknown>): Promise<string | null>;
}

/**
 * `onShown` hears every candidate a call returned, for a caller that records
 * only what it was shown; `onSearched` hears whether each search ran by meaning.
 */
export function createCandidateTools(
  opts: { onShown?: (kind: MatchKind, id: string) => void; onSearched?: (how: MeaningSearch) => void } = {}
): CandidateTools {
  return {
    definitions: CANDIDATE_TOOL_DEFINITIONS,
    async execute(name, input) {
      if (name === SEARCH_CANDIDATES_TOOL) {
        const query = String(input.query ?? "").trim();
        if (!query) return JSON.stringify({ error: `${SEARCH_CANDIDATES_TOOL} requires a query` });
        const asked = Number(input.limit);
        const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 20) : 8;
        const { candidates: hits, meaningSearch, note } = await searchCandidates(query, limit);
        opts.onSearched?.(meaningSearch);
        for (const h of hits) opts.onShown?.(h.kind, h.id);
        return JSON.stringify({ query, count: hits.length, ...(note ? { note } : {}), candidates: hits });
      }
      if (name === GET_CANDIDATE_TOOL) {
        const kind: MatchKind = input.kind === "mandate" ? "mandate" : "account";
        const id = String(input.id ?? "").trim();
        const requestId = typeof input.request_id === "string" && input.request_id.trim() ? input.request_id.trim() : null;
        for (const [field, value] of [["id", id], ["request_id", requestId]] as const) {
          const wrong = value === null ? null : describeIdShape(value);
          if (wrong) {
            return JSON.stringify({
              error: `${field} ${JSON.stringify(value)} is not a well-formed id: ${wrong}. Copy it exactly from a tool result.`,
            });
          }
        }
        let found: Awaited<ReturnType<typeof getCandidate>>;
        try {
          found = await getCandidate(kind, id, requestId);
        } catch (err) {
          // The database's own words name statements and tables: they go to
          // the log, and the agent is told that the read failed (#1823).
          console.error(`[${GET_CANDIDATE_TOOL}] reading ${kind} ${id} failed:`, err instanceof Error ? err.message : err);
          return JSON.stringify({
            error:
              `Reading ${kind} ${id} failed because of a fault on the platform's side. This says nothing ` +
              `about whether the ${kind} exists or can be a candidate.`,
          });
        }
        if (!found) {
          return JSON.stringify({
            error:
              `No ${kind} ${id} on this graph that can be read as a candidate` +
              (kind === "mandate" ? `: there is none, or it has ended or spent its budget.` : `.`),
          });
        }
        opts.onShown?.(kind, found.id);
        return JSON.stringify(found);
      }
      return null;
    },
  };
}
