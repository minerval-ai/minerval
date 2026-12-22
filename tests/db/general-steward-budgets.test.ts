/**
 * Migration 0252 against real Postgres: a General mandate's stored Steward
 * budgets are taken out, so the settings' figures are in force, and every
 * other stored key and every other mandate is left as it was.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rawQuery } from "../../src/db/client.js";
import { loadConfig } from "../../src/config.js";
import { getEffectiveAllocationPolicy, resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";
import { OWL, seedGrantWithJob, seedUser } from "./helpers.js";

const MIGRATION = readFileSync(
  fileURLToPath(new URL("../../src/db/migrations/0252_general_steward_budgets.sql", import.meta.url)),
  "utf8"
);
const STORED = { est_steward_run_cost_owls: 0.8, est_steward_run_cost_strong_owls: 1.5, staleness_base_days: 45 };
const seeded: string[] = [];

async function mandate(policy: string, isPlatform: boolean, stored: object | null): Promise<string> {
  const { grantId } = await seedGrantWithJob({ funderId: await seedUser(), budgetMicroUsd: 10 * OWL, policy });
  // The oldest General mandate is the one in force.
  await rawQuery(
    `UPDATE grants SET is_platform = $2, allocation_policy = $3::jsonb, created_at = '2000-01-01' WHERE id = $1`,
    [grantId, isPlatform, stored ? JSON.stringify(stored) : null]
  );
  seeded.push(grantId);
  return grantId;
}

async function storedPolicy(id: string): Promise<unknown> {
  const [row] = await rawQuery<{ p: unknown }>(`SELECT allocation_policy AS p FROM grants WHERE id = $1`, [id]);
  return row!.p;
}

afterEach(async () => {
  // Out of the way of the files that share this worker's database.
  await rawQuery(`UPDATE grants SET is_platform = false, status = 'cancelled' WHERE id = ANY($1::uuid[])`, [seeded]);
  seeded.length = 0;
  resetAllocationPolicyCache();
});

describe("migration 0252", () => {
  it("puts the settings' Steward budgets in force and keeps the other stored keys", async () => {
    const general = await mandate("general", true, STORED);
    resetAllocationPolicyCache();
    expect(await getEffectiveAllocationPolicy()).toMatchObject(STORED);

    await rawQuery(MIGRATION);
    resetAllocationPolicyCache();

    expect(await storedPolicy(general)).toEqual({ staleness_base_days: 45 });
    expect(await getEffectiveAllocationPolicy()).toMatchObject({
      est_steward_run_cost_owls: loadConfig().estStewardRunCostOwls,
      est_steward_run_cost_strong_owls: loadConfig().estStewardRunCostStrongOwls,
      staleness_base_days: 45,
    });
  });

  it("leaves every other mandate as it was", async () => {
    const topical = await mandate("cover", true, STORED);
    const members = await mandate("general", false, STORED);
    const bare = await mandate("general", true, null);
    await rawQuery(MIGRATION);
    expect(await storedPolicy(topical)).toEqual(STORED);
    expect(await storedPolicy(members)).toEqual(STORED);
    expect(await storedPolicy(bare)).toBeNull();
  });
});
