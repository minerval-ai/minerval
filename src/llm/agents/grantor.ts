/**
 * The planning pass — a mandate's Grantmaker drafting the opening plan.
 *
 * A mandate under the agent policy (and every mandate another mandate
 * spawns) starts in `planning`: before anything runs or a single owl is
 * spent, its Grantmaker surveys the territory and proposes a PLAN, which
 * the funder approves (grant-service.approveGrantPlan). Execution is then
 * mechanical: claim items run as ordinary Steward passes under the ordinary
 * constitution, ingest items as ordinary extractions, each disclosing the
 * grant behind it. Funding buys attention, never conclusions.
 *
 * This is the same Grantmaker that steers the mandate on its review passes
 * (mandate-review.ts), in its first mode: the territory survey. It carries
 * the review agent's affordances (#333) — the graph AND the open web
 * (web_search, read_page), the shared cost quotes, and the mandate's
 * workspace, so its survey notes become the mandate's opening working
 * memory — and a briefing framed around the MISSION, in the mandate's own
 * words, rather than around claim ids. A mandate told to "ingest the
 * nutrition literature" reaches its planner with no scope claim at all;
 * the planner's job is to go and find the sources.
 *
 * The plan is every kind of work a mandate can fund (assess, reassess,
 * deepen, ingest, formalize, attempt_proof, sweep), priced against the escrow by
 * the same estimate the funder was quoted. The judgment is the essay's
 * marginal-value estimate made conversational: prefer contested,
 * consequential, unassessed or stale claims and sources that would seed
 * live cruxes; skip settled scaffolding a formula might naively fund.
 */
import { keepGrantmakingPromise } from "../private-grantmaking.js";
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import { toolUseLoop } from "../client.js";
import { frontierEffort } from "../models.js";
import { rawQuery } from "../../db/client.js";
import { loadConfig } from "../../config.js";
import { runBudget, withAgent, withSkills } from "../usage-context.js";
import { planningPassBudgetBasis } from "../prompts/pass-budget.js";
import { createWebSearch, WEB_SEARCH_TOOL_NAME } from "../tools/web-search-tool.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { createConnectionTools } from "../tools/connection-tools.js";
import { createFindingTools } from "../tools/finding-tools.js";
import { createMandateTools, planCostFloorOwls } from "../tools/mandate-tools.js";
import { annotateOpenActions } from "../../services/open-actions-service.js";
import {
  executeGraphReadTool,
  getGraphReadToolDefinitions,
} from "../tools/graph-read-tools.js";
import { getGrantmakerSystemPromptBlocks } from "../prompts/grantmaker.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import {
  executeSkillTool,
  getActiveSkillToolDefinitions,
  isSkillTool,
} from "../tools/skill-tools.js";
import { listSkills } from "../prompts/skills.js";
import { RUN_TURN_GUARD, turnBudgetLine } from "../prompts/turn-budget.js";
import type { GrantMandate } from "./grantmaker.js";
import {
  PLAN_KIND_RULES,
  PLAN_ITEM_SCHEMA,
  normalizePlanItems,
  validatePlanItems,
  type PlanItem,
} from "../../services/grant-service.js";
import { executeKindTool, getRequestToolDefinitions } from "../tools/kind-tools.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import { getSqlToolDefinition, executeSqlTool } from "../tools/sql-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeSessionFilesTool, getSessionFilesToolDefinition } from "../tools/session-files-tool.js";
import { grantmakerShareLeftMicroUsd } from "../../services/action-service.js";
import { grantmakerShareNote } from "../../services/claim-mandate-service.js";

export interface GrantorPlan {
  strategy: string;
  items: PlanItem[];
}

const PLANNING_MAX_TURNS = RUN_TURN_GUARD;

const LIST_REQUESTS_TOOL = getRequestToolDefinitions("grantmaker").find((t) => t.name === "list_requests")!;

// The strategy is the note the funder reads before approving, shown on the
// mandate's page: stated in the schema and refused past it, never cut (#698).
const STRATEGY_MAX_CHARS = 4000;

