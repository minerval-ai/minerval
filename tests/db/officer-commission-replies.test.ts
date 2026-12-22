/**
 * What the commission and decide_petitions tools tell a caller whose call
 * could not mean what it said (#1820): a tier the named row does not have,
 * and a list that is missing, empty or not a list.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { ASSESS_GROUP, ensureAssessActions } from "../../src/services/action-service.js";
import { executeOfficerTool } from "../../src/llm/agents/program-officer.js";
import { OWL, seedAction, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

async function officer(name: string) {
  const funder = await seedUser(name);
  const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
  const grant = { id: grantId, title: "t", objective: "o", budget_job_id: jobId, funder_user_id: funder, daily: 0, escrow: 50 * OWL };
  const ctx = { grant, role: "officer", labels: new Map(), limitMicroUsd: 10 * OWL, decidedBy: "officer" };
  const call = async (tool: string, input: Record<string, unknown>) => JSON.parse(await executeOfficerTool(tool, input, ctx as never));
  const commission = async (entry: Record<string, unknown>) =>
    (await call("commission", { entries: [{ budget_owls: 2, brief: "b", reason: "r", ...entry }] })).results[0] as { ok: boolean; message: string };
  return { call, commission };
}

const placed = async (group: string) =>
  (await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM action_allocations WHERE exclusion_group = $1`, [group]))[0]!.n;

describe("commission's tier", () => {
  it("is refused when it is not the named row's, and named in every result for a pass", async () => {
    const o = await officer("tier");
    const claim = await seedClaim("tier");
    await ensureAssessActions(claim);
    const [row] = await rawQuery<{ id: string }>(`SELECT id FROM actions WHERE exclusion_group = $1 AND variant = 'standard'`, [ASSESS_GROUP(claim)]);
    const wrong = await o.commission({ action_id: row!.id, tier: "strong" });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toMatch(/standard pass.*strong tier.*Nothing was commissioned/);
    expect(await placed(ASSESS_GROUP(claim))).toBe(0);
    expect(await o.commission({ action_id: row!.id })).toMatchObject({ ok: true, message: expect.stringContaining("on the standard tier") });
    expect(await o.commission({ action_id: row!.id, tier: "standard" })).toMatchObject({ ok: true, message: expect.stringContaining("already has a standard pass") });
    expect(await o.commission({ target: claim })).toMatchObject({ ok: true, message: expect.stringContaining("already had a standard pass") });
  });

  it("is refused as strong, and accepted as standard, on work that has no tiers", async () => {
    const o = await officer("no tiers");
    const id = await seedAction({ group: "ingest:no-tiers", costMicroUsd: OWL, kind: "ingest" });
    expect(await o.commission({ action_id: id, tier: "strong" })).toMatchObject({ ok: false, message: expect.stringContaining("no strong tier") });
    expect(await placed("ingest:no-tiers")).toBe(0);
    expect(await o.commission({ action_id: id, tier: "standard" })).toMatchObject({ ok: true });
  });
});

describe("a call without a usable list", () => {
  it.each([["commission", "entries"], ["decide_petitions", "decisions"]])("%s says what it expected", async (tool, field) => {
    const o = await officer(tool);
    expect((await o.call(tool, {})).message).toContain(`${field} is missing`);
    expect((await o.call(tool, { [field]: '[{"target":"x"}]' })).message).toContain(`${field} is not a list`);
    expect((await o.call(tool, { [field]: [] })).message).toContain(`${field} is empty`);
    expect((await o.call(tool, { [field]: ["x"] })).message).toContain("not an object");
  });
});
