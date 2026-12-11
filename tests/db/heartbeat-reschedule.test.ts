/**
 * Changing a standing agent's heartbeat moves its next run with it: the new
 * interval from its last run (services/heartbeat.ts).
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedGrantWithJob, seedUser } from "./helpers.js";
import { createCorrespondent, updateCorrespondent } from "../../src/services/correspondent-service.js";
import { createLookout, updateLookout } from "../../src/services/lookout-service.js";

const HOUR = 3_600_000;

async function mandate(): Promise<string> {
  const funder = await seedUser("heartbeat");
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 20_000_000 });
  return grantId;
}

async function dueAt(table: "correspondents" | "lookouts", id: string): Promise<number> {
  const [r] = await rawQuery<{ next_due_at: Date }>(`SELECT next_due_at FROM ${table} WHERE id = $1`, [id]);
  return new Date(r!.next_due_at).getTime();
}

describe("a heartbeat change", () => {
  it("moves a correspondent's next run to the new interval from its last run", async () => {
    const grantId = await mandate();
    const res = await createCorrespondent({
      grantId, title: "Notes", brief: "Tell the readers following this question what moved in its argument and why it matters.",
      audience: "followers", heartbeatHours: 84, createdBy: "test",
    });
    if (!res.ok) throw new Error(res.message);
    const lastRun = new Date(Date.now() - 25 * HOUR);
    await rawQuery(`UPDATE correspondents SET last_run_at = $2, next_due_at = $3 WHERE id = $1`, [
      res.correspondentId, lastRun, new Date(lastRun.getTime() + 84 * HOUR),
    ]);
    const up = await updateCorrespondent({ grantId, correspondentId: res.correspondentId, heartbeatHours: 8 });
    expect(up.ok).toBe(true);
    expect(await dueAt("correspondents", res.correspondentId)).toBe(lastRun.getTime() + 8 * HOUR);
  });

  it("moves a lookout's next run the same way, and leaves it where it was when the heartbeat is unchanged", async () => {
    const grantId = await mandate();
    const res = await createLookout({
      grantId, title: "Watch", heartbeatHours: 72,
      brief: "Watch the reporting on this event for corrections and new primary sources worth ingesting.",
      createdBy: "grantmaker:review",
    });
    if (!res.ok) throw new Error(res.message);
    const lastRun = new Date(Date.now() - 10 * HOUR);
    const oldDue = new Date(lastRun.getTime() + 72 * HOUR);
    await rawQuery(`UPDATE lookouts SET last_run_at = $2, next_due_at = $3 WHERE id = $1`, [res.lookoutId, lastRun, oldDue]);

    await updateLookout({ grantId, lookoutId: res.lookoutId, heartbeatHours: 72 });
    expect(await dueAt("lookouts", res.lookoutId)).toBe(oldDue.getTime());

    await updateLookout({ grantId, lookoutId: res.lookoutId, heartbeatHours: 6 });
    expect(await dueAt("lookouts", res.lookoutId)).toBe(lastRun.getTime() + 6 * HOUR);
  });
});
