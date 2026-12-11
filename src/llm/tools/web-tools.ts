/**
 * The open web, as one pair: web_search to find a page and read_page to
 * read it. A search hit is a snippet, and a page found is worth little
 * unopened (#333), so an agent given one is given both.
 *
 * Every agent has them unless a reason written beside the exclusion says
 * otherwise (CLAUDE.md, "Constraints on agents"). Roles that had neither,
 * with no reason written, are given them here: the program officer, whose
 * operating policy may ask it to open a source before commissioning its
 * ingest (#1389, #1406), and the Audit Agent, the Consistency Checker and
 * the Curator, who check what an assessment or a node rests on.
 *
 * Both are metered against the run's budget: a search through its fee or
 * OpenRouter's reported cost, declined when the budget cannot cover it
 * (web-search-tool.ts); a page through the run's own reading of it. Where
 * a deployment holds private runs to addresses they were given
 * (services/given-addresses.ts), both follow that rule as they do for
 * every other agent.
 *
 * Null-delegate convention: `execute` returns null for any other tool name.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { createWebSearch, WEB_SEARCH_TOOL_NAME } from "./web-search-tool.js";
import { executeReadPage, getReadPageToolDefinition } from "./read-page-tool.js";

export interface WebTools {
  definitions: Anthropic.Messages.ToolUnion[];
  execute(name: string, input: Record<string, unknown>): Promise<string | null>;
}

export function createWebTools(model: string): WebTools {
  const webSearch = createWebSearch(model);
  return {
    definitions: [webSearch.tool, getReadPageToolDefinition()],
    async execute(name, input) {
      // The server tool runs inside the model's turn: nothing to execute.
      if (name === WEB_SEARCH_TOOL_NAME) return webSearch.execute ? webSearch.execute(input) : null;
      return executeReadPage(name, input);
    },
  };
}
