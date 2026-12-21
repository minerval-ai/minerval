/**
 * Dispute Arbitrator agent.
 *
 * Handles escalated reviews, appeals, and complex disputes that require
 * deeper analysis. Acts through tools -- no structured return value.
 */
import { toolUseLoop } from "../client.js";
import { frontierEffort } from "../models.js";
import { getDisputeArbitratorSystemPromptBlocks } from "../prompts/dispute-arbitrator.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import { domainsForContribution } from "./skill-selection.js";
import {
  getGovernanceToolDefinitions,
  executeGovernanceTool,
} from "../tools/governance-tools.js";
import {
  getArbitratorToolDefinitions,
  executeArbitratorTool,
} from "../tools/arbitrator-tools.js";
import { loadConfig } from "../../config.js";
import { withAgent, withDefaultPassBudget, withSkills } from "../usage-context.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { executeSqlTool, getSqlToolDefinition } from "../tools/sql-tools.js";
import { createConnectionTools, withConnectionsBlock } from "../tools/connection-tools.js";
import { createFindingTools } from "../tools/finding-tools.js";
import { createResearchTools } from "../tools/research-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeSessionFilesTool, getSessionFilesToolDefinition } from "../tools/session-files-tool.js";
import { executeNodeProposalTool, getNodeProposalToolDefinition } from "../tools/node-proposal-tools.js";
import { executeInstanceTool, getInstanceToolDefinitions } from "../tools/instance-tools.js";
import { RUN_TURN_GUARD, turnBudgetLine } from "../prompts/turn-budget.js";
import { listSkills } from "../prompts/skills.js";
import {
  executeSkillTool,
  getActiveSkillToolDefinitions,
  isSkillTool,
} from "../tools/skill-tools.js";
import { createWebSearch, WEB_SEARCH_TOOL_NAME } from "../tools/web-search-tool.js";
import { executeReadPage, getReadPageToolDefinition } from "../tools/read-page-tool.js";
import {
  isPlatformFaultReason,
  PlatformFaultStop,
  type PlatformFaultReason,
} from "../../services/deployment-fault.js";

// Tag every LLM call in this agent for the per-token meter (#70); the
// wrapper keeps attribution correct for any call site.
// An arbitration works to a budget it is shown (#712).
export function runArbitration(
  input: Parameters<typeof runArbitrationImpl>[0]
): ReturnType<typeof runArbitrationImpl> {
  return withAgent("dispute_arbitrator", () =>
    withDefaultPassBudget(
      {
        microUsd: loadConfig().arbitrationBudgetUsd * 1_000_000,
        source: "the ceiling for one arbitration",
      },
      () => runArbitrationImpl(input)
    )
  );
}

