/**
 * A program officer posts and changes its own mandate's lookouts with the
 * lookout tools the Grantmaker has (lookout-tools.ts, program-officer.ts),
 * and is refused another mandate's. A lookout is work the mandate buys:
 * posting one changes nothing of the mandate itself.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { executeOfficerTool } from "../../src/llm/agents/program-officer.js";
import { getLookout } from "../../src/services/lookout-service.js";
import { OWL, seedGrantWithJob, seedUser } from "./helpers.js";

const BRIEF = "Watch the retraction record for the trials this mandate has paid passes on, and raise what moves.";

async function mandate() {
  const funder = await seedUser("officer-lookout funder");
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 20 * OWL });
  const [grant] = await rawQuery<Record<string, unknown>>(`SELECT * FROM grants WHERE id = $1`, [grantId]);
  return grant!;
}

/** An officer's sitting on `grant`, as the officer loop calls its tools. */
const officer = (grant: Record<string, unknown>) => async (name: string, input: Record<string, unknown>) =>
  JSON.parse(
    await executeOfficerTool(name, input, {
      grant,
      role: "officer",
      labels: new Map(),
      limitMicroUsd: OWL,
      decidedBy: "officer",
    } as unknown as Parameters<typeof executeOfficerTool>[2])
  );

describe("a program officer and its mandate's lookouts", () => {
  it("posts and changes a lookout on its own mandate, and leaves the mandate's terms, policy and budget alone", async () => {
    const grant = await mandate();
    const call = officer(grant);
    const posted = await call("post_lookout", {
      title: "Retraction watch",
      brief: BRIEF,
      triggers: ["retraction"],
      budget_owls: 2,
      budget_guidance: "Pass on what you find; commission nothing larger than half an owl.",
    });
    expect(posted).toMatchObject({ success: true });
    expect(posted.note).not.toContain("so it is paused");
    expect(await getLookout(posted.lookout_id)).toMatchObject({
      grant_id: grant.id,
      node_id: null,
      status: "active",
      created_by: "officer",
    });

    const changed = await call("update_lookout", { lookout_id: posted.lookout_id, heartbeat_hours: 48, status: "paused" });
    expect(changed).toMatchObject({ success: true });
    expect(await getLookout(posted.lookout_id)).toMatchObject({ heartbeat_hours: 48, status: "paused" });
    const listed = await call("list_lookouts", {});
    expect(listed).toMatchObject({ lookouts: 1 });

    const [after] = await rawQuery<Record<string, unknown>>(
      `SELECT name, mandate, allocation_policy, budget_job_id, plan, pace, status FROM grants WHERE id = $1`,
      [grant.id]
    );
    expect(after).toEqual({
      name: grant.name,
      mandate: grant.mandate,
      allocation_policy: grant.allocation_policy,
      budget_job_id: grant.budget_job_id,
      plan: grant.plan,
      pace: grant.pace,
      status: grant.status,
    });
  });

  it("is refused another mandate's lookout", async () => {
    const mine = await mandate();
    const theirs = await mandate();
    const posted = await officer(theirs)("post_lookout", { title: "Their watch", brief: BRIEF, triggers: ["manual"], budget_owls: 2 });
    expect(posted.success).toBe(true);

    const call = officer(mine);
    for (const [name, input] of [
      ["update_lookout", { status: "retired" }],
      ["add_feed", { url: "https://blog.example/feed" }],
      ["poke_lookout", { note: "Look again." }],
      ["lookout_report", {}],
      ["feed_report", {}],
    ] as const) {
      const r = await call(name, { lookout_id: posted.lookout_id, ...input });
      expect(r, name).toMatchObject({ success: false, code: "NOT_FOUND" });
    }
    expect(await getLookout(posted.lookout_id)).toMatchObject({ status: "active", grant_id: theirs.id });
    expect(JSON.stringify(await call("list_lookouts", {}))).not.toContain(posted.lookout_id);
  });
});
