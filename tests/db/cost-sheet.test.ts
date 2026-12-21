/**
 * cost_sheet (skills/costing) and GET /costs against a real database: the
 * unit suite mocks its queries, so only this file sees whether Postgres
 * takes them.
 */
import { afterEach, describe, expect, it } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { executeCostSheet } from "../../src/llm/tools/costing-tools.js";

const KIND = "cost_sheet_probe";

afterEach(async () => {
  await rawQuery(`DELETE FROM actions WHERE kind = $1`, [KIND]);
});

describe("cost_sheet", () => {
  it("answers, and counts the runs that ended at their budget", async () => {
    // Budgets of 1,000,000: one run at 90% of it, one just under.
    for (const spent of [900_000, 899_999]) {
      await rawQuery(
        `INSERT INTO actions (kind, exclusion_group, label, variant, status, cost_est_micro_usd, metered_cost_micro_usd)
         VALUES ($1, $1 || ':' || gen_random_uuid(), 'a probe run', 'standard', 'done', 1000000, $2)`,
        [KIND, spent]
      );
    }
    const sheet = JSON.parse(await executeCostSheet({}, {} as never));
    expect(sheet.success).toBe(true);
    expect(sheet.research_runs.length).toBeGreaterThan(0);
    expect(sheet.model_prices.length).toBeGreaterThan(0);
    expect(sheet.ledger_work.find((l: { kind: string }) => l.kind === KIND)).toMatchObject({
      runs_last_30_days: 2,
      runs_ended_at_budget: 1,
    });
  });
});
