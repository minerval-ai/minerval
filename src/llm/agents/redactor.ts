/**
 * The Redactor: one run on one page that is to be shown below its label
 * (prompts/redactor.ts; services/release-service.ts).
 *
 * The run works at the page's label, which is the label of its ledger row
 * (workers/engine-executor.ts). It is told its budget and its turn guard in
 * its task message, like every agent, and works under no other limit: how
 * many passages it removes is bounded by what the work is paid.
 *
 * Besides its tools at the gate it has the tools every agent has (CLAUDE.md,
 * "Constraints on agents"): the open web, the graph's reads and SQL, skills,
 * the issue and finding channels, research runs, feed items,
 * propose_node and the instance tools. It reads text at the page's label, as every agent at that
 * label does. An administrator who wants its runs kept off the open web
 * names the role in fetches.web_tools_off_for (web-tools-off.ts), which
 * holds any role's runs, this one's among them.
 */
import type { ToolUnion } from "@anthropic-ai/sdk/resources/messages.js";
import { toolUseLoop } from "../client.js";
import { loadConfig } from "../../config.js";
import { getRedactorSystemPromptBlocks } from "../prompts/redactor.js";
import { listSkills } from "../prompts/skills.js";
import { RUN_TURN_GUARD, turnBudgetLine } from "../prompts/turn-budget.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { createFindingTools } from "../tools/finding-tools.js";
import { createResearchTools } from "../tools/research-tools.js";
import { createWebTools } from "../tools/web-tools.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import { executeSkillTool, getActiveSkillToolDefinitions, isSkillTool } from "../tools/skill-tools.js";
import { executeGovernanceTool, getGovernanceToolDefinitions } from "../tools/governance-tools.js";
import { executeSqlTool, getSqlToolDefinition } from "../tools/sql-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeCommissionedSessionTools, getCommissionedSessionToolDefinitions } from "../tools/commissioned-session-tools.js";
import { executeNodeProposalTool, getNodeProposalToolDefinition } from "../tools/node-proposal-tools.js";
import { executeInstanceTool, getInstanceToolDefinitions } from "../tools/instance-tools.js";
import { createConnectionTools, withConnectionsBlock } from "../tools/connection-tools.js";
import { executeRedactorTool, getRedactorToolDefinitions } from "../tools/redactor-tools.js";
import { withAgent, withSkills } from "../usage-context.js";

/** What the Redactor is told at the start of a run. */
export function redactorTaskMessage(): string {
  return (
    `Something written at this label is going to readers who may not read it. You are at the gate, under the policy ` +
    `for that boundary. The policy protects what those readers do not already have: look_at_destination shows what ` +
    `is already where they read.\n\n` +
    `Read the policy (get_redaction_policy) and the item (get_page_to_redact), remove what a category covers ` +
    `(redact), hold or delay what a removal cannot protect (hold_part, delay_part), ask a person to decide what the ` +
    `policy's guidelines send to one or what is a close call (refer_to_person), and end with finish_redaction. ` +
    `A run that ends without finish_redaction leaves the item waiting to be redacted again.\n\n` +
    turnBudgetLine(RUN_TURN_GUARD)
  );
}

/**
 * The tools every agent has that read and write nothing: the open web, the
 * graph's reads and SQL, feed items, research runs and load_skill. Shared by
 * the run below and a trial of the Redactor (redactor-trial-service.ts),
 * which records nothing and so has these and its tools at the gate alone.
 */
