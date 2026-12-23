/**
 * The Domain Checker: judges whether a domain an organization's admin
 * controls is that of the organization the account's name names
 * (services/organization-domains.ts). Its prompt is in
 * prompts/domain-checker.ts.
 *
 * The shape is the request matcher's: a tool-use loop with one submit. The
 * agent returns its finding and writes nothing; the service records it.
 *
 * submit_domain_finding is offered to no other agent: it records this run's
 * conclusion on the one domain the run was opened on. Not offered here are
 * the tools that write to the graph (instances, nodes, findings) and
 * connections: the run reads a site put up by whoever is asking to be
 * believed, and its conclusion is about an account and never about a node.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { toolUseLoop } from "../client.js";
import { loadConfig } from "../../config.js";
import { withAgent } from "../usage-context.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { createWebTools } from "../tools/web-tools.js";
import { executeSqlTool, getSqlToolDefinition } from "../tools/sql-tools.js";
import { RUN_TURN_GUARD, turnBudgetLine } from "../prompts/turn-budget.js";
import { DOMAIN_REASON_MAX_CHARS, getDomainCheckPrompt, getDomainCheckerSystemPromptBlocks } from "../prompts/domain-checker.js";

export const DOMAIN_CHECKER_AGENT = "domain_checker";
export const SUBMIT_DOMAIN_FINDING = "submit_domain_finding";

export interface DomainFinding {
  theirs: boolean;
  reason: string;
}

const SUBMIT_TOOL: Anthropic.Tool = {
  name: SUBMIT_DOMAIN_FINDING,
  description:
    "Record whether the domain is that of the organization the name names, and finish. With theirs true the domain is " +
    "shown beside the name on the organization's public pages; with false it is not shown. The reason is shown to the " +
    `organization's members and kept in its log. A submission without a reason, or with one over ${DOMAIN_REASON_MAX_CHARS} characters, is ` +
    "refused with what to fix.",
  input_schema: {
    type: "object" as const,
    properties: {
      reason: { type: "string", description: "What was found, and where" },
      theirs: { type: "boolean", description: "Whether the domain was found to be that of the organization the name names" },
    },
    required: ["reason", "theirs"],
  },
};

/** A submission as a finding, or what is wrong with it. */
export function readFinding(input: Record<string, unknown>): { finding: DomainFinding } | { defect: string } {
  const reason = typeof input.reason === "string" ? input.reason.replace(/\s+/g, " ").trim() : "";
  // Only a real boolean shows a domain: "false" as a string is not a yes.
  if (typeof input.theirs !== "boolean") return { defect: "theirs must be true or false" };
  if (!reason) return { defect: "it gives no reason" };
  if (reason.length > DOMAIN_REASON_MAX_CHARS) {
    return { defect: `the reason is ${reason.length} characters; at most ${DOMAIN_REASON_MAX_CHARS}` };
  }
  return { finding: { theirs: input.theirs, reason } };
}

/** Judge one domain. Null when the run ended without a finding. */
export function runDomainChecker(input: { name: string; domain: string; model?: string }): Promise<DomainFinding | null> {
  return withAgent(DOMAIN_CHECKER_AGENT, async () => {
    // The Contribution Reviewer's model: like it, this is a gate that what
    // comes from outside passes, read against someone who may mean to deceive.
    const model = input.model ?? loadConfig().governanceModel;
    const reportTools = createReportTools({ model });
    const candidateTools = createCandidateTools();
    const webTools = createWebTools(model);
    let finding: DomainFinding | null = null;
    await toolUseLoop({
      initialMessages: [{ role: "user", content: `${getDomainCheckPrompt(input)}\n\n${turnBudgetLine(RUN_TURN_GUARD)}` }],
      tools: [
        ...webTools.definitions,
        getSqlToolDefinition(),
        ...candidateTools.definitions,
        SUBMIT_TOOL,
        ...reportTools.definitions,
      ],
      system: getDomainCheckerSystemPromptBlocks(),
      model,
      maxTokens: 8192,
      maxIterations: RUN_TURN_GUARD,
      executeTool: async (name, toolInput) => {
        const report = await reportTools.execute(name, toolInput);
        if (report !== null) return report;
        const web = await webTools.execute(name, toolInput);
        if (web !== null) return web;
        const candidate = await candidateTools.execute(name, toolInput);
        if (candidate !== null) return candidate;
        const sql = await executeSqlTool(name, toolInput);
        if (sql !== null) return sql;
        if (name === SUBMIT_DOMAIN_FINDING) {
          const read = readFinding(toolInput);
          if ("defect" in read) {
            return JSON.stringify({ success: false, message: `Not recorded: ${read.defect}. Fix it and call ${SUBMIT_DOMAIN_FINDING} again.` });
          }
          finding = read.finding;
          return JSON.stringify({ success: true });
        }
        return `Error: Unknown tool: ${name}`;
      },
      // A submission that can be recorded ends the run; a refused one goes
      // to executeTool, which says what to fix.
      onFinalTool: (name, toolInput) => {
        if (name !== SUBMIT_DOMAIN_FINDING) return null;
        const read = readFinding(toolInput);
        if ("defect" in read) return null;
        finding = read.finding;
        return finding;
      },
    });
    return finding;
  });
}
