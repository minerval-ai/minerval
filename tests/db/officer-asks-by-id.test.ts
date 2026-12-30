/**
 * A mandate's officers and Grantmaker act on its undecided petitions and
 * inbox items by id, held and escalated ones included (#1816), and a petition
 * an officer refused and then escalated is the Grantmaker's to decide (#1288).
 */
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";

const briefs = vi.hoisted(() => {
  // No sitting starts on its own when an item is raised: each test holds its own.
  process.env.OFFICER_SITTINGS_ENABLED = "false";
  return [] as string[];
});
// A sitting's model loop, standing in: it keeps the brief and decides nothing.
vi.mock("../../src/llm/client.js", async (orig) => ({
  ...(await orig<typeof import("../../src/llm/client.js")>()),
  toolUseLoop: vi.fn(async (opts: { initialMessages: Array<{ content: unknown }> }) => {
    briefs.push(String(opts.initialMessages[0]?.content ?? ""));
    return { content: "Done.", toolCalls: [], iterations: 1 };
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { filePetition, getPetition } from "../../src/services/petition-service.js";
import { raiseToMandate } from "../../src/services/mandate-inbox-service.js";
import { escalationDigest, executeOfficerTool, workMandateInbox } from "../../src/llm/agents/program-officer.js";
import { OWL, seedAction, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

async function mandate(name: string) {
  const funder = await seedUser(name);
  const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
  const grant = { id: grantId, title: "t", objective: "o", budget_job_id: jobId, funder_user_id: funder, daily: 0, escrow: 50 * OWL };
  const as = (role: "officer" | "grantmaker") => async (tool: string, input: Record<string, unknown>) =>
    JSON.parse(await executeOfficerTool(tool, input, { grant, role, labels: new Map(), limitMicroUsd: 10 * OWL, decidedBy: role } as never));
  const node = await seedClaim(name);
  const petition = () =>
    filePetition({ grantId, kind: "follow_up", askedMicroUsd: 2 * OWL, plan: "Read the trials.", requesterAgent: "steward", requesterNodeId: node, waiting: true });
  const item = async () => (await raiseToMandate({ grantId, targetNodeId: node, source: "a test", summary: "Look at this." }))!.id;
  return { grantId, node, officer: as("officer"), grantmaker: as("grantmaker"), petition, item };
}

const row = async (id: string) =>
  (await rawQuery<{ handled: boolean; held: boolean; escalated: boolean }>(
    `SELECT handled_at IS NOT NULL AS handled, held_until IS NOT NULL AS held, escalated_at IS NOT NULL AS escalated FROM mandate_inbox WHERE id = $1`,
    [id]
  ))[0]!;

describe("asks named by id", () => {
  it("holds, holds again and declines an item no brief listed", async () => {
    const m = await mandate("item by id");
    const id = await m.item();
    expect(await m.officer("hold", { item: id, in_hours: 2, criteria: "the replication" })).toMatchObject({ success: true, id });
    expect(await m.officer("hold", { item: id, in_hours: 48, criteria: "the second replication" })).toMatchObject({ success: true });
    const [h] = await rawQuery<{ far: boolean }>(`SELECT held_until > now() + interval '40 hours' AS far FROM mandate_inbox WHERE id = $1`, [id]);
    expect(h!.far).toBe(true);
    expect(await m.officer("decline", { item: id, reason: "Not now." })).toMatchObject({ success: true });
    expect(await row(id)).toMatchObject({ handled: true });
    expect(await m.officer("escalate", { item: id, note: "n" })).toMatchObject({ success: false, message: expect.stringContaining("already handled") });
  });

  it("puts a held item in front of the Grantmaker when it is escalated", async () => {
    const m = await mandate("held then escalated");
    const id = await m.item();
    await m.officer("hold", { item: id, in_hours: 48, criteria: "c" });
    expect(await m.officer("escalate", { item: id, note: "It bears on the direction." })).toMatchObject({ success: true });
    expect(await row(id)).toMatchObject({ held: false, escalated: true });
    expect((await escalationDigest(m.grantId)).text).toContain(id);
    expect(await m.officer("escalate", { item: id, note: "again" })).toMatchObject({ success: false });
    expect(await m.grantmaker("decline", { item: id, reason: "No." })).toMatchObject({ success: true });
  });

  it("decides a held petition before its hold ends", async () => {
    const m = await mandate("held petition");
    const id = await m.petition();
    expect(await m.officer("hold", { item: id, in_hours: 5, criteria: "c" })).toMatchObject({ success: true, id });
    expect(await m.officer("hold", { item: id, in_hours: 9, criteria: "c" })).toMatchObject({ success: true });
    const r = await m.officer("decide_petitions", { decisions: [{ petition: id, decision: "follow_up", owls: 1, reason: "It is clear now." }] });
    expect(r.results[0]).toMatchObject({ ok: true });
    expect((await getPetition(id))!.status).toBe("follow_up");
  });

  it("lists what is held on the nodes a sitting has in front of it, by id", async () => {
    const m = await mandate("brief");
    const [item, petition] = [await m.item(), await m.petition()];
    await m.officer("hold", { item, in_hours: 5, criteria: "whether the ingest lands" });
    await m.officer("hold", { item: petition, in_hours: 5, criteria: "what the sibling finds" });
    await m.item();
    briefs.length = 0;
    await workMandateInbox(m.grantId);
    expect(briefs).toHaveLength(1);
    const held = briefs[0]!.split("## Held, on the nodes in front of you")[1]!;
    expect(held).toContain(item);
    expect(held).toContain("whether the ingest lands");
    expect(held).toContain(petition);
  });

  it("refuses an id that is not this mandate's, and a commission naming one buys nothing", async () => {
    const m = await mandate("mine");
    const theirs = await (await mandate("theirs")).item();
    const petition = await m.petition();
    for (const item of [theirs, randomUUID(), "i9"]) {
      expect(await m.officer("decline", { item, reason: "r" })).toMatchObject({ success: false });
    }
    expect(await row(theirs)).toMatchObject({ handled: false });
    const target = await seedAction({ group: `ingest:${m.grantId}`, costMicroUsd: OWL, kind: "ingest" });
    const entry = { action_id: target, budget_owls: 1, brief: "b", reason: "r" };
    for (const item of [theirs, petition]) {
      const r = await m.officer("commission", { entries: [{ ...entry, item }] });
      expect(r.results[0]).toMatchObject({ ok: false, message: expect.stringContaining("Nothing was commissioned") });
    }
    const mine = await m.item();
    expect((await m.officer("commission", { entries: [{ ...entry, item: mine }] })).results[0]).toMatchObject({ ok: true });
    expect(await row(mine)).toMatchObject({ handled: true });
  });
});

describe("a petition refused and then escalated (#1288)", () => {
  it("is reopened, and the Grantmaker decides it", async () => {
    const m = await mandate("refused then escalated");
    const id = await m.petition();
    await m.officer("decide_petitions", { decisions: [{ petition: id, decision: "refuse", reason: "The policy." }] });
    expect(await m.officer("escalate", { item: id, note: "I refused this in error." })).toMatchObject({ success: true });
    expect(await getPetition(id)).toMatchObject({ status: "escalated", reason: "I refused this in error.", decided_by: null, decided_at: null, waiting: false });
    const r = await m.grantmaker("decide_petitions", { decisions: [{ petition: id, decision: "follow_up", owls: 2, reason: "Worth it." }] });
    expect(r.results[0]).toMatchObject({ ok: true });
    expect(await getPetition(id)).toMatchObject({ status: "follow_up", decided_by: "grantmaker" });
  });

  it("says so, and sends nothing, when the petition was granted or the Grantmaker refused it", async () => {
    const m = await mandate("decided");
    const granted = await m.petition();
    await m.officer("decide_petitions", { decisions: [{ petition: granted, decision: "follow_up", owls: 1, reason: "r" }] });
    const refused = await m.petition();
    await m.grantmaker("decide_petitions", { decisions: [{ petition: refused, decision: "refuse", reason: "r" }] });
    for (const id of [granted, refused]) {
      expect(await m.officer("escalate", { item: id, note: "n" })).toMatchObject({ success: false, message: expect.stringContaining("already decided") });
    }
    const [n] = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM events WHERE grant_id = $1 AND kind = 'escalated'`, [m.grantId]);
    expect(n!.n).toBe(0);
  });
});
