/**
 * Inbox items whose work has been commissioned (#1813): a commission closes
 * every open item asking for the same work, named or not, and an item still
 * open tells its reader what has become of the work since it was raised.
 */
import { describe, it, expect, vi } from "vitest";

// No sitting starts on its own when an item is raised.
vi.hoisted(() => {
  process.env.OFFICER_SITTINGS_ENABLED = "false";
});

import { rawQuery } from "../../src/db/client.js";
import { ASSESS_GROUP, ensureAssessActions } from "../../src/services/action-service.js";
import { commissionNodePass } from "../../src/services/commission-service.js";
import { itemWorkState, raiseToMandate } from "../../src/services/mandate-inbox-service.js";
import { executeOfficerTool } from "../../src/llm/agents/program-officer.js";
import { OWL, seedAction, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

async function mandate(name: string) {
  const funder = await seedUser(name);
  const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
  const grant = { id: grantId, title: "t", objective: "o", budget_job_id: jobId, funder_user_id: funder, daily: 0, escrow: 50 * OWL };
  const ctx = { grant, role: "officer" as const, labels: new Map(), limitMicroUsd: 10 * OWL, decidedBy: "officer" as const };
  const commission = async (entry: Record<string, unknown>) =>
    JSON.parse(await executeOfficerTool("commission", { entries: [{ budget_owls: 2, brief: "Look again.", reason: "Worth it.", ...entry }] }, ctx as never))
      .results[0] as { ok: boolean; message: string };
  return { grantId, commission };
}

async function passRow(claim: string, variant = "standard"): Promise<string> {
  await ensureAssessActions(claim);
  const [a] = await rawQuery<{ id: string }>(`SELECT id FROM actions WHERE exclusion_group = $1 AND variant = $2`, [ASSESS_GROUP(claim), variant]);
  return a!.id;
}

const raise = async (grantId: string, node: string | null, summary: string, detail: Record<string, unknown>, kind: "raised" | "outcome" = "raised") =>
  (await raiseToMandate({ grantId, kind, targetNodeId: node, source: "a test", summary, detail }))!.id;

const handled = async (id: string) =>
  (await rawQuery<{ by: string | null }>(`SELECT handled_by AS by FROM mandate_inbox WHERE id = $1 AND handled_at IS NOT NULL`, [id]))[0]?.by ?? null;

const assess = (claim: string) =>
  rawQuery(`INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current) VALUES ($1, 'supported', 0.7, 'r', true)`, [claim]);

describe("items whose work is commissioned", () => {
  it("closes every open item asking for the same pass, and leaves other work on the node", async () => {
    const m = await mandate("same pass");
    const other = await mandate("another mandate");
    const claim = await seedClaim("same pass");
    const standard = await passRow(claim);
    const asked = await raise(m.grantId, claim, "The replication is not weighed.", { action_id: standard });
    const unconcluded = await raise(m.grantId, claim, "A pass ended without a conclusion.", { outcome: "unconcluded", passes: 1, action_ids: [standard] }, "outcome");
    const curate = await seedAction({ group: `curate:${claim}`, costMicroUsd: OWL, claimId: claim, kind: "curate" });
    const curation = await raise(m.grantId, claim, "A curation is wanted.", { action_id: curate });
    const theirs = await raise(other.grantId, claim, "Theirs.", { action_id: standard });

    const r = await m.commission({ target: claim });
    expect(r.ok).toBe(true);
    expect(await handled(asked)).toBe("officer");
    expect(await handled(unconcluded)).toBe("officer");
    expect(await handled(curation)).toBeNull();
    expect(await handled(theirs)).toBeNull();
    // What the brief may not have carried is put in front of the decider.
    expect(r.message).toContain("The replication is not weighed.");
    expect(r.message).not.toContain("last assessed");
  });

  it("closes the item when the work is named by its ledger row", async () => {
    const m = await mandate("by row");
    const target = await seedAction({ group: "ingest:by-row", costMicroUsd: OWL, kind: "ingest", targetRef: "https://example.org/a" });
    const item = await raise(m.grantId, null, "Read this source.", { action_id: target });
    expect(await m.commission({ action_id: target })).toMatchObject({ ok: true });
    expect(await handled(item)).toBe("officer");
  });

  it("leaves the items open when the commission is refused", async () => {
    const m = await mandate("refused");
    const claim = await seedClaim("refused");
    const item = await raise(m.grantId, claim, "x", { action_id: await passRow(claim) });
    expect(await m.commission({ target: claim, budget_owls: 11 })).toMatchObject({ ok: false });
    expect(await handled(item)).toBeNull();
  });

  it("says a node was assessed after the work was asked for, and still commissions", async () => {
    const m = await mandate("judged since");
    const claim = await seedClaim("judged since");
    await raise(m.grantId, claim, "x", { action_id: await passRow(claim) });
    await assess(claim);
    const r = await m.commission({ target: claim });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/last assessed .* after this work was asked for/);
  });

  it("tells an item's reader what became of the work", async () => {
    const m = await mandate("state");
    const claim = await seedClaim("state");
    const row = await passRow(claim);
    const item = { detail: { action_id: row }, created_at: new Date(Date.now() - 60_000) };
    expect(await itemWorkState(item)).toBe("");
    await commissionNodePass({ payer: { kind: "grant", grantId: m.grantId }, claimId: claim, budgetMicroUsd: OWL, brief: "b", commissionedBy: "lookout" });
    expect(await itemWorkState(item)).toContain("already paid for");
    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [row]);
    expect(await itemWorkState(item)).toContain("running now");
    await assess(claim);
    expect(await itemWorkState(item)).toContain("after this item was first raised");
    const ingest = await seedAction({ group: "ingest:state", costMicroUsd: OWL, kind: "ingest", status: "done" });
    expect(await itemWorkState({ ...item, detail: { action_id: ingest } })).toContain("has run since");
    expect(await itemWorkState({ ...item, detail: { note: "no work named" } })).toBe("");
  });
});