async function runArbitrationImpl(input: {
  contributionId: string;
  trigger: string;
  appealId?: string;
  model?: string;
}): Promise<void> {
  const config = loadConfig();
  // Arbitration is the highest-stakes governance call, so it has its own model
  // knob (ARBITRATION_MODEL) rather than sharing governanceModel with the
  // reviewer and auditor. Production sets this to Opus 4.8.
  const model = input.model ?? config.arbitrationModel;

  // Every agent carries the report channel (#366).
  const reportTools = createReportTools({ model });
  const candidateTools = createCandidateTools();
  // ...and the finding channel (#394), the same shape without a cap.
  const findingTools = createFindingTools({ model });

  // Skills load on demand; the contribution's target claim points to the
  // domain skills that cover its subject (an intake proposal has none).
  const skillLoader = createSkillLoadTools("dispute-arbitrator", {
    domains: await domainsForContribution(input.contributionId),
  });

  // "Read the evidence" needs a way to open it (#694): the tools the skills
  // declare for this role (provenance_read_source among them), and the open
  // web for a citation the graph does not hold.
  const webSearch = createWebSearch(model);

  // The systems this deployment is connected to, where an administrator
  // offered them to this role. A dispute may turn on what an organization's systems hold.
  // Read, never kept: a judgment that should rest on a reading is recorded
  // by an agent that keeps it (tools/connection-tools.ts).
  const connectionTools = await createConnectionTools({ config, role: "dispute_arbitrator", keeps: false });
  const researchTools = createResearchTools();
  const tools = [
    ...connectionTools.definitions,
    ...getGovernanceToolDefinitions(),
    ...getArbitratorToolDefinitions(),
    getReadPageToolDefinition(),
    // The graph's views, as every agent reads them (skills/sql): a
    // contributor's record, or how a claim's history ran, is a query.
    getSqlToolDefinition(),
    getFeedItemsToolDefinition(), getSessionFilesToolDefinition(),
    getNodeProposalToolDefinition(),
    // The instance tools: a source this run reads that states a node is
    // recorded on that node, and its Steward curates the set (instance-tools.ts).
    ...getInstanceToolDefinitions(),
    ...researchTools.definitions,
    webSearch.tool,
    ...skillLoader.definitions,
    ...getActiveSkillToolDefinitions(listSkills(), "dispute-arbitrator"),
    ...reportTools.definitions, ...candidateTools.definitions, ...findingTools.definitions,
  ];

  const system = withConnectionsBlock(getDisputeArbitratorSystemPromptBlocks(), connectionTools);

  // Money bounds the run (#712); the turn cap only halts a loop that has
  // stopped spending (CLAUDE.md, "Prefer money to counts").
  const ARBITRATION_MAX_TURNS = RUN_TURN_GUARD;
  // The ids, the trigger and the budget only: how to arbitrate is the role
  // prompt's. The step list that used to sit here had drifted from it
  // ("analyze policies", flag_for_human_review over the human_review
  // outcome) (#708).
  let userMessage = `Arbitrate contribution ${input.contributionId}.

Trigger: ${input.trigger}`;

  if (input.appealId) {
    userMessage += `\nAppeal ID: ${input.appealId} (pass it to record_arbitration_decision; recording it resolves the appeal)`;
  }

  userMessage += `

${turnBudgetLine(ARBITRATION_MAX_TURNS)}${skillLoader.pointerNote}`;

  // A platform fault that stopped record_arbitration_decision (#980: the
  // Matcher's provider out of credits on an overturn's intake
  // materialization). Nothing was recorded and the next attempt is the
  // queue's, not this run's: the run ends before another turn, and the
  // pipeline gives the attempt back.
  let fault: PlatformFaultReason | null = null;
  const stopOnFault = () => {
    if (fault) throw new PlatformFaultStop(fault, "arbitration");
  };

  await withSkills([], () => toolUseLoop({
    initialMessages: [{ role: "user", content: userMessage }],
    tools,
    system,
    model,
    ...frontierEffort(model),
    // Headroom, not a budget: thinking is always on for this agent tier and
    // counts against max_tokens, and toolUseLoop treats a max_tokens stop as
    // terminal — a truncated final turn loses the run's work. 16384 matches
    // the extractor's post-incident ceiling; pacing belongs to the iteration
    // budget notice, not this cap.
    maxTokens: 16384,
    maxIterations: ARBITRATION_MAX_TURNS,
    beforeTurn: stopOnFault,
    executeTool: async (name, toolInput) => {
      if (name === WEB_SEARCH_TOOL_NAME && webSearch.execute) return webSearch.execute(toolInput);
      const page = await executeReadPage(name, toolInput);
      if (page !== null) return page;
      const loaded = await skillLoader.execute(name, toolInput);
      if (loaded !== null) return loaded;
      if (isSkillTool(name)) return executeSkillTool(name, toolInput, { role: "dispute-arbitrator" });
      // The report channel first (#366): null means "not my tool".
      const report = await reportTools.execute(name, toolInput);
      if (report !== null) return report;
      const candidate = await candidateTools.execute(name, toolInput);
      if (candidate !== null) return candidate;
      const sql = await executeSqlTool(name, toolInput);
      if (sql !== null) return sql;
      const feedItems = await executeFeedItemsTool(name, toolInput);
      if (feedItems !== null) return feedItems;
      const sessionFiles = await executeSessionFilesTool(name, toolInput);
      if (sessionFiles !== null) return sessionFiles;
      const research = await researchTools.execute(name, toolInput);
      if (research !== null) return research;
      const node = await executeNodeProposalTool(name, toolInput, { role: "dispute_arbitrator" });
      if (node !== null) return node;
      const instance = await executeInstanceTool(name, toolInput, { role: "dispute_arbitrator", model, trigger: "dispute_arbitration" });
      if (instance !== null) return instance;
      const connection = await connectionTools.execute(name, toolInput);
      if (connection !== null) return connection;
      const finding = await findingTools.execute(name, toolInput);
      if (finding !== null) return finding;
      const governanceTools = getGovernanceToolDefinitions().map((t) => t.name);
      if (governanceTools.includes(name)) {
        return executeGovernanceTool(name, toolInput);
      }
      const output = await executeArbitratorTool(name, toolInput);
      if (name === "record_arbitration_decision") {
        try {
          const parsed = JSON.parse(output) as { platform_fault?: unknown };
          fault = isPlatformFaultReason(parsed.platform_fault) ? parsed.platform_fault : null;
        } catch {
          fault = null;
        }
      }
      return output;
    },
  }));
  // The fault came on the run's last turn, so no turn followed to stop it.
  stopOnFault();
}
