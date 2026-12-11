/**
 * The request matcher (#1330): reads one filed request and judges who, among
 * the accounts and mandates on this graph, is well placed to supply what it
 * asks for. Its prompt is in prompts/request-matcher.ts.
 *
 * The shape is the Matcher's and the tagger's: a tool-use loop armed with a
 * search over the candidates (their capability notes, mandates' terms), a
 * read of one candidate, and one submit. Retrieval is the tools'; the
 * decision is the model's; the write is code's
 * (request-matching-service.recordMatches). The agent returns a decision and
 * does not write, so it can be run dry from a test.
 *
 * Its tools are not offered to other agents: each reads candidates for the
 * one request this run was opened on, leaving out whoever filed it, and the
 * submit writes that request's matches. Connections are not offered either:
 * it judges from what accounts and mandates say of themselves here.
 */
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import { toolUseLoop } from "../client.js";
import { loadConfig } from "../../config.js";
import { getUsageContext, withAgent } from "../usage-context.js";
import { createReportTools } from "../tools/report-tools.js";
import { turnBudgetLine } from "../prompts/turn-budget.js";
import {
  getRequestMatcherSystemPromptBlocks,
  getRequestMatchingPrompt,
  MATCH_REASON_MAX_CHARS,
  type RequestForMatching,
} from "../prompts/request-matcher.js";
import {
  getCandidate,
  searchCandidates,
  type MatchExclusions,
  type MatchKind,
} from "../../services/request-matching-service.js";

export const REQUEST_MATCHER_AGENT = "request-matcher";
export const SEARCH_TOOL = "search_candidates";
export const GET_TOOL = "get_candidate";
export const SUBMIT_TOOL = "submit_matches";

export interface MatchingDecision {
  matches: Array<{ kind: MatchKind; id: string; reason: string }>;
  reasoning: string;
  /** false when the loop ended without a submit. */
  submitted: boolean;
  runId: string | null;
}

/** A backstop on turns: enough for several searches, a few reads and the submit. Money bounds the run. */
const MAX_TURNS = 10;

const KIND_SCHEMA = { type: "string", enum: ["account", "mandate"] };

const TOOLS: Tool[] = [
  {
    name: SEARCH_TOOL,
    description:
      "Search the capability notes of accounts (people and organizations) and mandates by meaning, and " +
      "mandates' terms by keyword. Returns the closest candidates with their notes. Retrieval only: being " +
      "close to a query does not make a candidate well placed. Whoever filed the request is never returned.",
    input_schema: {
      type: "object" as const,
      properties: { query: { type: "string", description: "What a well-placed candidate would hold or be able to do" } },
      required: ["query"],
    },
  },
  {
    name: GET_TOOL,
    description:
      "One candidate in full: its capability note, a mandate's objective and scope, and its accepted " +
      "contributions to the nodes this request bears on.",
    input_schema: {
      type: "object" as const,
      properties: { kind: KIND_SCHEMA, id: { type: "string" } },
      required: ["kind", "id"],
    },
  },
  {
    name: SUBMIT_TOOL,
    description:
      "Record whom you judge well placed to supply what this request asks for, once, and finish. An empty " +
      "list records that you found no one. Each reason is shown to the candidate and on the request, at most " +
      `${MATCH_REASON_MAX_CHARS} characters. A submission naming whoever filed the request, a candidate twice, ` +
      "an id no tool returned, or an over-long reason is refused with what to fix.",
    input_schema: {
      type: "object" as const,
      properties: {
        matches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: KIND_SCHEMA,
              id: { type: "string" },
              reason: { type: "string", description: "What the candidate holds or has done that bears on what would satisfy the request, and where you read it" },
            },
            required: ["kind", "id", "reason"],
          },
        },
        reasoning: { type: "string", description: "A sentence on what you searched and found, including when you name no one" },
      },
      required: ["matches", "reasoning"],
    },
  },
];

function parseMatches(input: Record<string, unknown>): Array<{ kind: MatchKind; id: string; reason: string }> {
  const raw = Array.isArray(input.matches) ? input.matches : [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const m = item as Record<string, unknown>;
    const kind = m.kind === "mandate" ? "mandate" : m.kind === "account" ? "account" : null;
    if (!kind || typeof m.id !== "string") return [];
    return [{ kind, id: m.id.trim(), reason: typeof m.reason === "string" ? m.reason.replace(/\s+/g, " ").trim() : "" }];
  });
}

export function runRequestMatcher(input: {
  request: RequestForMatching;
  exclude: MatchExclusions;
  nearby: Array<{ kind: MatchKind; id: string; name: string; why: string }>;
  model?: string;
}): Promise<MatchingDecision> {
  return withAgent(REQUEST_MATCHER_AGENT, () => run(input));
}

