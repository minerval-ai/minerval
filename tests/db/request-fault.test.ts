/**
 * A request the provider refuses on every node (#1822), against real
 * Postgres: the Steward's own lane runs, with only the agent replaced by one
 * that is refused or served as a provider would. From 16 to 18 December 2026
 * every pass was refused with a 400, and the nodes were tried three times
 * each and parked one by one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";

vi.hoisted(() => {
  process.env.TRACE_LEVEL = "full";
});
const h = vi.hoisted(() => ({ refuse: (_claimId: string): string | null => null, ran: [] as string[] }));

vi.mock("../../src/services/github-issue-service.js", () => ({
  fileIssueForReport: vi.fn(async () => null),
  syncSightingToIssue: vi.fn(async () => undefined),
  syncTriageToIssue: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embedder in this file");
  }),
}));
vi.mock("../../src/llm/agents/claim-steward.js", async () => {
  const { withAgent, runWithUsageContext, getUsageContext } = await import("../../src/llm/usage-context.js");
  const { rawQuery } = await import("../../src/db/client.js");
  return {
    runClaimSteward: ({ claimId }: { claimId: string }) =>
      runWithUsageContext({ claimId }, () =>
        withAgent("steward", async () => {
          h.ran.push(claimId);
          const refusal = h.refuse(claimId);
          if (refusal) throw Object.assign(new Error(refusal), { status: 400, llmProvider: "anthropic" });
          await rawQuery(
            `INSERT INTO llm_usage (model, agent, cost_micro_usd, claim_id, run_id) VALUES ('m', 'steward', 1000, $1, $2)`,
            [claimId, getUsageContext().runId]
          );
          return { kind: "assessed" };
        })
      ),
  };
});

import { rawQuery } from "../../src/db/client.js";
import { commissionNodePass } from "../../src/services/commission-service.js";
import {
  clearSettledDeploymentFaults,
  openDeploymentFaults,
  platformFaultBriefing,
  resetDeploymentFaultState,
} from "../../src/services/deployment-fault-service.js";
import { processNextStewardTask } from "../../src/workers/steward-pipeline.js";
import { OWL, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

/** The refusal of December 2026, as the SDK words it: the request id differs every time. */
const duplicateTools = () =>
  `400 {"type":"error","error":{"type":"invalid_request_error","message":"tools: Tool names must be unique."},"request_id":"req_${randomUUID().slice(0, 12)}"}`;

let grantId: string;

async function commission(claimId: string, owls = 2) {
  const res = await commissionNodePass({
    claimId,
    payer: { kind: "grant", grantId },
    budgetMicroUsd: owls * OWL,
    brief: "Look at this.",
    commissionedBy: "grantmaker",
  });
  if (!res.ok) throw new Error(res.message);
  return res;
}

/** One pass of the lane, with its run's row settled in the log as it is a moment later in production. */
async function step() {
  const r = await processNextStewardTask();
  await vi.waitFor(async () => {
    const open = await rawQuery(`SELECT id FROM agent_runs WHERE agent = 'steward' AND outcome IS NULL`);
    expect(open).toHaveLength(0);
  });
  return r;
}
const waitsEnd = () => rawQuery(`UPDATE actions SET retry_after = now() - interval '1 second' WHERE retry_after > now()`);
const node = async (id: string) =>
  (
    await rawQuery<{ steward_state: string; steward_attempts: number; steward_error: string | null }>(
      `SELECT steward_state, steward_attempts, steward_error FROM claims WHERE id = $1`,
      [id]
    )
  )[0]!;
const reports = (like: string) => rawQuery(`SELECT id FROM agent_reports WHERE title LIKE $1`, [like]);

async function clean() {
  await rawQuery(`UPDATE actions SET status = 'cancelled' WHERE kind IN ('assess', 'reassess') AND status IN ('open', 'running')`);
  await rawQuery(`UPDATE claims SET steward_state = 'done' WHERE steward_state IN ('pending', 'running', 'error')`);
  await rawQuery(`UPDATE deployment_faults SET cleared_at = now() - interval '2 days' WHERE cleared_at IS NULL`);
  await rawQuery(`DELETE FROM agent_runs WHERE agent = 'steward'`);
  await rawQuery(`DELETE FROM agent_reports WHERE title LIKE 'deployment fault:%'`);
}

beforeEach(async () => {
  resetDeploymentFaultState();
  h.refuse = () => null;
  h.ran = [];
  await clean();
  ({ grantId } = await seedGrantWithJob({ funderId: await seedUser("payer"), budgetMicroUsd: 500 * OWL }));
});
afterEach(async () => {
  await rawQuery(`UPDATE action_allocations SET released_at = now() WHERE grant_id = $1 AND released_at IS NULL`, [grantId]);
  await rawQuery(`UPDATE grants SET status = 'completed' WHERE id = $1`, [grantId]);
  await clean();
});

/** Six nodes commissioned and a provider that refuses all of them, run until the lane is held. */
async function outage() {
  h.refuse = duplicateTools;
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    ids.push(await seedClaim(`outage ${i}`));
    // The first is the most backed, so the order they are tried in is known.
    await commission(ids[i]!, 20 - i);
  }
  let last;
  for (let i = 0; i < 40; i++) {
    last = await step();
    if (last.status !== "processed") break;
  }
  return { ids, last: last! };
}

