/**
 * Migration 0236 against real Postgres: what is left of each node's
 * lookout's own fund moves into its node's fund, share by share, each
 * keeping its funder and when it was put in; a mandate's share merges into
 * one it already holds there; a closed mandate's share is released and not
 * moved; a run already paid from the old fund records the node's fund, so
 * its unspent money goes back there. Running it twice changes nothing more.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rawQuery } from "../../src/db/client.js";
import { completeAction } from "../../src/services/action-service.js";
import { NODE_FUND_GROUP, funderShareMicroUsd, nodeFundLeftMicroUsd } from "../../src/services/node-fund-service.js";
import { OWL, owlBalance, seedAction, seedAllocation, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

const MIGRATION = readFileSync(
  fileURLToPath(new URL("../../src/db/migrations/0236_lookout_funds_into_node_funds.sql", import.meta.url)),
  "utf8"
);
const runMigration = async () => {
  for (const statement of MIGRATION.split("--> statement-breakpoint")) await rawQuery(statement);
};

const BRIEF = "Watch the two trials this verdict rests on for retractions, corrections and failed replications.";

async function nodeLookout(nodeId: string): Promise<string> {
  const [l] = await rawQuery<{ id: string }>(
    `INSERT INTO lookouts (node_id, title, brief, heartbeat_hours, triggers, territory_claim_ids)
     VALUES ($1, 'Trial watch', $2, 24, '["retraction"]'::jsonb, ARRAY[$1]::uuid[]) RETURNING id`,
    [nodeId, BRIEF]
  );
  return l!.id;
}

/** A share of a lookout's old fund, as lookout-fund.ts placed one. */
async function oldShare(input: {
  lookoutId: string;
  nodeId: string;
  userId?: string;
  grantId?: string;
  amount: number;
  spent?: number;
  createdAt: string;
}): Promise<string> {
  const [r] = await rawQuery<{ id: string }>(
    `INSERT INTO action_allocations
       (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd, spent_micro_usd,
        commissioned_by, reason, created_at)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, 'steward', 'The fund of the lookout.', $7) RETURNING id`,
    [`lookout-fund:${input.lookoutId}`, input.nodeId, input.grantId ?? null, input.userId ?? null, input.amount,
     input.spent ?? 0, input.createdAt]
  );
  return r!.id;
}

const liveFundRows = (nodeId: string) =>
  rawQuery<{ user_id: string | null; grant_id: string | null; amount: string; created_at: Date; commissioned_by: string }>(
    `SELECT user_id, grant_id, (amount_micro_usd - spent_micro_usd)::text AS amount, created_at, commissioned_by
       FROM action_allocations
      WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL
      ORDER BY created_at`,
    [NODE_FUND_GROUP(nodeId)]
  );

describe("migration 0236: lookout funds into node funds", () => {
  it("moves what is left of each share into the node's fund, keeping its funder and its date", async () => {
    const node = await seedClaim("watched");
    const lookout = await nodeLookout(node);
    const reader = await seedUser("lookout-fund reader");
    const funder = await seedUser("lookout-fund mandate funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
    const closed = (await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL })).grantId;

    // The mandate already holds a share of the node's fund: the moved share merges into it.
    await seedAllocation({ group: NODE_FUND_GROUP(node), claimId: node, grantId, amountMicroUsd: 2 * OWL, commissionedBy: "node_fund" });
    const readerShare = await oldShare({ lookoutId: lookout, nodeId: node, userId: reader, amount: OWL, spent: 0.25 * OWL, createdAt: "2026-11-01T00:00:00Z" });
    await oldShare({ lookoutId: lookout, nodeId: node, grantId, amount: 3 * OWL, spent: OWL, createdAt: "2026-11-02T00:00:00Z" });
    const closedShare = await oldShare({ lookoutId: lookout, nodeId: node, grantId: closed, amount: OWL, createdAt: "2026-11-03T00:00:00Z" });
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE id = $1`, [closed]);

    // A run paid from the old fund, still running.
    const runId = await seedAction({ group: `lookout:${lookout}`, kind: "lookout_run", costMicroUsd: 0.5 * OWL, status: "running", targetRef: lookout });
    await rawQuery(
      `INSERT INTO action_allocations (exclusion_group, action_id, claim_id, user_id, amount_micro_usd, commissioned_by, created_at)
       VALUES ($1, $2, $3, $4, $5, 'lookout_fund', '2026-11-01T00:00:00Z')`,
      [`lookout:${lookout}`, runId, node, reader, 0.5 * OWL]
    );

    await runMigration();

    // Every share of the old fund is released.
    const [old] = await rawQuery<{ live: number }>(
      `SELECT COUNT(*) FILTER (WHERE released_at IS NULL)::int AS live FROM action_allocations WHERE exclusion_group = $1`,
      [`lookout-fund:${lookout}`]
    );
    expect(old!.live).toBe(0);
    const [closedRow] = await rawQuery<{ released: boolean }>(`SELECT released_at IS NOT NULL AS released FROM action_allocations WHERE id = $1`, [closedShare]);
    expect(closedRow!.released).toBe(true);

    // The reader's 0.75 and the mandate's 2 moved; the closed mandate's share did not.
    const rows = await liveFundRows(node);
    expect(rows.map((r) => ({ user_id: r.user_id, grant_id: r.grant_id, amount: r.amount, by: r.commissioned_by }))).toEqual([
      { user_id: reader, grant_id: null, amount: String(0.75 * OWL), by: "node_fund" },
      { user_id: null, grant_id: grantId, amount: String(4 * OWL), by: "node_fund" },
    ]);
    expect(new Date(rows[0]!.created_at).toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(await nodeFundLeftMicroUsd(node)).toBe(4.75 * OWL);
    expect(await funderShareMicroUsd(node, { userId: reader })).toBe(0.75 * OWL);
    expect(await funderShareMicroUsd(node, { grantId })).toBe(4 * OWL);
    expect(readerShare).toBeTruthy();

    // The running run now returns its unspent money to the node's fund, not to the reader.
    const [onRun] = await rawQuery<{ fund_group: string }>(
      `SELECT fund_group FROM action_allocations WHERE action_id = $1 AND released_at IS NULL`,
      [runId]
    );
    expect(onRun!.fund_group).toBe(NODE_FUND_GROUP(node));
    const balance = await owlBalance(reader);
    await completeAction(runId, 0.1 * OWL);
    expect(await nodeFundLeftMicroUsd(node)).toBe(4.75 * OWL + 0.4 * OWL);
    expect(await owlBalance(reader)).toBe(balance);

    // Run again: nothing more moves.
    await runMigration();
    expect(await nodeFundLeftMicroUsd(node)).toBe(4.75 * OWL + 0.4 * OWL);
  });
});
