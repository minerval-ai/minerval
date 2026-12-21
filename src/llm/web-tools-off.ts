/**
 * Roles an administrator keeps off the open web (fetches.web_tools_off_for,
 * WEB_TOOLS_OFF_FOR; docs/egress.md, "Roles kept off the open web").
 *
 * Every agent is offered web_search and the tools that read the open web
 * (isOpenWebTool: read_page, view_image, read_arxiv_source, read_listing,
 * check_doi, recent_retractions). A deployment may name roles whose runs are
 * offered none of them: the toolset is filtered in the LLM client
 * (client.ts), as for a service not cleared for the run's label, so no
 * agent's own code has to know, and the run's first message says which
 * tools are off and why (CLAUDE.md: a limit is stated to the agent it
 * binds, with its reason). The setting is read at each run's start, so a
 * change applies to the next run.
 *
 * A tool that reaches the web only as part of something else stays in the
 * toolset (provenance_read_source reads a source's stored text, and fetches
 * it when the graph holds none; add_feed, read_item). Its fetch is refused
 * instead, at the one place every fetch passes (fetchPublicBytes in
 * src/services/url-guard.ts), with WebFetchOffError, and the run's first
 * message says that too.
 *
 * A role is named by its agent key, the one its runs are recorded under
 * (withAgent): steward for every Steward, redactor, audit, curator, and so
 * on. Empty, the starting value: every role has the open web.
 */
import { loadConfig } from "../config.js";
import { getUsageContext } from "./usage-context.js";
import { isOpenWebTool } from "./uncleared-services-note.js";

/** Whether this run's role is one an administrator kept off the open web. */
export function webToolsOffHere(config: { webToolsOffFor?: readonly string[] } = loadConfig()): boolean {
  const agent = getUsageContext().agent;
  return !!agent && (config.webToolsOffFor ?? []).includes(agent);
}

/**
 * `tools` without the open-web tools where this run's role is kept off the
 * open web, and the names taken out. The same array, and none, otherwise.
 */
export function withoutWebToolsOffHere<T extends object>(
  tools: T[],
  config?: { webToolsOffFor?: readonly string[] }
): { tools: T[]; removed: string[] } {
  if (!webToolsOffHere(config)) return { tools, removed: [] };
  const removed = tools.filter(isOpenWebTool).map((t) => String((t as { name?: unknown }).name));
  return removed.length === 0 ? { tools, removed } : { tools: tools.filter((t) => !isOpenWebTool(t)), removed };
}

/** A fetch refused because the run's role is kept off the open web. */
export class WebFetchOffError extends Error {
  constructor(readonly url: string) {
    super(
      `Nothing was fetched from ${url}: an administrator of this deployment has kept this role's runs off the ` +
        `open web, so no tool fetches a page for them. A source whose text the graph already holds can still be read.`
    );
    this.name = "WebFetchOffError";
  }
}

/** Refuse a fetch in a run whose role is kept off the open web. */
export function assertWebFetchAllowedHere(url: string, config?: { webToolsOffFor?: readonly string[] }): void {
  if (webToolsOffHere(config)) throw new WebFetchOffError(url);
}

/** The passage a run is told when its open-web tools were taken out; "" when none were. */
export function webToolsOffNote(removed: readonly string[]): string {
  if (removed.length === 0) return "";
  return (
    `An administrator of this deployment has kept this role's runs off the open web, so that what they read ` +
    `does not leave in a search or a fetch: ${removed.join(", ")} ${removed.length === 1 ? "is" : "are"} not in ` +
    `your toolset, although your instructions or a skill may mention ${removed.length === 1 ? "it" : "them"}. ` +
    `A tool that would fetch a page as part of its work is refused the fetch: provenance_read_source reads a ` +
    `source whose text the graph holds, and not one it would have to fetch.`
  );
}
