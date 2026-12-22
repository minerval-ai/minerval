/**
 * The request matcher (#1330): reads one filed request and judges who, among
 * the accounts and mandates on this graph, is well placed to supply what it
 * asks for. Its prompt is in prompts/request-matcher.ts.
 *
 * The shape is the Matcher's and the tagger's: a tool-use loop armed with the
 * candidate tools every agent has (tools/candidate-tools.ts: a search over
 * accounts' and mandates' capability notes and terms, a read of one) and one
 * submit. Retrieval is the tools'; the decision is the model's; the write is
 * code's (request-matching-service.recordMatches). The agent returns a
 * decision and does not write, so it can be run dry from a test.
 *
 * submit_matches is offered to no other agent: it records this run's
 * conclusion on the one request the run was opened on, and only this run
 * has that request in hand. Connections are not offered: it judges from
 * what accounts and mandates say of themselves here.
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
import { createCandidateTools } from "../tools/candidate-tools.js";
import { getSqlToolDefinition, executeSqlTool } from "../tools/sql-tools.js";
import { type MatchExclusions, type MatchKind, type MeaningSearch } from "../../services/request-matching-service.js";

export const REQUEST_MATCHER_AGENT = "request-matcher";
export const SUBMIT_TOOL = "submit_matches";

export interface MatchingDecision {
  matches: Array<{ kind: MatchKind; id: string; reason: string }>;
  reasoning: string;
  /** false when the loop ended without a submit. */
  submitted: boolean;
  /**
   * Whether the run's searches ran by meaning: "ran" when any did, "failed"
   * when one was tried and none did, "not_made" when the deployment makes no
   * embeddings, null when it did not search.
   */
  meaningSearch: MeaningSearch | null;
  runId: string | null;
}

/** A backstop on turns: enough for several searches, a few reads and the submit. Money bounds the run. */
const MAX_TURNS = 10;

const KIND_SCHEMA = { type: "string", enum: ["account", "mandate"] };

const TOOLS: Tool[] = [
  {
    name: SUBMIT_TOOL,
    description:
      "Record whom you judge well placed to supply what this request asks for, once, and finish. An empty " +
      "list records that you found no one; when a search by meaning failed in this run and none ran, it is not " +
      "recorded, since words alone cannot show that, and the request is left unmatched. Each " +
      "reason is shown to the candidate and on the request, at most " +
      `${MATCH_REASON_MAX_CHARS} characters. A submission naming whoever filed the request, a candidate twice, ` +
      "an id that neither the task, search_candidates nor get_candidate showed, or an over-long reason is " +
      "refused with what to fix.",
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
  let meaningSearch: MeaningSearch | null = null;
  const candidateTools = createCandidateTools({
    onShown: (kind, id) => shown.add(`${kind}:${id}`),
    onSearched: (how) => {
      if (how === "ran" || (how === "failed" && meaningSearch !== "ran")) meaningSearch = how;
      else meaningSearch ??= how;
    },
  });
  let decision: MatchingDecision | null = null;

  // Every id a tool returned is an account or mandate a request can be
  // matched with, so naming only what was shown (and not the filer, which
  // matchesDefect refuses) is the check that the submission can be written
  // as given.
  const defect = (toolInput: Record<string, unknown>): string | null =>
    matchesDefect(parseMatches(toolInput), shown, input.exclude);

  await toolUseLoop({
    initialMessages: [
      {
        role: "user",
        content: getRequestMatchingPrompt({ request: input.request, nearby: input.nearby }) + `\n\n${turnBudgetLine(MAX_TURNS)}`,
      },
    ],
    tools: [...candidateTools.definitions, getSqlToolDefinition(), ...TOOLS, ...reportTools.definitions],
    system: getRequestMatcherSystemPromptBlocks(),
    model,
    maxTokens: 2048,
    maxIterations: MAX_TURNS,
    executeTool: async (name, toolInput) => {
      const report = await reportTools.execute(name, toolInput);
      if (report !== null) return report;
      const candidate = await candidateTools.execute(name, toolInput);
      if (candidate !== null) return candidate;
      const sql = await executeSqlTool(name, toolInput);
      if (sql !== null) return sql;
      if (name === SUBMIT_TOOL) {
        const problem = defect(toolInput);
        if (problem) {
          return JSON.stringify({ success: false, message: `Matches not recorded: ${problem}. Fix it and call ${SUBMIT_TOOL} again.` });
        }
        decision = { matches: parseMatches(toolInput), reasoning: String(toolInput.reasoning ?? ""), submitted: true, meaningSearch, runId };
        return JSON.stringify({ success: true });
      }
      return `Error: Unknown tool: ${name}`;
    },
    // Asked before the turn's tools run: a submit that can be written ends
    // the run; a refused one goes to executeTool, which says what to fix.
    onFinalTool: (name, toolInput) => {
      if (name !== SUBMIT_TOOL || defect(toolInput)) return null;
      decision = { matches: parseMatches(toolInput), reasoning: String(toolInput.reasoning ?? ""), submitted: true, meaningSearch, runId };
      return decision;
    },
  });

  return decision ?? { matches: [], reasoning: "", submitted: false, meaningSearch, runId };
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
    if (!shown.has(key)) return `match ${i + 1}: ${m.kind} ${m.id} was not shown by the task, search_candidates or get_candidate in this run; read it with get_candidate first`;
    if (!m.reason) return `match ${i + 1} gives no reason`;
    if (m.reason.length > MATCH_REASON_MAX_CHARS) {
      return `match ${i + 1}'s reason is ${m.reason.length} characters; at most ${MATCH_REASON_MAX_CHARS}`;
    }
  }
  return null;
}
