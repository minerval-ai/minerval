import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A pass's budget (withPassBudget), shown to its agent: the tool loop
 * appends the spend line after every turn and a notice when most of it, and
 * when all of it, is spent; the task message states it up front; and a paid
 * tool declines a call the remainder cannot cover.
 */

const createMock = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: class AnthropicMock {
    messages = { create: createMock };
    beta = { messages: { create: vi.fn() } };
  },
}));
vi.mock("../../../src/config.js", () => ({
  loadConfig: () => ({ anthropicApiKey: "test-key" }),
}));
vi.mock("../../../src/llm/budget-tracker.js", () => ({
  checkBudget: vi.fn(),
  recordUsage: vi.fn(),
}));

import { budgetWrapUpNotice, toolUseLoop } from "../../../src/llm/client.js";
import { MODELS } from "../../../src/llm/models.js";
import {
  budgetRefusal,
  getUsageContext,
  runBudget,
  runWithUsageContext,
  withCostMeter,
  withDefaultPassBudget,
  withPassBudget,
} from "../../../src/llm/usage-context.js";
import { turnBudgetLine } from "../../../src/llm/prompts/turn-budget.js";
import { actionBudgetMicroUsd } from "../../../src/services/action-service.js";

const search = {
  content: [{ type: "tool_use", id: "t1", name: "search", input: { q: "x" } }],
  usage: { input_tokens: 0, output_tokens: 0 },
  stop_reason: "tool_use",
  container: null,
};
const done = {
  content: [{ type: "text", text: "Done." }],
  usage: { input_tokens: 0, output_tokens: 0 },
  stop_reason: "end_turn",
  container: null,
};
const tools = [{ name: "search", description: "d", input_schema: { type: "object" as const } }];

function trailingText(n: number): string[] {
  const req = createMock.mock.calls[n - 1]![0];
  const last = req.messages.at(-1);
  return (last.content as Array<{ type: string; text?: string }>)
    .filter((b) => b.type === "text")
    .map((b) => b.text!);
}

// Each tool call spends this much, so the test controls the meter exactly.
const spend = (micro: number) => async () => {
  getUsageContext().meter!.billedMicroUsd += micro;
  return "ok";
};

beforeEach(() => {
  createMock.mockReset();
});

describe("the run budget on the meter", () => {
  it("is absent without a pass budget, and reads spend against it with one", async () => {
    expect(runBudget()).toBeNull();
    await withCostMeter(async () => expect(runBudget()).toBeNull());
    await withPassBudget({ microUsd: 1_000_000, source: "the test" }, async () => {
      getUsageContext().meter!.billedMicroUsd += 300_000;
      expect(runBudget()).toEqual({
        ceilingMicroUsd: 1_000_000,
        source: "the test",
        spentMicroUsd: 300_000,
        remainingMicroUsd: 700_000,
      });
    });
  });

  it("lets a paid call through when it fits, and says what it costs and what is left when not", async () => {
    expect(budgetRefusal("A search", 5_000_000)).toBeNull();
    await withPassBudget({ microUsd: 500_000, source: "the test" }, async () => {
        expect(budgetRefusal("A search", 400_000)).toBeNull();
        const out = JSON.parse(budgetRefusal("Elicit", 2_000_000)!);
        expect(out.success).toBe(false);
        expect(out.message).toContain("Elicit would cost about $2.00");
        expect(out.message).toContain("$0.50 of its $0.50 budget left");
      });
  });

  it("covers an action for what its funders put up, or its estimate when that is more", () => {
    expect(actionBudgetMicroUsd({ cost_est_micro_usd: 1_400_000, coverage_micro_usd: 2_000_000 })).toBe(2_000_000);
    expect(actionBudgetMicroUsd({ cost_est_micro_usd: "1400000", coverage_micro_usd: "0" })).toBe(1_400_000);
  });
});

describe("the task message", () => {
  it("leads with the budget when the run has one, and keeps the turn guard separate", async () => {
    expect(turnBudgetLine(12)).toMatch(/^Budget: you have up to 12 tool-use turns/);
    await withPassBudget({ microUsd: 1_400_000, source: "the allocations funding this pass" }, async () => {
        const line = turnBudgetLine(200);
        expect(line).toMatch(
          /^Budget: This run has a budget of \$1\.40, from the allocations funding this pass, for doing this work properly\. Use what the work needs/
        );
        expect(line).toContain("What you do not spend goes back to whoever paid");
        // Only a run that has the tools is told about them.
        expect(line).not.toContain("petition_mandate");
        expect(turnBudgetLine(200, { canSpend: true })).toContain("ask with petition_mandate as soon as you see that");
        expect(line).toContain("Separately, you have up to 200 tool-use turns");
      });
  });
});

