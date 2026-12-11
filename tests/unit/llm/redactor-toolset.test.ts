/**
 * The Redactor has the tools every agent has beside its tools at the gate
 * (src/llm/agents/redactor.ts), and a trial of it those of them that write
 * nothing (createRedactorReadTools; services/redactor-trial-service.ts).
 */
import { describe, it, expect } from "vitest";
import { createRedactorReadTools } from "../../../src/llm/agents/redactor.js";

describe("the Redactor's read tools", () => {
  it("are the open web, the graph's reads and SQL, feed items, research runs and load_skill", () => {
    const names = createRedactorReadTools("claude-sonnet-5").definitions.map((t) => t.name);
    for (const name of ["web_search", "read_page", "get_claim_instances", "query_sql", "feed_items", "get_research_run", "load_skill"]) {
      expect(names, name).toContain(name);
    }
    // Nothing that writes: no proposal, report, finding or funding.
    for (const name of ["propose_node", "raise_issue", "note_finding", "fund_request", "commission"]) {
      expect(names, name).not.toContain(name);
    }
  });

  it("answers null for a tool not its own, so the gate's tools run after it", async () => {
    expect(await createRedactorReadTools("claude-sonnet-5").execute("redact", {})).toBeNull();
  });
});
