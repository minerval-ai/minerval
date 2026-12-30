/**
 * Petitions on sessions (session-service.ts, petition-service.ts), against
 * real Postgres: a Steward's petition doesn't block; its decision returns
 * into the session. Granted while the run works, the money is placed on the
 * running row and the run's ceiling rises when it reads the decision; granted
 * after the session paused, it funds the pass that resumes it. A run with
 * nothing else to do waits briefly with wait_for_answers.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.hoisted(() => {
  process.env.SESSION_WAIT_FOR_ANSWERS_SECONDS = "1";
});

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embedder in this file");
  }),
}));
// No model decides here: the test decides as the officer would.
vi.mock("../../src/llm/agents/program-officer.js", () => ({
  workMandateInbox: vi.fn(async () => {}),
  workWaitingInboxes: vi.fn(async () => 0),
}));

import { rawQuery } from "../../src/db/client.js";
import { OWL, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";
import { runWithUsageContext, withPassBudget, getUsageContext } from "../../src/llm/usage-context.js";
import { executeSpendTool } from "../../src/llm/tools/spend-tools.js";
import { executeSessionTool, takeArrivals } from "../../src/llm/tools/session-tools.js";
import { commissionNodePass } from "../../src/services/commission-service.js";
import { commissionFollowUps, decidePetition, filePetition, getPetition } from "../../src/services/petition-service.js";
import { fundLookoutRuns } from "../../src/services/lookout-service.js";
import { lookoutBudgetState } from "../../src/services/lookout-budget-service.js";
import { suspendSession } from "../../src/services/session-service.js";
import { resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";

beforeAll(async () => {
  await rawQuery(`UPDATE grants SET status = 'completed' WHERE is_platform = true OR policy IN ('general', 'governance')`);
  resetAllocationPolicyCache();
});

/** A Steward's pass, commissioned by a mandate and running. */
async function runningPass() {
  const { grantId } = await seedGrantWithJob({ funderId: await seedUser("petition-funder"), budgetMicroUsd: 50 * OWL });
  await rawQuery(`UPDATE grants SET status = 'active', pace = '{"kind":"as_needed"}'::jsonb WHERE id = $1`, [grantId]);
  const claimId = await seedClaim("petition node");
  const res = await commissionNodePass({
    payer: { kind: "grant", grantId },
    claimId,
    budgetMicroUsd: OWL,
    brief: "Assess it.",
    commissionedBy: "program_officer",
  });
  if (!res.ok || res.status !== "commissioned") throw new Error("not commissioned");
  await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [res.actionId]);
  return { grantId, claimId, actionId: res.actionId };
}

/** Run fn as the Steward's pass: its session and its budget. */
async function asPass<T>(pass: { claimId: string; actionId: string }, sessionId: string, fn: () => Promise<T>) {
  const metered = await runWithUsageContext({ agent: "steward", claimId: pass.claimId, session: { id: sessionId, role: "steward", nodeId: pass.claimId } }, () =>
    withPassBudget({ microUsd: OWL, source: "the mandate's commission", funding: { actionId: pass.actionId } }, async () => {
      const value = await fn();
      return { value, ceiling: getUsageContext().passBudget!.microUsd };
    })
  );
  return (metered as unknown as { value: { value: T; ceiling: number } }).value;
}

async function petition(pass: { claimId: string; actionId: string }, sessionId: string) {
  return asPass(pass, sessionId, async () =>
    JSON.parse(
      (await executeSpendTool("petition_mandate", {
        kind: "more_budget",
        owls: 2,
        plan: "Read the three replication attempts the claim's main source cites and compare their effect sizes.",
        why: "The budget covers one of the three.",
      }))!
    )
  );
}

