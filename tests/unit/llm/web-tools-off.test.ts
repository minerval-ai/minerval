/**
 * Roles an administrator keeps off the open web (fetches.web_tools_off_for;
 * src/llm/web-tools-off.ts): a run of a named role is offered no web search
 * and no tool that reads the open web, and its first message says which
 * tools are off and why. Every other role's toolset is sent as given.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

const mocks = vi.hoisted(() => ({
  completeWithTools: vi.fn(),
  recordAgentStep: vi.fn(),
}));

vi.mock("../../../src/llm/providers/index.js", () => ({
  getAdapter: () => ({
    name: "anthropic",
    completeWithTools: mocks.completeWithTools,
    completeWithToolsStreaming: vi.fn(),
    complete: vi.fn(),
    completeStructured: vi.fn(),
  }),
}));

vi.mock("../../../src/services/trace-service.js", () => ({
  recordAgentStep: mocks.recordAgentStep,
  markRunPrivate: vi.fn(),
  startAgentRun: vi.fn(() => null),
  finishAgentRun: vi.fn(),
  recordMode: () => false,
}));

vi.mock("../../../src/llm/budget-tracker.js", () => ({ checkBudget: vi.fn() }));

import { toolUseLoop } from "../../../src/llm/client.js";
import { runWithUsageContext } from "../../../src/llm/usage-context.js";
import { loadConfig } from "../../../src/config.js";
import { webToolsOffHere, webToolsOffNote, withoutWebToolsOffHere, WebFetchOffError } from "../../../src/llm/web-tools-off.js";
import { fetchPublicBytes } from "../../../src/services/url-guard.js";

const deployment = loadConfig() as { webToolsOffFor: string[] };
const loaded = deployment.webToolsOffFor;
afterAll(() => {
  deployment.webToolsOffFor = loaded;
});

const tool = (name: string) => ({ name, description: name, input_schema: { type: "object" as const } });
const TOOLS = [tool("get_claim"), { type: "web_search_20250305", name: "web_search" }, tool("read_page"), tool("check_doi"), tool("redact")];

const finalTurn = {
  content: "done",
  model: "m",
  usage: { inputTokens: 1, outputTokens: 1 },
  stopReason: "end_turn",
  toolUses: [],
  rawContent: [{ type: "text", text: "done" }],
};

beforeEach(() => {
  mocks.completeWithTools.mockReset();
  mocks.recordAgentStep.mockReset();
  deployment.webToolsOffFor = [];
});

describe("the filter and its note", () => {
  it("takes the open-web tools out for a named role only", () => {
    const off = { webToolsOffFor: ["redactor"] };
    runWithUsageContext({ agent: "redactor" }, () => {
      expect(webToolsOffHere(off)).toBe(true);
      const { tools, removed } = withoutWebToolsOffHere(TOOLS, off);
      expect(tools.map((t) => t.name)).toEqual(["get_claim", "redact"]);
      expect(removed).toEqual(["web_search", "read_page", "check_doi"]);
    });
    runWithUsageContext({ agent: "steward" }, () => {
      expect(webToolsOffHere(off)).toBe(false);
      expect(withoutWebToolsOffHere(TOOLS, off)).toEqual({ tools: TOOLS, removed: [] });
    });
    // Outside an agent run nothing is taken out.
    expect(withoutWebToolsOffHere(TOOLS, off).removed).toEqual([]);
  });

  it("names the tools taken out and says why, and says nothing when none were", () => {
    expect(webToolsOffNote([])).toBe("");
    expect(webToolsOffNote(["web_search", "read_page"])).toMatch(
      /^An administrator of this deployment has kept this role's runs off the open web, so that what they read does not leave in a search or a fetch: web_search, read_page are not in your toolset/
    );
    expect(webToolsOffNote(["read_page"])).toMatch(/read_page is not in your toolset, although your instructions or a skill may mention it\. /);
    expect(webToolsOffNote(["read_page"])).toMatch(
      /provenance_read_source reads a source whose text the graph holds, and not one it would have to fetch\.$/
    );
  });
});

describe("in the tool loop", () => {
  async function run(agent: string): Promise<{ tools: string[]; first: string }> {
    let sent: { tools: Array<{ name: string }>; messages: Anthropic.MessageParam[] } | null = null;
    mocks.completeWithTools.mockImplementation(async (options: typeof sent) => {
      sent = structuredClone(options);
      return finalTurn;
    });
    await runWithUsageContext({ agent }, () =>
      toolUseLoop({
        initialMessages: [{ role: "user", content: "go" }],
        tools: TOOLS as Anthropic.Messages.ToolUnion[],
        system: "the constitution",
        executeTool: async () => "x",
      })
    );
    return { tools: sent!.tools.map((t) => t.name), first: JSON.stringify(sent!.messages[0]) };
  }

  it("offers a named role's run no open-web tool and tells it so; another role keeps them", async () => {
    deployment.webToolsOffFor = ["redactor"];
    const kept = await run("redactor");
    expect(kept.tools).toEqual(["get_claim", "redact"]);
    expect(kept.first).toContain("kept this role's runs off the open web");
    const other = await run("steward");
    expect(other.tools).toEqual(["get_claim", "web_search", "read_page", "check_doi", "redact"]);
    expect(other.first).not.toContain("off the open web");
  });
});

describe("a fetch by any tool", () => {
  it("is refused in a named role's run before anything is sent, and goes ahead in another role's", async () => {
    deployment.webToolsOffFor = ["steward"];
    const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("page", { status: 200 }));
    try {
      await expect(
        runWithUsageContext({ agent: "steward" }, () => fetchPublicBytes("https://93.184.216.34/file.md"))
      ).rejects.toBeInstanceOf(WebFetchOffError);
      await expect(
        runWithUsageContext({ agent: "steward" }, () =>
          fetchPublicBytes("https://93.184.216.34/file.md", { notFromTheRun: "a lookup this code built" })
        )
      ).rejects.toThrow(/kept this role's runs off the open web/);
      expect(sent).not.toHaveBeenCalled();
      const body = await runWithUsageContext({ agent: "curator" }, () => fetchPublicBytes("https://93.184.216.34/file.md"));
      expect(body.bytes.toString()).toBe("page");
      expect(sent).toHaveBeenCalledTimes(1);
    } finally {
      sent.mockRestore();
    }
  });
});
