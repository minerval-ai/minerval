/**
 * Following a contribution and an order as they go, against real tables
 * (src/services/work-progress.ts): the Reviewer's run named on the
 * contribution, the order its charge paid for and that order's Steward run
 * found by its job, the node's card, and a run the reader may not read
 * kept to its times (getRunActivity, src/services/run-view-service.ts).
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { getContributionProgress, getOrderProgress } from "../../src/services/work-progress.js";
import { seedClaim, seedUser } from "./helpers.js";

async function seedRun(agent: string, opts: { jobId?: string; finished?: boolean; privateReasons?: string[] } = {}) {
  const [run] = await rawQuery<{ id: string }>(
    `INSERT INTO agent_runs (agent, job_id, finished_at, outcome, private_reasons)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [agent, opts.jobId ?? null, opts.finished ? new Date() : null, opts.finished ? "ok" : null, opts.privateReasons ?? []]
  );
  return run!.id;
}

async function seedTurn(runId: string, seq: number, content: unknown) {
  await rawQuery(`INSERT INTO agent_steps (run_id, seq, kind, content) VALUES ($1, $2, 'assistant', $3::jsonb)`, [
    runId,
    seq,
    JSON.stringify(content),
  ]);
}

async function seedContribution(claimId: string | null, user: string, status: string, reviewRunId: string | null) {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO contributions (claim_id, contributor_id, contribution_type, content, review_status, review_run_id)
     VALUES ($1, $2, 'propose_claim', 'db-test proposal', $3, $4) RETURNING id`,
    [claimId, user, status, reviewRunId]
  );
  return row!.id;
}

describe("work progress", () => {
  it("shows a review under way with what the Reviewer is doing", async () => {
    const user = await seedUser("progress-reviewing");
    const run = await seedRun("contribution_reviewer");
    await seedTurn(run, 0, {
      content: [
        { type: "text", text: "Checking whether the prize investigated this." },
        { type: "server_tool_use", name: "web_search", input: { query: "Caine Prize 2026 investigation" } },
      ],
    });
    await seedTurn(run, 2, { content: [{ type: "tool_use", name: "search_claims", input: { query: "Caine Prize" } }] });
    const id = await seedContribution(null, user, "pending", run);

    const p = await getContributionProgress({ id, claimId: null, reviewStatus: "pending", reviewRunId: run }, {});
    expect(p.stage).toBe("reviewing");
    expect(p.node).toBeNull();
    expect(p.assessment).toBeNull();
    expect(p.review).toMatchObject({ id: run, agent: "contribution_reviewer", withheld: false, finished_at: null });
    expect(p.review!.turns.map((t) => t.seq)).toEqual([0, 2]);
    expect(p.review!.turns[0]).toMatchObject({
      said: "Checking whether the prize investigated this.",
      calls: [{ tool: "web_search", about: "Caine Prize 2026 investigation" }],
    });
  });

  it("reads a pending contribution whose last review ended as waiting", async () => {
    const user = await seedUser("progress-waiting");
    const run = await seedRun("contribution_reviewer", { finished: true });
    const id = await seedContribution(null, user, "pending", run);
    const p = await getContributionProgress({ id, claimId: null, reviewStatus: "pending", reviewRunId: run }, {});
    expect(p.stage).toBe("waiting_for_review");
  });

  it("follows an accepted proposal to its node and the Steward's first pass", async () => {
    const user = await seedUser("progress-accepted");
    const node = await seedClaim("progress-node");
    const review = await seedRun("contribution_reviewer", { finished: true });
    const id = await seedContribution(node, user, "accepted", review);
    const [order] = await rawQuery<{ id: string }>(
      `INSERT INTO assessment_orders (user_id, claim_id, contribution_id, price_micro_usd, status, started_at)
       VALUES ($1, $2, $3, 2000000, 'running', now()) RETURNING id`,
      [user, node, id]
    );
    const steward = await seedRun("steward", { jobId: order!.id });
    await seedTurn(steward, 0, { content: [{ type: "tool_use", name: "get_claim", input: { claim_id: node } }] });

    const p = await getContributionProgress({ id, claimId: node, reviewStatus: "accepted", reviewRunId: review }, {});
    expect(p.stage).toBe("accepted");
    expect(p.node).toMatchObject({ id: node, kind: "claim", assessment_status: null });
    expect(p.assessment).toMatchObject({ order_id: order!.id, status: "running", outcome: null });
    expect(p.assessment!.run).toMatchObject({ id: steward, agent: "steward", withheld: false });
    expect(p.assessment!.run!.turns[0]!.calls).toEqual([{ tool: "get_claim", about: node }]);

    const o = await getOrderProgress({ id: order!.id, claimId: node }, {});
    expect(o?.assessment).toMatchObject({ order_id: order!.id, status: "running" });
    expect(o?.assessment.run?.id).toBe(steward);
    expect(o?.node?.id).toBe(node);
  });

  it("keeps a run the reader may not read to its times", async () => {
    const user = await seedUser("progress-withheld");
    const run = await seedRun("contribution_reviewer", { privateReasons: ["tool:read_private_thing"] });
    await seedTurn(run, 0, { content: [{ type: "text", text: "Something private." }] });
    const id = await seedContribution(null, user, "pending", run);
    const p = await getContributionProgress({ id, claimId: null, reviewStatus: "pending", reviewRunId: run }, {});
    expect(p.stage).toBe("reviewing");
    expect(p.review).toMatchObject({ id: run, withheld: true, turns: [] });
  });
});