export function createRedactorReadTools(model: string): {
  definitions: ToolUnion[];
  pointerNote: string;
  execute: (name: string, input: Record<string, unknown>) => Promise<string | null>;
} {
  const webTools = createWebTools(model);
  const skillLoader = createSkillLoadTools("redactor");
  // Read only: get_research_run; with no mandate it funds nothing.
  const researchTools = createResearchTools();
  const governanceNames = new Set(getGovernanceToolDefinitions().map((t) => t.name));
  return {
    definitions: [
      ...webTools.definitions,
      ...getGovernanceToolDefinitions(),
      getSqlToolDefinition(),
      getFeedItemsToolDefinition(), ...getCommissionedSessionToolDefinitions(),
      ...researchTools.definitions,
      ...skillLoader.definitions,
    ],
    pointerNote: skillLoader.pointerNote,
    async execute(name, input) {
      const web = await webTools.execute(name, input);
      if (web !== null) return web;
      const loaded = await skillLoader.execute(name, input);
      if (loaded !== null) return loaded;
      if (governanceNames.has(name)) return executeGovernanceTool(name, input);
      const sql = await executeSqlTool(name, input);
      if (sql !== null) return sql;
      const feedItems = await executeFeedItemsTool(name, input);
      if (feedItems !== null) return feedItems;
      const sessionFiles = await executeCommissionedSessionTools(name, input);
      if (sessionFiles !== null) return sessionFiles;
      return researchTools.execute(name, input);
    },
  };
}

export function runRedactor(input: { pageId: string; model?: string }): Promise<void> {
  return withAgent("redactor", async () => {
    const config = loadConfig();
    // Its own setting (REDACTOR_MODEL), and the Steward's model where that
    // is unset: it reads a Steward's page and has to see what a passage
    // gives away as well as the writer could have. Audit, which checks its
    // work, has a setting of its own, so the two need not share a model.
    const model = input.model ?? (config.redactorModel || config.stewardModel);
    const { releasePage } = await import("../../services/release-service.js");
    const page = await releasePage(input.pageId);
    if (!page) throw new Error(`No page ${input.pageId} is read at this run's label.`);
    const reportTools = createReportTools({ model });
    const candidateTools = createCandidateTools();
    const findingTools = createFindingTools({ model });
    const readTools = createRedactorReadTools(model);
    const skillTools = getActiveSkillToolDefinitions(listSkills(), "redactor");
    // A connection's reading tools only where an administrator ticked the
    // Redactor on it: a new connection is not offered to it, since it
    // decides what leaves and works from the page and the sources it rests
    // on (CONNECTION_ROLE_INFO in src/connections.ts). Read, never kept.
    const connectionTools = await createConnectionTools({ config, role: "redactor", keeps: false });
    let finished = false;
    await withSkills([], () =>
      toolUseLoop({
        initialMessages: [{ role: "user", content: redactorTaskMessage() + readTools.pointerNote }],
        tools: [
          ...getRedactorToolDefinitions(),
          ...readTools.definitions,
          getNodeProposalToolDefinition(),
          // The instance tools: a source this run reads that states a node is
          // recorded on that node, and its Steward curates the set (instance-tools.ts).
          ...getInstanceToolDefinitions(),
          ...skillTools,
          ...reportTools.definitions, ...candidateTools.definitions,
          ...findingTools.definitions,
          ...connectionTools.definitions,
        ],
        system: withConnectionsBlock(getRedactorSystemPromptBlocks(), connectionTools),
        model,
        maxTokens: 16384,
        maxIterations: RUN_TURN_GUARD,
        // The run's work is over once the page is fingerprinted or found unable to cross.
        onFinalTool: () => (finished ? { note: "The redaction is recorded." } : null),
        executeTool: async (name, toolInput) => {
          const report = await reportTools.execute(name, toolInput);
          if (report !== null) return report;
          const candidate = await candidateTools.execute(name, toolInput);
          if (candidate !== null) return candidate;
          const finding = await findingTools.execute(name, toolInput);
          if (finding !== null) return finding;
          const read = await readTools.execute(name, toolInput);
          if (read !== null) return read;
          if (isSkillTool(name)) return executeSkillTool(name, toolInput, { role: "redactor" });
          const node = await executeNodeProposalTool(name, toolInput, { role: "redactor" });
          if (node !== null) return node;
          const instance = await executeInstanceTool(name, toolInput, { role: "redactor", model, trigger: "redaction" });
          if (instance !== null) return instance;
          const connection = await connectionTools.execute(name, toolInput);
          if (connection !== null) return connection;
          return executeRedactorTool(name, toolInput, { pageId: input.pageId, model, onFinished: () => (finished = true) });
        },
      })
    );
  });
}
