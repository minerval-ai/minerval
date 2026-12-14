/**
 * The graph as an eval session reads it (docs/eval-sessions.md, "The
 * graph"): the Researcher's read tools, served to the session's Claude Code
 * by the gateway as an MCP server.
 *
 * A session is an instrument, so it reaches the graph the way an
 * instrument does, as an agent in its own run: every call runs inside the
 * session's run, at its label, is recorded as a step of that run, and what
 * a call costs (read-only SQL's database time) is charged to the session's
 * budget. Nothing here acts as a person, and nothing writes to the graph:
 * what the session found reaches the graph as its report, which the worker
 * files as a source on the claims the session bears on.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { executeGraphReadTool, getGraphReadToolDefinitions } from "../llm/tools/graph-read-tools.js";
import { executeSqlTool, getSqlToolDefinition } from "../llm/tools/sql-tools.js";
import { createResearcherReadTools } from "../llm/tools/researcher-read-tools.js";
import { createReportTools } from "../llm/tools/report-tools.js";

export interface EvalGraphTools {
  definitions: Anthropic.Tool[];
  /** The tool's result as text; a name not offered is refused. */
  call(name: string, input: Record<string, unknown>): Promise<string>;
}

export function createEvalGraphTools(options: { model?: string } = {}): EvalGraphTools {
  const graphReads = getGraphReadToolDefinitions();
  const readTools = createResearcherReadTools({ requests: true });
  const reportTools = createReportTools({ model: options.model });
  const definitions: Anthropic.Tool[] = [
    ...graphReads,
    ...readTools.definitions,
    getSqlToolDefinition(),
    ...reportTools.definitions,
  ];
  const offered = new Set(definitions.map((t) => t.name));
  const graphReadNames = new Set(graphReads.map((t) => t.name));

  const call = async (name: string, input: Record<string, unknown>): Promise<string> => {
    if (!offered.has(name)) return JSON.stringify({ success: false, message: `${name} is not one of this session's graph tools.` });
    const out =
      (graphReadNames.has(name) ? await executeGraphReadTool(name, input) : null) ??
      (await readTools.execute(name, input)) ??
      (await executeSqlTool(name, input)) ??
      (await reportTools.execute(name, input));
    if (out === null) return JSON.stringify({ success: false, message: `${name} could not be run.` });
    return typeof out === "string" ? out : JSON.stringify(out);
  };
  return { definitions, call };
}