describe("a petition from a session", () => {
  it("returns at once, and a grant decided while the run works raises its ceiling when it reads it", async () => {
    const pass = await runningPass();
    const sessionId = randomUUID();
    const sent = (await petition(pass, sessionId)).value;
    expect(sent).toMatchObject({ success: true });
    expect(sent.message).toContain("Carry on");

    const decided = await decidePetition({
      petitionId: sent.petition_id,
      decision: "grant",
      owlsMicroUsd: 2 * OWL,
      reason: "The replications are the crux.",
      decidedBy: "officer",
    });
    expect(decided).toMatchObject({ ok: true });
    // The grant is on the running row, from the mandate.
    const [row] = await rawQuery<{ total: string }>(
      `SELECT SUM(amount_micro_usd)::bigint AS total FROM action_allocations WHERE action_id = $1 AND released_at IS NULL`,
      [pass.actionId]
    );
    expect(Number(row!.total)).toBe(3 * OWL);

    const read = await asPass(pass, sessionId, () => takeArrivals(sessionId));
    expect(read.value).toContain("Granted by the mandate's program officer: 2 of 2 owls");
    expect(read.ceiling).toBe(3 * OWL);
    // Shown once.
    expect((await asPass(pass, sessionId, () => takeArrivals(sessionId))).value).toBeNull();
  });

  it("waits briefly with wait_for_answers, and says to end the turn when nothing comes", async () => {
    const pass = await runningPass();
    const sessionId = randomUUID();
    await petition(pass, sessionId);
    const started = Date.now();
    const out = JSON.parse((await asPass(pass, sessionId, () => executeSessionTool("wait_for_answers", {}))).value!);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(out.message).toContain("end your turn");
  });

  it("funds the resuming pass with a grant decided after the session paused", async () => {
    const pass = await runningPass();
    const sessionId = randomUUID();
    const sent = (await petition(pass, sessionId)).value;
    // The run ends its turn and its row settles; the session pauses with half an owl left.
    await rawQuery(`UPDATE actions SET status = 'done' WHERE id = $1`, [pass.actionId]);
    await rawQuery(`UPDATE action_allocations SET released_at = now() WHERE action_id = $1`, [pass.actionId]);
    await suspendSession({
      id: sessionId,
      transcript: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "text", text: "Waiting." }] }] as never,
      model: "m",
      budgetLeftMicroUsd: OWL / 2,
      payer: { kind: "grant", grantId: pass.grantId },
    });

    await decidePetition({
      petitionId: sent.petition_id,
      decision: "grant",
      owlsMicroUsd: 2 * OWL,
      reason: "The replications are the crux.",
      decidedBy: "grantmaker",
    });
    const [p] = await rawQuery<{ status: string }>(`SELECT status FROM petitions WHERE id = $1`, [sent.petition_id]);
    expect(p!.status).toBe("granted");
    const [s] = await rawQuery<{ status: string; extra_funding: unknown[]; replies: Array<{ text: string }> }>(
      `SELECT status, extra_funding, replies FROM agent_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(s!.status).toBe("ready");
    expect(s!.replies[0]!.text).toContain("added to the budget of the pass that resumes you");
    expect(s!.extra_funding).toEqual([]);
    // The resuming pass carries what the run had left and the grant. Both
    // come from the same mandate, so the ledger holds them as one placement.
    const live = await rawQuery<{ amount: string; grant_id: string }>(
      `SELECT amount_micro_usd AS amount, grant_id FROM action_allocations
        WHERE claim_id = $1 AND released_at IS NULL`,
      [pass.claimId]
    );
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ grant_id: pass.grantId });
    expect(Number(live[0]!.amount)).toBe(OWL / 2 + 2 * OWL);
  });
});

/** A run on no node, commissioned by a mandate and running: a Correspondent's, or a lookout's (no session). */
async function runningOffNode(kind: "correspondent_run" | "lookout_run") {
  const { grantId } = await seedGrantWithJob({ funderId: await seedUser("off-node-funder"), budgetMicroUsd: 50 * OWL });
  await rawQuery(`UPDATE grants SET status = 'active', pace = '{"kind":"as_needed"}'::jsonb WHERE id = $1`, [grantId]);
  let ref: string = randomUUID();
  if (kind === "lookout_run") {
    const [l] = await rawQuery<{ id: string }>(
      `INSERT INTO lookouts (grant_id, title, brief, heartbeat_hours, triggers)
       VALUES ($1, 'Watch', 'Watch the retraction record.', 24, '["manual"]'::jsonb) RETURNING id`,
      [grantId]
    );
    ref = l!.id;
  }
  const [a] = await rawQuery<{ id: string }>(
    `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
     VALUES ($1, $2, 'standard', $3, 'A run on no node', $4, 'running') RETURNING id`,
    [kind, kind === "lookout_run" ? `lookout:${ref}` : `correspondent:${ref}`, ref, OWL]
  );
  await rawQuery(
    `INSERT INTO action_allocations (exclusion_group, action_id, grant_id, amount_micro_usd, commissioned_by)
     SELECT exclusion_group, id, $2, $3, 'grantmaker' FROM actions WHERE id = $1`,
    [a!.id, grantId, OWL]
  );
  return { grantId, actionId: a!.id, ref };
}

async function followUpFrom(run: { actionId: string }, session: string | null): Promise<{ success: boolean; petition_id: string; message: string }> {
  return runWithUsageContext(
    { agent: session ? "correspondent" : "lookout", ...(session ? { session: { id: session, role: "correspondent", nodeId: null } } : {}) },
    async () => {
      const metered = await withPassBudget({ microUsd: OWL, source: "the mandate's commission", funding: { actionId: run.actionId } }, () =>
        executeSpendTool("petition_mandate", {
          kind: "follow_up",
          owls: 6,
          plan: "Read the day's discussion from the start and publish on one claim it turns on.",
          done_so_far: "The change list, and nothing of the discussion.",
        })
      );
      return JSON.parse(metered.value!);
    }
  );
}

const settle = async (actionId: string) => {
  await rawQuery(`UPDATE actions SET status = 'done' WHERE id = $1`, [actionId]);
  await rawQuery(`UPDATE action_allocations SET released_at = now() WHERE action_id = $1`, [actionId]);
};

describe("a follow-up asked for by a run on no node", () => {
  it("is waited on by its session, and a grant resumes the session with the money", async () => {
    const run = await runningOffNode("correspondent_run");
    const sessionId = randomUUID();
    const sent = await followUpFrom(run, sessionId);
    expect(sent.success).toBe(true);
    expect(sent.message).toContain("no fresh pass to fund");
    await settle(run.actionId);
    await suspendSession({
      id: sessionId,
      transcript: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "text", text: "Waiting." }] }] as never,
      model: "m",
      budgetLeftMicroUsd: 0,
      payer: { kind: "grant", grantId: run.grantId },
      context: { input: { correspondentId: run.ref } },
    });

    // The decider calls it a follow-up, and may fund more than was asked.
    const r = await decidePetition({ petitionId: sent.petition_id, decision: "follow_up", owlsMicroUsd: 8 * OWL, reason: "The discussion was never read.", decidedBy: "officer" });
    expect(r).toMatchObject({ ok: true });
    expect(await getPetition(sent.petition_id)).toMatchObject({ status: "granted", granted_micro_usd: String(8 * OWL) });
    const [resume] = await rawQuery<{ amount: string }>(
      `SELECT SUM(al.amount_micro_usd)::bigint AS amount FROM actions a JOIN action_allocations al ON al.action_id = a.id
        WHERE a.kind = 'resume' AND a.target_ref = $1 AND al.released_at IS NULL`,
      [sessionId]
    );
    expect(Number(resume!.amount)).toBeGreaterThanOrEqual(8 * OWL);
  });

  it("adds to the run's own budget while it is still working", async () => {
    const run = await runningOffNode("correspondent_run");
    const sessionId = randomUUID();
    const sent = await followUpFrom(run, sessionId);
    const r = await decidePetition({ petitionId: sent.petition_id, decision: "follow_up", owlsMicroUsd: 6 * OWL, reason: "Worth reading.", decidedBy: "officer" });
    expect(r).toMatchObject({ ok: true });
    const [s] = await rawQuery<{ replies: Array<{ credit_micro_usd?: number }> }>(`SELECT replies FROM agent_sessions WHERE id = $1`, [sessionId]);
    expect(s!.replies[0]!.credit_micro_usd).toBe(6 * OWL);
    expect((await getPetition(sent.petition_id))!.status).toBe("granted");
  });

  it("cannot be granted once the run has ended with nothing to resume, and stays undecided", async () => {
    const run = await runningOffNode("correspondent_run");
    const id = await filePetition({ grantId: run.grantId, kind: "follow_up", askedMicroUsd: 6 * OWL, plan: "p", requesterAgent: "correspondent", requesterActionId: run.actionId, waiting: false });
    await settle(run.actionId);
    const r = await decidePetition({ petitionId: id, decision: "follow_up", owlsMicroUsd: 6 * OWL, reason: "Worth it.", decidedBy: "officer" });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("nothing the money could fund");
    expect((await getPetition(id))!.status).toBe("pending");
    expect(await commissionFollowUps(run.actionId)).toBe(0);
    expect(await decidePetition({ petitionId: id, decision: "refuse", reason: "Nothing left to fund.", decidedBy: "officer" })).toMatchObject({ ok: true });
  });

  it("from a lookout, goes into the budget in its charge and pays for its next run", async () => {
    const run = await runningOffNode("lookout_run");
    const sent = await followUpFrom(run, null);
    expect(sent.message).toContain("budget in your charge");
    const r = await decidePetition({ petitionId: sent.petition_id, decision: "grant", reason: "The watch is worth it.", decidedBy: "officer" });
    expect(r).toMatchObject({ ok: true });
    expect((await lookoutBudgetState(run.ref)).heldMicroUsd).toBe(6 * OWL);
    await settle(run.actionId);
    await rawQuery(`UPDATE actions SET status = 'open' WHERE id = $1`, [run.actionId]);
    await fundLookoutRuns();
    const [live] = await rawQuery<{ amount: string }>(
      `SELECT SUM(amount_micro_usd)::bigint AS amount FROM action_allocations WHERE action_id = $1 AND released_at IS NULL`,
      [run.actionId]
    );
    expect(Number(live!.amount)).toBe(6 * OWL);
  });
});