const PLAN_SCHEMA = {
  type: "object" as const,
  properties: {
    strategy: {
      type: "string",
      maxLength: STRATEGY_MAX_CHARS,
      description:
        "A short public note to the funder: how you read the mission and " +
        "the territory, and why this plan buys the most epistemic value " +
        "per owl. If the plan is small or empty, say what you looked for, " +
        "what you found, and what the first review pass should do.",
    },
    items: {
      type: "array",
      description:
        "The plan, in execution order: every kind of work the mandate can " +
        "fund, each priced against the escrow. " +
        PLAN_KIND_RULES,
      items: PLAN_ITEM_SCHEMA,
    },
  },
  required: ["strategy", "items"],
};

// Tag every LLM call for the meter; callers add identity + grant-job context.
export function runGrantor(
  input: Parameters<typeof runGrantorImpl>[0]
): ReturnType<typeof runGrantorImpl> {
  return withAgent("grantor", () => runGrantorImpl(input));
}

async function runGrantorImpl(input: {
  grantId: string;
  model?: string;
}): Promise<GrantorPlan> {
  const config = loadConfig();
  // A mandate made before grantmaking was public keeps its promise
  // (private-grantmaking.ts); any other planning pass is public.
  await keepGrantmakingPromise({ grantId: input.grantId });
  const [grant] = await rawQuery<{
    id: string;
    name: string;
    scope_claim_id: string | null;
    scope_query: string | null;
    mandate: GrantMandate | null;
    workspace: string | null;
    skills: string[] | null;
    budget_micro_usd: number;
  }>(
    `SELECT g.id, g.name, g.scope_claim_id, g.scope_query, g.mandate,
            g.workspace, g.skills, j.budget_micro_usd
       FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
      WHERE g.id = $1 AND g.status = 'planning'`,
    [input.grantId]
  );
  if (!grant) throw new Error(`mandate ${input.grantId} not found or not in planning`);

  const budgetOwls = microUsdToOwls(Number(grant.budget_micro_usd));
  // Skills load on demand; the mandate's grants.skills points to the ones
  // its work needs (docs/mathematics.md §3.4).
  const skillLoader = createSkillLoadTools("grantmaker", { names: grant.skills ?? [] });
  const system = getGrantmakerSystemPromptBlocks();
  system[0] =
    system[0] +
    `\n\n## Planning mode\n\n` +
    `You are drafting the opening plan of a mandate that is funded and ` +
    `escrowed but has not started: nothing runs and no owl is spent until ` +
    `the funder approves what you propose. Nobody is in the conversation; ` +
    `act with the judgment of a person handed the mission and the budget. ` +
    `The mission is the mandate's words. If it names sources or a ` +
    `literature, finding them is your job: search the web, read the pages ` +
    `that matter, and propose them as ingest items. If it names claims or ` +
    `a scope, survey the graph and propose the passes that buy the most ` +
    `epistemic movement. A plan you cannot fill from the graph is one you ` +
    `fill from the world. An empty plan is a last resort, and its strategy ` +
    `note must say what you looked for and did not find.`;

  // A decomposition's passes share a tenth of its budget, and a passage's
  // (text-mandate-service.ts) a fifth: say so, and what is left of it.
  const shareOwls = Number((grant.mandate as { grantmaker_share_owls?: number } | null)?.grantmaker_share_owls ?? 0);
  if (shareOwls > 0) {
    const share = await grantmakerShareLeftMicroUsd({ id: grant.id, mandate: { grantmaker_share_owls: shareOwls } });
    system[0] += grantmakerShareNote(
      shareOwls,
      microUsdToOwls(share?.leftMicroUsd ?? 0),
      "planning",
      (grant.mandate as { origin?: string } | null)?.origin
    );
  }

  const model = input.model ?? config.grantmakerModel;
  // Web search on every provider: the server runs it on an Anthropic model,
  // the loop executes it elsewhere (tools/web-search-tool.ts).
  const webSearch = createWebSearch(model);
  // Every agent carries the report channel (#366)...
  const reportTools = createReportTools({ model });
  const candidateTools = createCandidateTools();
  // ...and the finding channel (#394), the same shape without a cap.
  const findingTools = createFindingTools({ model, mandate: true });
  // The mandate toolbox (#333): read_page and update_workspace, one
  // implementation shared with the review pass.
  const mandateTools = createMandateTools({ grantId: grant.id });
  const submitTool: Tool = {
    name: "submit_plan",
    description:
      "Submit the plan once you have surveyed enough. Only reference " +
      "claim ids you saw in tool results and URLs you saw in search " +
      "results, pages, or the mandate itself; never invent either. A " +
      "plan whose items would cost more than the escrow even at one strong " +
      "Steward pass per assess, reassess or deepen item and one ingestion per " +
      "ingest item comes back to you to trim. Update your workspace before submitting: it is the " +
      "mandate's opening working memory, read in full by every review pass.",
    input_schema: PLAN_SCHEMA as Tool["input_schema"],
  };
  // The systems this deployment is connected to, where an administrator
  // offered them to Grantmakers: a plan is made over what they hold. Read,
  // never kept (tools/connection-tools.ts).
  const connectionTools = await createConnectionTools({ config, role: "grantmaker", keeps: false });
  const tools: Tool[] = [
    ...reportTools.definitions, ...candidateTools.definitions,
    ...findingTools.definitions,
    ...getGraphReadToolDefinitions(),
    ...connectionTools.definitions,
    // The territory's signals (importance, contestation, standing, what is
    // stale or deferred) over a subtree or a set of nodes.
    getSqlToolDefinition(),
    getFeedItemsToolDefinition(), getSessionFilesToolDefinition(),
    ...mandateTools.definitions,
    // The open requests in the territory (#683): work the plan may make
    // happen once the mandate runs. Reading them commits nothing; the
    // review passes fund them.
    LIST_REQUESTS_TOOL,
    submitTool,
  ];

  const mandateText = grant.mandate
    ? JSON.stringify(grant.mandate, null, 2)
    : `(no written mandate: the funder named it "${grant.name}")`;
  const scopeHints = [
    grant.scope_claim_id ? `the subtree of claim ${grant.scope_claim_id}` : null,
    grant.scope_query ? `claims matching "${grant.scope_query}"` : null,
  ].filter((s): s is string => s !== null);
  const briefing =
    `## Mandate planning pass\n\n` +
    `Your mandate:\n\n${mandateText}\n\n` +
    `Declared scope hints: ` +
    (scopeHints.length
      ? scopeHints.join(" and ") +
        ` (search aids: the mission's words are the scope; query_sql ` +
        `surveys a subtree's signals).`
      : `none. The mission is defined entirely by its words above; find ` +
        `the territory by meaning with search_claims, survey it with ` +
        `query_sql, and the world by web search.`) +
    `\n\nBudget: ${budgetOwls} owls escrowed (1 owl ≈ one dollar of metered ` +
    `spend; cost_sheet lists what each kind of work has cost). Your own ` +
    `planning and review passes are part of what it pays for, so leave ` +
    `headroom rather than planning to the last owl.\n\n` +
    `Your workspace (the mandate's working memory so far):\n\n` +
    (grant.workspace?.trim()
      ? grant.workspace
      : `(empty: this is the mandate's first pass. Start the map: what ` +
        `the territory looks like, the sources you found and what each ` +
        `is good for, what you left for the review passes.)`) +
    (connectionTools.note ? `\n\n### Systems you can read\n\n${connectionTools.note}` : ``) +
    `\n\n---\n\n` +
    `Survey the territory (graph and web), price the work, write your ` +
    `workspace, then call submit_plan with the items in execution order: as ` +
    `many as the escrow and the mission warrant, since the review passes ` +
    `can grow the program later.\n\n` +
    turnBudgetLine(PLANNING_MAX_TURNS, {
      basis: planningPassBudgetBasis({
        ceilingMicroUsd: runBudget()?.ceilingMicroUsd ?? null,
        defaultMicroUsd: owlsToMicroUsd(config.defaultReviewPassBudgetOwls ?? 5),
        fromShare: shareOwls > 0,
        floorOwls: config.reviewPassFloorOwls ?? 1,
        escrowMicroUsd: Number(grant.budget_micro_usd),
      }),
    });

  let plan: GrantorPlan | null = null;

  await withSkills([], () =>
    toolUseLoop({
      initialMessages: [{ role: "user", content: briefing + skillLoader.pointerNote }],
      tools: [webSearch.tool, ...tools, ...skillLoader.definitions, ...getActiveSkillToolDefinitions(listSkills(), "grantmaker")],
      system,
      model,
      ...frontierEffort(model),
      maxTokens: 8192,
      maxIterations: PLANNING_MAX_TURNS,
      executeTool: async (name, toolInput) => {
        const loaded = await skillLoader.execute(name, toolInput);
        if (loaded !== null) return loaded;
        if (isSkillTool(name)) return executeSkillTool(name, toolInput, { role: "grantmaker" });
        if (name === WEB_SEARCH_TOOL_NAME && webSearch.execute) {
          return webSearch.execute(toolInput);
        }
        // The report channel first (#366): null means "not my tool".
        const report = await reportTools.execute(name, toolInput);
        if (report !== null) return report;
        const candidate = await candidateTools.execute(name, toolInput);
        if (candidate !== null) return candidate;
        const finding = await findingTools.execute(name, toolInput);
        if (finding !== null) return finding;
        const connection = await connectionTools.execute(name, toolInput);
        if (connection !== null) return connection;
        // Each node a read returns carries the open actions on it (executeGraphReadTool).
        const graphRead = await executeGraphReadTool(name, toolInput);
        if (graphRead !== null) return graphRead;
        const sqlOut = await executeSqlTool(name, toolInput);
        if (sqlOut !== null) return sqlOut;
        const feedItems = await executeFeedItemsTool(name, toolInput);
        if (feedItems !== null) return feedItems;
        const sessionFiles = await executeSessionFilesTool(name, toolInput);
        if (sessionFiles !== null) return sessionFiles;
        const mandateTool = await mandateTools.execute(name, toolInput);
        if (mandateTool !== null) return annotateOpenActions(name, mandateTool, grant.id);
        if (name === LIST_REQUESTS_TOOL.name) {
          return (await executeKindTool(name, toolInput, { role: "grantmaker", model }))!;
        }
        if (name === "submit_plan") {
          const raw = toolInput as unknown as Partial<GrantorPlan>;
          const items = Array.isArray(raw.items) ? (raw.items as PlanItem[]) : [];
          const strategy = String(raw.strategy ?? "").trim();
          if (strategy.length > STRATEGY_MAX_CHARS) {
            return JSON.stringify({
              success: false,
              problem: `strategy is ${strategy.length} characters; the funder's note is at most ${STRATEGY_MAX_CHARS}`,
            });
          }
          if (!strategy) {
            return JSON.stringify({
              success: false,
              problem: "strategy is required: the funder reads it before approving",
            });
          }
          const problem = validatePlanItems(items);
          if (problem) return JSON.stringify({ success: false, problem });
          // A backstop, not a quote: a plan whose least possible cost
          // already overruns the escrow never reaches the funder. formalize,
          // attempt_proof and sweep are priced by the ledger at run time and
          // bounded by the escrow there.
          const floor = await planCostFloorOwls(items);
          if (floor.floor_owls > budgetOwls) {
            return JSON.stringify({
              success: false,
              problem:
                `the plan's items cost at least ${floor.floor_owls} owls against ` +
                `${budgetOwls} escrowed (each assess, reassess, or deepen item at its ` +
                `budget_owls or one Steward pass on its variant: standard ` +
                `${floor.per_item_owls.steward_pass}, strong ${floor.per_item_owls.steward_pass_strong}; ` +
                `one ingestion per ingest item at ${floor.per_item_owls.ingest}); trim it`,
            });
          }
          plan = {
            strategy,
            // The validated items in their stored form, focus included
            // (#684): a whitelist here once dropped it.
            items: normalizePlanItems(items, { by: "grantmaker_planning" }),
          };
          return JSON.stringify({
            success: true,
            accepted_items: items.length,
            floor_owls: floor.floor_owls,
            note:
              "Plan recorded for the funder's approval. If your workspace " +
              "is not current, update it now; then finish.",
          });
        }
        return JSON.stringify({ error: `unknown tool ${name}` });
      },
    })
  );

  if (!plan) {
    throw new Error("Planning pass ended without submitting a plan");
  }
  return plan;
}