describe("toolUseLoop with a budget", () => {
  it("shows the spend before the turn counter after every turn, and warns near the end and at the end", async () => {
    createMock
      .mockResolvedValueOnce(search)
      .mockResolvedValueOnce(search)
      .mockResolvedValueOnce(search)
      .mockResolvedValueOnce(done);
    await withPassBudget({ microUsd: 1_000_000, source: "the test" }, () =>
        toolUseLoop({
          initialMessages: [{ role: "user", content: "go" }],
          tools,
          model: MODELS.haiku,
          maxIterations: 200,
          executeTool: spend(450_000),
        }));
    const first = trailingText(2);
    expect(first[0]).toBe("Budget: $0.45 of $1.00 spent (45%). Turn 1 of 200 used; 199 remain.");
    expect(first).toHaveLength(1);
    // Past 70%: the spend line with the turns left, then the notice, once.
    const second = trailingText(3);
    expect(second[0]).toMatch(/^Budget: \$0\.90 of \$1\.00 spent \(90%\)\. Your last turn cost \$0\.45/);
    expect(second[1]).toMatch(/^Budget notice: \$0\.10 of this run's budget is left\./);
    const third = trailingText(4);
    expect(third[0]).toMatch(/^Budget: \$1\.35 of \$1\.00 spent \(100%\)\. Turn 3 of 200/);
    expect(third[1]).toMatch(/^Budget notice: this run has spent its whole budget/);
    expect(third).toHaveLength(2);
  });

  it("says at the end of the budget what a grant would fund, by what the run has to go on as", () => {
    const over = (as?: "pass" | "session" | "next_run") => budgetWrapUpNotice(1_000_000, 1_000_000, true, as);
    expect(over("pass")).toContain("petition for a follow-up (petition_mandate, kind follow_up)");
    expect(over("session")).toContain("kind more_budget) and end your turn: your session pauses");
    expect(over("session")).not.toContain("follow_up");
    expect(over("next_run")).toContain("a grant goes to your next run");
    expect(over("next_run")).not.toContain("follow_up");
    expect(budgetWrapUpNotice(1_000_000, 1_000_000, false, "session")).not.toContain("petition");
  });

  it("shows only the turn counter when the run has no budget", async () => {
    createMock.mockResolvedValueOnce(search).mockResolvedValueOnce(done);
    await withCostMeter(() =>
      toolUseLoop({
        initialMessages: [{ role: "user", content: "go" }],
        tools,
        model: MODELS.haiku,
        maxIterations: 6,
        executeTool: spend(450_000),
      })
    );
    expect(trailingText(2)).toEqual(["Turn 1 of 6 used; 5 remain."]);
  });
});

// A review or an arbitration works to a budget it is shown, unless its
// caller set one (#712); what it spent still reaches the caller's meter.
describe("withDefaultPassBudget", () => {
  it("sets the budget when none is set, and adds the spend to the enclosing meter", async () => {
    const outer = { billedMicroUsd: 100 };
    const seen = await runWithUsageContext({ meter: outer }, () =>
      withDefaultPassBudget({ microUsd: 1_000_000, source: "the ceiling for one contribution review" }, async () => {
        getUsageContext().meter!.billedMicroUsd += 250;
        return runBudget();
      })
    );
    expect(seen).toMatchObject({
      ceilingMicroUsd: 1_000_000,
      source: "the ceiling for one contribution review",
      spentMicroUsd: 250,
    });
    expect(outer.billedMicroUsd).toBe(350);
  });

  it("adds the spend even when the run fails", async () => {
    const outer = { billedMicroUsd: 0 };
    await expect(
      runWithUsageContext({ meter: outer }, () =>
        withDefaultPassBudget({ microUsd: 1_000_000, source: "x" }, async () => {
          getUsageContext().meter!.billedMicroUsd += 40;
          throw new Error("boom");
        })
      )
    ).rejects.toThrow("boom");
    expect(outer.billedMicroUsd).toBe(40);
  });

  it("leaves a caller's budget in place", async () => {
    const seen = await withPassBudget({ microUsd: 5_000_000, source: "the bounty's reserve" }, () =>
      withDefaultPassBudget({ microUsd: 1_000_000, source: "the ceiling for one contribution review" }, async () =>
        runBudget()
      )
    );
    expect(seen.value).toMatchObject({ ceilingMicroUsd: 5_000_000, source: "the bounty's reserve" });
  });
});
