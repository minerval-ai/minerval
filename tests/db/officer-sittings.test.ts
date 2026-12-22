/**
 * What a program officer's sitting leaves behind (program-officer.ts): a
 * petition with a run waiting that it was shown and did not decide goes to
 * the Grantmaker; one filed while it sat, which was in no brief, is read by
 * another officer's sitting. The model loop is scripted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const loop = vi.hoisted(() => ({ sittings: [] as Array<(brief: string) => Promise<void>>, briefs: [] as string[] }));
vi.mock("../../src/llm/client.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toolUseLoop: vi.fn(async (options: { initialMessages: Array<{ content: unknown }> }) => {
    const brief = String(options.initialMessages[0]!.content);
    loop.briefs.push(brief);
    await loop.sittings.shift()?.(brief);
    return { messages: [], text: "" };
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { workMandateInbox } from "../../src/llm/agents/program-officer.js";
import { decidePetition, filePetition, getPetition } from "../../src/services/petition-service.js";
import { OWL, seedGrantWithJob, seedUser } from "./helpers.js";

async function mandate(): Promise<string> {
  const { grantId } = await seedGrantWithJob({ funderId: await seedUser("sitting-funder"), budgetMicroUsd: 50 * OWL });
  await rawQuery(`UPDATE grants SET status = 'active', pace = '{"kind":"as_needed"}'::jsonb WHERE id = $1`, [grantId]);
  return grantId;
}

const petition = (grantId: string, plan: string) =>
  filePetition({ grantId, kind: "more_budget", askedMicroUsd: OWL / 2, plan, requesterAgent: "claim_steward", waiting: true });

const refuse = (petitionId: string) =>
  decidePetition({ petitionId, decision: "refuse", reason: "The budget it has covers this.", decidedBy: "officer" });

const escalations = async (grantId: string) =>
  (await rawQuery<{ id: string }>(`SELECT id FROM petitions WHERE grant_id = $1 AND status = 'escalated'`, [grantId])).map((r) => r.id);

beforeEach(() => {
  loop.sittings.length = 0;
  loop.briefs.length = 0;
});

describe("a petition filed while an officer sits", () => {
  it("is decided by another officer's sitting, and never reaches the Grantmaker", async () => {
    const grantId = await mandate();
    const first = await petition(grantId, "Read the first trial's appendix.");
    let second = "";
    loop.sittings.push(
      async () => {
        second = await petition(grantId, "Read the second trial's appendix.");
        await refuse(first);
      },
      async () => {
        await refuse(second);
      }
    );
    await workMandateInbox(grantId);

    expect(loop.briefs).toHaveLength(2);
    expect(loop.briefs[0]).not.toContain("second trial's appendix");
    expect(loop.briefs[1]).toContain("second trial's appendix");
    expect((await getPetition(second))!.status).toBe("refused");
    expect(await escalations(grantId)).toEqual([]);
  });

  it("goes to the Grantmaker only when an officer has read it and left it", async () => {
    const grantId = await mandate();
    const first = await petition(grantId, "Read the first trial's appendix.");
    let second = "";
    loop.sittings.push(async () => {
      second = await petition(grantId, "Read the second trial's appendix.");
    });
    await workMandateInbox(grantId);

    // The second sitting decided nothing either, and there is no third.
    expect(loop.briefs).toHaveLength(2);
    expect((await escalations(grantId)).sort()).toEqual([first, second].sort());
  });
});
