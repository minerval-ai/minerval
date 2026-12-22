/**
 * The request matcher (#1330): what its submit refuses, and what its prompt
 * carries. Its judgment is the model's; these are the checks around it.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));

const { script } = vi.hoisted(() => ({ script: { run: async (_opts: any): Promise<void> => {} } }));
vi.mock("../../../src/llm/client.js", () => ({
  toolUseLoop: vi.fn(async (opts: unknown) => {
    await script.run(opts);
    return { messages: [], finalResult: null };
  }),
}));
vi.mock("../../../src/services/embedding-service.js", () => ({ generateEmbedding: vi.fn(async () => [0.1, 0.2]) }));

import { matchesDefect, runRequestMatcher } from "../../../src/llm/agents/request-matcher.js";
import { generateEmbedding } from "../../../src/services/embedding-service.js";
import {
  getRequestMatcherSystemPromptBlocks,
  getRequestMatchingPrompt,
  MATCH_REASON_MAX_CHARS,
} from "../../../src/llm/prompts/request-matcher.js";

const A = "11111111-1111-4111-8111-111111111111";
const M = "22222222-2222-4222-8222-222222222222";
const shown = new Set([`account:${A}`, `mandate:${M}`]);
const none = { accountId: null, mandateId: null };

describe("submit_matches", () => {
  it("takes candidates a tool returned, each once, with a reason within the limit", () => {
    expect(matchesDefect([{ kind: "account", id: A, reason: "Their note says they keep it." }, { kind: "mandate", id: M, reason: "Its terms cover it." }], shown, none)).toBeNull();
    expect(matchesDefect([], shown, none)).toBeNull();
  });

  it("refuses, with what to fix, a candidate no tool returned, one named twice, the filer, or a reason missing or too long", () => {
    expect(matchesDefect([{ kind: "account", id: M, reason: "x" }], shown, none)).toMatch(/not shown by the task/);
    expect(matchesDefect([{ kind: "account", id: A, reason: "x" }, { kind: "account", id: A, reason: "y" }], shown, none)).toMatch(/a second time/);
    expect(matchesDefect([{ kind: "account", id: A, reason: "x" }], shown, { accountId: A, mandateId: null })).toMatch(/whoever filed/);
    expect(matchesDefect([{ kind: "mandate", id: M, reason: "x" }], shown, { accountId: null, mandateId: M })).toMatch(/whoever filed/);
    expect(matchesDefect([{ kind: "account", id: A, reason: "" }], shown, none)).toMatch(/no reason/);
    expect(matchesDefect([{ kind: "account", id: A, reason: "x".repeat(MATCH_REASON_MAX_CHARS + 1) }], shown, none)).toMatch(/at most/);
  });
});

describe("a matching run's searches", () => {
  const REQUEST = {
    id: "r1", ask: "Release the records.", why: "They decide it.", satisfiedBy: "The readings.",
    whoCould: null, addressedTo: null, bearsOnText: null, nodes: [], sources: [],
  };
  const down = new Error("the embedder is down");
  const runWith = async (outcomes: Array<Error | null>) => {
    const results: string[] = [];
    script.run = async (opts) => {
      for (const failure of outcomes) {
        if (failure) vi.mocked(generateEmbedding).mockRejectedValueOnce(failure);
        results.push(await opts.executeTool("search_candidates", { query: "meter records" }));
      }
      opts.onFinalTool("submit_matches", { matches: [], reasoning: "No one." });
    };
    return { decision: await runRequestMatcher({ request: REQUEST, exclude: none, nearby: [], model: "test-model" }), results };
  };

  it("tell the matcher when one ran on words alone, and the decision whether any ran by meaning", async () => {
    const failed = await runWith([down, down]);
    expect(failed.decision).toMatchObject({ submitted: true, meaningSearch: "failed" });
    expect(JSON.parse(failed.results[0]!).note).toMatch(/Search by meaning did not run/);

    expect((await runWith([down, null])).decision.meaningSearch).toBe("ran");
    const ran = await runWith([null, down]);
    expect(ran.decision.meaningSearch).toBe("ran");
    expect(JSON.parse(ran.results[0]!)).not.toHaveProperty("note");
    expect((await runWith([])).decision.meaningSearch).toBeNull();
  });
});

describe("the request matcher's prompt", () => {
  it("carries the constitution before the role, and the role cites the sections it works under", () => {
    const blocks = getRequestMatcherSystemPromptBlocks();
    const text = blocks.join("\n");
    expect(text.indexOf("Constitution")).toBeLessThan(text.indexOf("Your Role: Request Matcher"));
    for (const section of ["§VII.3", "§I.2", "§II.8", "§IV.5"]) expect(text).toContain(section);
  });

  it("gives the request as filed and the candidates near it, as retrieved and not judged", () => {
    const prompt = getRequestMatchingPrompt({
      request: {
        id: "r1",
        ask: "Release the meter records.",
        why: "They decide it either way.",
        satisfiedBy: "The monthly readings.",
        whoCould: "The plant's operator",
        addressedTo: null,
        bearsOnText: null,
        nodes: [{ id: "n1", text: "The plant produced 40 GWh in its first year." }],
        sources: [],
      },
      nearby: [{ kind: "account", id: A, name: "An analyst", why: "2 accepted contributions to these nodes" }],
    });
    expect(prompt).toContain("What would satisfy it: The monthly readings.");
    expect(prompt).toContain("Who could do it, as the request says: The plant's operator");
    expect(prompt).toContain("(retrieved, not judged)");
    expect(prompt).toContain(`account ${A}, An analyst`);
  });
});