describe("a refusal that meets every node", () => {
  it("parks two nodes at most, holds the rest uncounted, reports once and says so to payers", async () => {
    const { ids, last } = await outage();
    expect(last).toMatchObject({ status: "transient", waitingOn: "request_fault" });
    const states = await Promise.all(ids.map(node));
    expect(states.map((s) => s.steward_state)).toEqual(["error", "error", "pending", "pending", "pending", "pending"]);
    expect(states.slice(2).every((s) => s.steward_attempts === 0)).toBe(true);

    // Nothing is picked while the wait lasts, and no retry parks anything.
    const tried = h.ran.length;
    expect((await step()).status).not.toBe("transient");
    expect(h.ran).toHaveLength(tried);
    for (let i = 0; i < 5; i++) {
      await waitsEnd();
      expect((await step()).waitingOn).toBe("request_fault");
    }
    expect((await Promise.all(ids.map(node))).filter((s) => s.steward_state === "error")).toHaveLength(2);

    expect(await reports("deployment fault: anthropic refuses every Steward pass%")).toHaveLength(1);
    expect(await openDeploymentFaults()).toMatchObject([{ reason: "request_fault", provider: "anthropic" }]);

    // A payer commissioning now is told, and the pass is held with the rest.
    const late = await seedClaim("commissioned during the outage");
    const res = await commission(late);
    expect(res).toMatchObject({ status: "commissioned", waiting: { reason: "request_fault" } });
    const briefing = await platformFaultBriefing(grantId, null);
    expect(briefing).toContain("refusing the platform's own requests as invalid");
    expect(briefing).not.toContain("Tool names");
  });

  it("runs everything it held as soon as one pass is served, closes, and returns what it parked", async () => {
    const { ids } = await outage();
    // Something else parked before the outage, and in it for another reason, stays parked.
    const other = await seedClaim("parked by its own error");
    await rawQuery(
      `UPDATE claims SET steward_state = 'error', steward_error = 'boom', steward_attempts = 3, stewarded_at = now() WHERE id = $1`,
      [other]
    );
    // Other agents being served does not close it.
    await rawQuery(`INSERT INTO llm_usage (model, agent, provider, cost_micro_usd) VALUES ('m', 'matcher', 'anthropic', 5)`);
    await rawQuery(`UPDATE deployment_faults SET last_seen_at = now() - interval '3 hours' WHERE cleared_at IS NULL`);
    await rawQuery(`UPDATE agent_runs SET started_at = started_at - interval '3 hours' WHERE agent = 'steward'`);
    await rawQuery(`UPDATE claims SET stewarded_at = stewarded_at - interval '3 hours' WHERE id = ANY($1::uuid[])`, [ids]);
    await rawQuery(`UPDATE deployment_faults SET first_seen_at = first_seen_at - interval '3 hours' WHERE cleared_at IS NULL`);
    expect(await clearSettledDeploymentFaults()).toBe(0);

    h.refuse = () => null;
    await waitsEnd();
    // One wait ends; the other three rows need no wait of their own.
    for (let i = 0; i < 4; i++) expect(await step()).toMatchObject({ status: "processed", ok: true });
    expect(await clearSettledDeploymentFaults()).toBe(1);
    expect(await openDeploymentFaults()).toEqual([]);

    for (const id of ids.slice(0, 2)) {
      expect(await node(id)).toEqual({ steward_state: "pending", steward_attempts: 0, steward_error: null });
    }
    expect((await node(other)).steward_state).toBe("error");
  });

  it("starts the count again after a served pass, so one bad node then parks as its own", async () => {
    const { ids } = await outage();
    h.refuse = () => null;
    await waitsEnd();
    await step();
    h.refuse = (id) => (id === bad ? duplicateTools() : null);
    const bad = await seedClaim("still refused");
    await commission(bad, 50);
    for (let i = 0; i < 3; i++) await step();
    expect(await node(bad)).toMatchObject({ steward_state: "error", steward_attempts: 3 });
    expect(ids).toHaveLength(6);
  });
});

describe("what is not the platform's fault", () => {
  it("one node that is refused every time parks alone, and the others run", async () => {
    const bad = await seedClaim("bad");
    const good = await seedClaim("good");
    h.refuse = (id) => (id === bad ? duplicateTools() : null);
    await commission(bad, 9);
    await commission(good, 2);
    for (let i = 0; i < 4; i++) await step();
    expect((await node(bad)).steward_state).toBe("error");
    expect((await node(good)).steward_state).toBe("done");
    expect(await openDeploymentFaults()).toEqual([]);
  });

  it.each([
    ["too large", (n: number) => `400 {"error":{"type":"invalid_request_error","message":"prompt is too long: ${210_000 + n} tokens > 200000 maximum"}}`],
    ["different refusals", (n: number) => `400 {"error":{"type":"invalid_request_error","message":"field ${"abcdef"[n % 6]} is not allowed"}}`],
  ])("several nodes in a row refused for their own reasons (%s) park", async (_what, words) => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(await seedClaim(`own reason ${i}`));
      await commission(ids[i]!, 9 - i);
    }
    h.refuse = (id) => words(ids.indexOf(id));
    for (let i = 0; i < 12; i++) await step();
    for (const id of ids) expect((await node(id)).steward_state).toBe("error");
    expect(await openDeploymentFaults()).toEqual([]);
  });

  it("if several bad nodes are misread as one, the good node waiting with them is tried in its turn and ends it", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await seedClaim(`misread ${i}`));
      await commission(ids[i]!, 20 - i);
    }
    const good = ids[4]!;
    h.refuse = (id) => (id === good ? null : duplicateTools());
    let r;
    for (let i = 0; i < 20 && r?.status !== "transient"; i++) r = await step();
    // Held: the third bad node, a fourth with more backing than the good one, and the good one.
    for (let i = 0; i < 3 && (await node(good)).steward_state !== "done"; i++) {
      await waitsEnd();
      await step();
    }
    expect((await node(good)).steward_state).toBe("done");
    expect(await clearSettledDeploymentFaults()).toBe(1);
  });
});