async function run(input: Parameters<typeof runRequestMatcher>[0]): Promise<MatchingDecision> {
  const config = loadConfig();
  // The Matcher's tier: the judgment is narrow and the run reads little.
  const model = input.model ?? config.matcherModel;
  const runId = getUsageContext().runId ?? null;
  const reportTools = createReportTools({ model });
  const shown = new Set(input.nearby.map((c) => `${c.kind}:${c.id}`));
  let decision: MatchingDecision | null = null;

  // Every id a tool returned is one a request can be matched with and not
  // whoever filed it (the tools leave those out), so naming only what was
  // shown is the check that the submission can be written as given.
  const defect = (toolInput: Record<string, unknown>): string | null =>
    matchesDefect(parseMatches(toolInput), shown, input.exclude);

  await toolUseLoop({
    initialMessages: [
      {
        role: "user",
        content: getRequestMatchingPrompt({ request: input.request, nearby: input.nearby }) + `\n\n${turnBudgetLine(MAX_TURNS)}`,
      },
    ],
    tools: [...TOOLS, ...reportTools.definitions],
    system: getRequestMatcherSystemPromptBlocks(),
    model,
    maxTokens: 2048,
    maxIterations: MAX_TURNS,
    executeTool: async (name, toolInput) => {
      const report = await reportTools.execute(name, toolInput);
      if (report !== null) return report;
      if (name === SEARCH_TOOL) {
        const query = String(toolInput.query ?? "").trim();
        if (!query) return JSON.stringify({ error: `${SEARCH_TOOL} requires a query` });
        const hits = await searchCandidates(query, input.exclude);
        for (const h of hits) shown.add(`${h.kind}:${h.id}`);
        return JSON.stringify({ query, count: hits.length, candidates: hits });
      }
      if (name === GET_TOOL) {
        const kind = toolInput.kind === "mandate" ? "mandate" : "account";
        const id = String(toolInput.id ?? "").trim();
        const filer = kind === "account" ? input.exclude.accountId : input.exclude.mandateId;
        const found = id && id !== filer ? await getCandidate(kind, id, input.request.id).catch(() => null) : null;
        if (!found) return JSON.stringify({ error: `No ${kind} ${id} that a request can be matched with.` });
        shown.add(`${kind}:${found.id}`);
        return JSON.stringify(found);
      }
      if (name === SUBMIT_TOOL) {
        const problem = defect(toolInput);
        if (problem) {
          return JSON.stringify({ success: false, message: `Matches not recorded: ${problem}. Fix it and call ${SUBMIT_TOOL} again.` });
        }
        decision = { matches: parseMatches(toolInput), reasoning: String(toolInput.reasoning ?? ""), submitted: true, runId };
        return JSON.stringify({ success: true });
      }
      return `Error: Unknown tool: ${name}`;
    },
    // Asked before the turn's tools run: a submit that can be written ends
    // the run; a refused one goes to executeTool, which says what to fix.
    onFinalTool: (name, toolInput) => {
      if (name !== SUBMIT_TOOL || defect(toolInput)) return null;
      decision = { matches: parseMatches(toolInput), reasoning: String(toolInput.reasoning ?? ""), submitted: true, runId };
      return decision;
    },
  });

  return decision ?? { matches: [], reasoning: "", submitted: false, runId };
}

/**
 * What is wrong with a submission against what submit_matches states, or
 * null when it can be written as given.
 */
export function matchesDefect(
  matches: Array<{ kind: MatchKind; id: string; reason: string }>,
  shown: ReadonlySet<string>,
  exclude: MatchExclusions
): string | null {
  const seen = new Set<string>();
  for (const [i, m] of matches.entries()) {
    const key = `${m.kind}:${m.id}`;
    if (seen.has(key)) return `match ${i + 1} names ${m.kind} ${m.id} a second time`;
    seen.add(key);
    if ((m.kind === "account" && m.id === exclude.accountId) || (m.kind === "mandate" && m.id === exclude.mandateId)) {
      return `match ${i + 1} names whoever filed the request`;
    }
    if (!shown.has(key)) return `match ${i + 1}: ${m.kind} ${m.id} was not returned by a tool in this run`;
    if (!m.reason) return `match ${i + 1} gives no reason`;
    if (m.reason.length > MATCH_REASON_MAX_CHARS) {
      return `match ${i + 1}'s reason is ${m.reason.length} characters; at most ${MATCH_REASON_MAX_CHARS}`;
    }
  }
  return null;
}
