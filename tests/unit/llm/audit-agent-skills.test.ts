import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The Audit agent's toolset with and without a domain skill (docs/
 * mathematics.md §3.4, §3.5): the Mathematics skill's audit-agent tools
 * (get_prize_claim, get_proof_attempt) join the run exactly when the
 * decisions under review name a mathematics claim, sit beside the Audit's
 * own prize tools, and dispatch through the skill-tool executor with the
 * audit-agent role.
 */
const mocks = vi.hoisted(() => ({
  loopOptions: [] as Array<Record<string, unknown>>,
  domains: [] as string[],
  skillCalls: [] as Array<{ name: string; input: Record<string, unknown>; ctx: Record<string, unknown> }>,
  auditCalls: [] as string[],
  researcherEnabled: false,
}));

vi.mock("../../../src/config.js", () => ({
  loadConfig: () => ({
    auditModel: "audit-model",
    env: "test",
    traceLevel: "off",
    promptCacheTtl: "5m",
    researcherEnabled: mocks.researcherEnabled,
    researcherRequestMaxWallMinutes: 240,
  }),
}));

vi.mock("../../../src/db/client.js", () => ({
  getDb: () => {
    throw new Error("no database in this test");
  },
  rawQuery: vi.fn(async () => []),
}));

vi.mock("../../../src/llm/agents/skill-selection.js", () => ({
  domainsForAuditContext: vi.fn(async () => mocks.domains),
}));

vi.mock("../../../src/llm/tools/skill-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/llm/tools/skill-tools.js")>()),
  executeSkillTool: vi.fn(async (name: string, input: Record<string, unknown>, ctx: Record<string, unknown>) => {
    mocks.skillCalls.push({ name, input, ctx });
    return JSON.stringify({ success: true, prize_claim: { prize_claim_id: input.prize_claim_id } });
  }),
}));

vi.mock("../../../src/llm/tools/audit-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/llm/tools/audit-tools.js")>()),
  executeAuditTool: vi.fn(async (name: string) => {
    mocks.auditCalls.push(name);
    return JSON.stringify({ success: true });
  }),
}));

vi.mock("../../../src/llm/client.js", () => ({
  toolUseLoop: vi.fn(async (options: Record<string, unknown>) => {
    mocks.loopOptions.push(options);
    return { content: "", toolUses: [], stopReason: "end_turn" };
  }),
}));

import { runAudit } from "../../../src/llm/agents/audit-agent.js";
import { withPassBudget } from "../../../src/llm/usage-context.js";

type LoopOptions = {
  tools: Array<{ name: string }>;
  system: string[];
  initialMessages: Array<{ content: string }>;
  executeTool: (name: string, input: Record<string, unknown>) => Promise<string>;
};

async function run(domains: string[]): Promise<LoopOptions> {
  mocks.domains = domains;
  await runAudit({ auditType: "decision_audit", context: "The Claim Steward accepted prize claim pc-1", runId: "run-1" });
  return mocks.loopOptions.at(-1) as unknown as LoopOptions;
}

beforeEach(() => {
  mocks.loopOptions.length = 0;
  mocks.skillCalls.length = 0;
  mocks.auditCalls.length = 0;
});

describe("Audit toolset without a domain", () => {
  it("carries the Audit's own prize tools and every skill's audit-agent reads, loaded or not", async () => {
    const opts = await run([]);
    const names = opts.tools.map((t) => t.name);
    expect(names).toContain("get_prize_claim_record");
    expect(names).toContain("record_prize_audit_outcome");
    expect(names).toContain("withdraw_bounty_after_audit");
    // Every skill's audit-agent tools are offered, loaded or not: the
    // costing skill's price list, the Mathematics reads and the Provenance reads, with the attributed note
    // on an examination's finding (#507).
    expect(names.slice(-16)).toEqual([
      "load_skill",
      // The costing skill's price list, which commission budgets from.
      "cost_sheet",
      "get_proof_attempt",
      "get_prize_claim",
      "provenance_get_map",
      "provenance_read_source",
      "examination_note_finding",
      "raise_issue",
      "update_issue",
      "search_issues",
      "get_issue",
      // Who could supply something (candidate-tools.ts).
      "search_candidates",
      "get_candidate",
      "note_finding",
      "search_findings",
      // Any research run this label reads (research-tools.ts).
      "get_research_run",
    ]);
    expect(names.filter((n) => n.startsWith("provenance_record") || n === "provenance_write_map")).toEqual([]);
    // No skill is spliced, and none is pointed to.
    expect(opts.system).toHaveLength(1);
    expect(opts.system[0]).toContain("## Skills");
    expect(opts.initialMessages[0]!.content).not.toContain("Skills that cover this run's subject");
  });
});

describe("Audit toolset with the mathematics domain", () => {
  it("points to the Mathematics skill, keeps the Audit's own tools first, and leaks no Steward-only tool", async () => {
    const opts = await run(["mathematics"]);
    const names = opts.tools.map((t) => t.name);
    const own = names.indexOf("record_prize_audit_outcome");
    expect(own).toBeGreaterThan(-1);
    expect(own).toBeLessThan(names.indexOf("get_prize_claim"));
    for (const n of ["decide_prize_claim", "publish_formalization", "lean_check", "mark_problem_solved_by_platform"]) {
      expect(names).not.toContain(n);
    }
    expect(opts.system).toHaveLength(1);
    expect(opts.initialMessages[0]!.content).toContain(
      "Skills that cover this run's subject: the Mathematics skill (mathematics)."
    );
  });

  it("dispatches a skill tool through the skill executor as audit-agent, and its own tools through the audit executor", async () => {
    const opts = await run(["mathematics"]);
    const out = JSON.parse(await opts.executeTool("get_prize_claim", { prize_claim_id: "pc-1" }));
    expect(out).toMatchObject({ success: true, prize_claim: { prize_claim_id: "pc-1" } });
    expect(mocks.skillCalls).toEqual([
      {
        name: "get_prize_claim",
        input: { prize_claim_id: "pc-1" },
        ctx: { role: "audit-agent", run: { trigger: "decision_audit", context: "The Claim Steward accepted prize claim pc-1", model: "audit-model" } },
      },
    ]);
    await opts.executeTool("record_prize_audit_outcome", { prize_claim_id: "pc-1", outcome: "clear", note: "holds" });
    expect(mocks.auditCalls).toEqual(["record_prize_audit_outcome"]);
    expect(mocks.skillCalls).toHaveLength(1);
  });
});

describe("Audit research (Part VII, Instruments)", () => {
  it("commissions research (kind research) and reads earlier runs; it launches nothing inline", async () => {
    mocks.researcherEnabled = true;
    try {
      await withPassBudget({ microUsd: 3_000_000, source: "the allocations funding this audit" }, () => run([]));
      const opts = mocks.loopOptions.at(-1) as unknown as LoopOptions & { tools: Array<{ name: string; description?: string }> };
      const names = opts.tools.map((t) => t.name);
      expect(names).not.toContain("delegate_research");
      expect(names).toContain("get_research_run");
      expect(names).toContain("commission");
      expect(opts.system[0]).toContain("commission (kind research) has the researcher check\nwhether the cited source says what the agent claimed");
    } finally {
      mocks.researcherEnabled = false;
    }
  });
});
