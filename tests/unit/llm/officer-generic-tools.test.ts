import { describe, it, expect, vi } from "vitest";

// A program officer has the tools every agent has (CLAUDE.md, "Constraints on
// agents"): read_page and web_search, so it can open a source before
// commissioning its ingest as its operating policy may ask (#1389, #1406), and
// load_skill, which its role prompt and query_sql's description send it to
// (#1412).

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));

import { createOfficerGenericTools, getOfficerToolDefinitions } from "../../../src/llm/agents/program-officer.js";
import { getProgramOfficerSystemPrompt } from "../../../src/llm/prompts/program-officer.js";
import { createWebTools } from "../../../src/llm/tools/web-tools.js";

const names = (defs: Array<{ name?: string }>) => defs.map((d) => d.name);

describe("the officer's generic tools", () => {
  it("offers web_search, read_page and load_skill beside the officer's own", () => {
    const generic = createOfficerGenericTools("openai/gpt-6-luna", []);
    expect(names(generic.definitions)).toEqual(expect.arrayContaining(["web_search", "read_page", "load_skill"]));
    // None of them collides with an officer tool.
    const own = new Set(names(getOfficerToolDefinitions("officer")));
    expect(names(generic.definitions).filter((n) => own.has(n!))).toEqual([]);
    // The Grantmaker's workspace is not the officer's.
    expect(names(generic.definitions)).not.toContain("update_workspace");
  });

  it("loads the skills its prompt's catalog lists, the SQL skill among them", async () => {
    expect(getProgramOfficerSystemPrompt()).toMatch(/load_skill/);
    const generic = createOfficerGenericTools("openai/gpt-6-luna", []);
    const sql = await generic.execute("load_skill", { name: "sql" });
    expect(sql).toMatch(/^# Method skill: /);
    expect(await generic.execute("decide_petitions", {})).toBeNull();
  });

  it("points to the skills the mandate names", () => {
    expect(createOfficerGenericTools("openai/gpt-6-luna", ["mathematics"]).pointerNote).toMatch(/\(mathematics\)/);
    expect(createOfficerGenericTools("openai/gpt-6-luna", []).pointerNote).toBe("");
  });

  it("offers the whole lookout set, for the mandate's own lookouts, to an officer as to the Grantmaker", () => {
    for (const role of ["officer", "grantmaker"] as const) {
      expect(names(getOfficerToolDefinitions(role))).toEqual(
        expect.arrayContaining(["post_lookout", "update_lookout", "add_feed", "update_feed", "poke_lookout", "list_lookouts", "lookout_report", "feed_report"])
      );
    }
  });

  it("tells the officer a held item comes back with what the runs it named came to", () => {
    const hold = getOfficerToolDefinitions("officer").find((t) => t.name === "hold")!;
    expect(hold.description).toMatch(/for each run named, how it ended, what it spent and what came of it/);
  });
});

describe("createWebTools", () => {
  it("is the search and the page reader together, the server search left to the model's turn", async () => {
    const server = createWebTools("claude-sonnet-5");
    expect(names(server.definitions)).toEqual(["web_search", "read_page"]);
    expect(await server.execute("web_search", { query: "x" })).toBeNull();
    expect(await server.execute("get_claim", {})).toBeNull();
    const client = createWebTools("openai/gpt-6-luna");
    expect((client.definitions[0] as { description?: string }).description).toMatch(/Search the open web/);
  });
});
