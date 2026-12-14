/**
 * Whether a node's Steward has reviewed an instance (§VII.4; migration 0240,
 * instance-review-service.ts), against real SQL.
 *
 *  - An instance recorded by anyone but the node's Steward is live and not
 *    yet reviewed. On an assessed node the page marks it and a note reaches
 *    the node's inbox; a second recording by the same run on the same node
 *    adds to that note, not a second one. On a node not yet assessed the
 *    page marks none and no note is sent, and a pass that begins with no
 *    judgment in force reviews what was recorded before it.
 *  - The Steward's own recording is reviewed and sends no note.
 *  - Ordering, correcting, detaching, reattaching, and set_instance_order's
 *    reviewed_instance_ids review it.
 *  - The reads serve the state, and the default order puts an instance not
 *    yet reviewed after the reviewed ones.
 *  - The migration's backfill marks rows recorded before it as reviewed.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";
import { executeStewardTool } from "../../src/llm/tools/steward-tools.js";
import { executeInstanceTool } from "../../src/llm/tools/instance-tools.js";
import { runWithUsageContext, type UsageContext } from "../../src/llm/usage-context.js";
import { getClaimInstancePage, listOrderedClaimInstances } from "../../src/services/claim-instance-service.js";
import { getClaimInstances } from "../../src/services/claim-service.js";
import { addArgument } from "../../src/services/argument-service.js";
import { getArgumentView } from "../../src/services/argument-view-service.js";
import { getQuestionDetail } from "../../src/services/question-service.js";
import {
  INSTANCE_RECORDED_TRIGGER,
  nodeAssessed,
  reviewBeforeFirstAssessment,
  unreviewedInstanceCount,
  unreviewedInstancesNote,
} from "../../src/services/instance-review-service.js";

async function source(title: string) {
  const url = `https://dbtest.example/${randomUUID()}`;
  await rawQuery(`INSERT INTO sources (url, title, source_type) VALUES ($1, $2, 'news_article')`, [url, title]);
  return url;
}

const at = <T>(ctx: UsageContext, fn: () => Promise<T>) => runWithUsageContext(ctx, fn);
const steward = async (name: string, input: Record<string, unknown>) =>
  JSON.parse(await executeStewardTool(name, input));
const asAgent = async (agent: string, runId: string, name: string, input: Record<string, unknown>) =>
  JSON.parse(
    (await at({ agent, runId }, () =>
      executeInstanceTool(name, input, { role: agent as never })
    ))!
  );

async function review(id: string, table = "claim_instances") {
  const [row] = await rawQuery<{ reviewed_at: Date | null; reviewed_by: string | null }>(
    `SELECT reviewed_at, reviewed_by FROM ${table} WHERE id = $1`,
    [id]
  );
  return row!;
}

/** Give a node a judgment in force, as its first assessing pass would. */
async function assess(nodeId: string, kind: "claim" | "question" = "claim") {
  if (kind === "question") {
    await rawQuery(
      `INSERT INTO question_assessments (claim_id, standing, reasoning_trace) VALUES ($1, 'open', 'assessed')`,
      [nodeId]
    );
  } else {
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, 'supported', 0.7, 'assessed')`,
      [nodeId]
    );
  }
  return nodeId;
}
const assessedClaim = async (label: string) => assess(await seedClaim(label));

async function notes(nodeId: string) {
  return rawQuery<{ id: string; body: string; paid: boolean; sender_ref: string | null }>(
    `SELECT id, body, paid, sender_ref FROM node_messages WHERE node_id = $1 AND trigger = $2 ORDER BY created_at`,
    [nodeId, INSTANCE_RECORDED_TRIGGER]
  );
}

describe("migration 0240: the review columns", () => {
  it("records a row written by any other path reviewed, and backfills old rows as reviewed", async () => {
    const claim = await seedClaim("review default");
    const url = await source("Plain");
    const [s] = await rawQuery<{ id: string }>(`SELECT id FROM sources WHERE url = $1`, [url]);
    const [byDefault] = await rawQuery<{ id: string; reviewed_at: Date | null }>(
      `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance) VALUES ($1, $2, 'p', 'affirms')
       RETURNING id, reviewed_at`,
      [claim, s!.id]
    );
    expect(byDefault!.reviewed_at).not.toBeNull();

    // A row as it stood before the migration: no review recorded.
    const [old] = await rawQuery<{ id: string }>(
      `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance, reviewed_at, created_at)
       VALUES ($1, $2, 'old', 'affirms', NULL, '2025-01-02T03:04:05Z') RETURNING id`,
      [claim, s!.id]
    );
    const sql = readFileSync(resolve(import.meta.dirname, "../../src/db/migrations/0240_instance_review.sql"), "utf8");
    const backfill = sql
      .split("--> statement-breakpoint")
      .map((x) => x.trim())
      .filter((x) => x.startsWith("UPDATE"));
    expect(backfill).toHaveLength(2);
    for (const stmt of backfill) await rawQuery(stmt.replace(/;$/, "") + ` WHERE id = '${old!.id}'`);
    const after = await review(old!.id);
    expect(after.reviewed_at?.toISOString()).toBe("2025-01-02T03:04:05.000Z");
    expect(after.reviewed_by).toBeNull();
  });
});

describe("an instance recorded by another agent", () => {
  it("is live and not yet reviewed, and one note per run and node reaches the node's inbox", async () => {
    const claim = await assessedClaim("a claim the Researcher meets");
    const run = randomUUID();
    const url1 = await source("The first report");
    const url2 = await source("The second report");
    const [slotBefore] = await rawQuery<{ steward_state: string; steward_trigger: string | null }>(
      `SELECT steward_state, steward_trigger FROM claims WHERE id = $1`,
      [claim]
    );

    const first = await asAgent("researcher", run, "record_claim_instance", {
      claim_id: claim, url: url1, verbatim_text: "The claim, as the first report says it.", stance: "affirms",
    });
    expect(first).toMatchObject({ success: true, reviewed: false });
    expect(first.message).toMatch(/not yet reviewed by the claim's Steward/);
    expect(await review(first.instance_id)).toEqual({ reviewed_at: null, reviewed_by: null });

    let inbox = await notes(claim);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.paid).toBe(false);
    expect(inbox[0]!.body).toMatch(/the Researcher recorded where a source states this node/);
    expect(inbox[0]!.body).toContain("The first report");
    expect(inbox[0]!.body).toContain("The claim, as the first report says it.");
    expect(inbox[0]!.body).toContain(first.instance_id);
    expect(inbox[0]!.body).toMatch(/affirms/);
    expect(inbox[0]!.body).toMatch(/not yet reviewed by its Steward/);

    // The same run records again on the same node: the note grows.
    const second = await asAgent("researcher", run, "record_claim_instance", {
      claim_id: claim, url: url2, verbatim_text: "The second report denies it.", stance: "denies",
    });
    inbox = await notes(claim);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.body).toContain(second.instance_id);
    expect(inbox[0]!.body).toContain("The second report denies it.");

    // Another run is another note.
    const url3 = await source("A third report");
    await asAgent("curator", randomUUID(), "record_claim_instance", {
      claim_id: claim, url: url3, verbatim_text: "A third voice.", stance: "affirms",
    });
    inbox = await notes(claim);
    expect(inbox).toHaveLength(2);
    expect(inbox[1]!.body).toMatch(/the Curator recorded/);

    // No pass was asked for: the note waits for the next one, and the node's
    // slot is as the recording found it.
    const [slot] = await rawQuery<{ steward_state: string; steward_trigger: string | null }>(
      `SELECT steward_state, steward_trigger FROM claims WHERE id = $1`,
      [claim]
    );
    expect(slot).toEqual(slotBefore);
    expect(await unreviewedInstanceCount(claim)).toBe(3);
  });

  it("from another node's Steward is not reviewed either", async () => {
    const a = await seedClaim("the node the run stewards");
    const b = await assessedClaim("the node a source states");
    const url = await source("A paper about B");
    const out = await at({ agent: "steward", claimId: a, runId: randomUUID() }, () =>
      steward("record_claim_instance", { claim_id: b, url, verbatim_text: "B.", stance: "affirms" })
    );
    expect(out).toMatchObject({ success: true, reviewed: false });
    const inbox = await notes(b);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.body).toContain(`the Steward of node ${a}`);
  });

  it("the node's own Steward's recording is reviewed and sends no note", async () => {
    const claim = await seedClaim("a claim its Steward records on");
    const url = await source("The Steward's source");
    const out = await at({ agent: "steward", claimId: claim, runId: randomUUID() }, () =>
      steward("record_claim_instance", { claim_id: claim, url, verbatim_text: "Stated.", stance: "affirms" })
    );
    expect(out).toMatchObject({ success: true, reviewed: true });
    const r = await review(out.instance_id);
    expect(r.reviewed_at).not.toBeNull();
    expect(r.reviewed_by).toBe("claim_steward");
    expect(await notes(claim)).toHaveLength(0);
  });

  it("is served unreviewed, and follows the reviewed instances in the default order", async () => {
    const claim = await assessedClaim("a claim whose page is read");
    const ownUrl = await source("Reviewed source");
    const otherUrl = await source("Unreviewed source");
    const other = await asAgent("researcher", randomUUID(), "record_claim_instance", {
      claim_id: claim, url: otherUrl, verbatim_text: "Earlier, unreviewed.", stance: "affirms", source_date: "1990",
    });
    const own = await at({ agent: "steward", claimId: claim }, () =>
      steward("record_claim_instance", {
        claim_id: claim, url: ownUrl, verbatim_text: "Later, reviewed.", stance: "affirms", source_date: "2020",
      })
    );

    const listed = await listOrderedClaimInstances(claim);
    expect(listed.map((i) => i.id)).toEqual([own.instance_id, other.instance_id]);
    expect(listed[1]).toMatchObject({
      reviewed: false, marked_unreviewed: true, recorded_by: "researcher", reviewed_at: null,
    });
    expect(listed[0]).toMatchObject({ reviewed: true, reviewed_by: "claim_steward", recorded_by: "claim_steward" });

    const page = await getClaimInstancePage(claim);
    if ("error" in page) throw new Error(page.error);
    expect(page.instances[1]).toMatchObject({ id: other.instance_id, reviewed: false, recorded_by: "researcher" });

    const mcp = await getClaimInstances(claim);
    expect(mcp.find((i) => i.id === other.instance_id)).toMatchObject({ reviewed: false, recorded_by: "researcher" });
  });
});

describe("the Steward reviews an instance", () => {
  async function unreviewed(claim: string) {
    const url = await source(`Source ${randomUUID()}`);
    const out = await asAgent("curator", randomUUID(), "record_claim_instance", {
      claim_id: claim, url, verbatim_text: "Recorded by the Curator.", stance: "affirms",
    });
    expect(out.reviewed).toBe(false);
    return out.instance_id as string;
  }
  const asSteward = (claim: string, name: string, input: Record<string, unknown>) =>
    at({ agent: "steward", claimId: claim }, () => steward(name, { claim_id: claim, ...input }));

  it("by ordering, correcting, detaching or reattaching it", async () => {
    const claim = await seedClaim("a claim its Steward curates");
    const ordered = await unreviewed(claim);
    const corrected = await unreviewed(claim);
    const detached = await unreviewed(claim);

    expect(await asSteward(claim, "set_instance_order", { instance_ids: [ordered] })).toMatchObject({ success: true });
    expect((await review(ordered)).reviewed_by).toBe("claim_steward");

    expect(
      await asSteward(claim, "update_claim_instance", { instance_id: corrected, speaker: "Someone", reasoning: "named" })
    ).toMatchObject({ success: true });
    expect((await review(corrected)).reviewed_at).not.toBeNull();

    expect(await asSteward(claim, "detach_claim_instance", { instance_id: detached, reason: "another proposition" }))
      .toMatchObject({ success: true });
    expect((await review(detached)).reviewed_at).not.toBeNull();
    expect(await unreviewedInstanceCount(claim)).toBe(0);

    // Reattaching one recorded reviewed keeps its review.
    const before = await review(detached);
    await asSteward(claim, "reattach_claim_instance", { instance_id: detached, reason: "it belongs" });
    expect(await review(detached)).toEqual(before);
  });

  it("with reviewed_instance_ids, with no other change, a claim's and an argument's alike", async () => {
    const claim = await assessedClaim("a claim with an argument");
    const kept = await unreviewed(claim);
    const ranked = await unreviewed(claim);
    await asSteward(claim, "set_instance_order", { instance_ids: [ranked] });

    const argument = await addArgument({
      claimId: claim, stance: "for", name: "the argument", content: "Because of this, the claim.", createdBy: "claim_steward",
    });
    const argUrl = await source("A blog that makes the argument");
    const argRun = randomUUID();
    const argInst = await asAgent("researcher", argRun, "record_argument_instance", {
      argument_id: argument.id, url: argUrl, verbatim_text: "Because of this.", stance: "advances", reading: "full",
    });
    expect(argInst).toMatchObject({ success: true, reviewed: false });
    expect((await review(argInst.instance_id, "argument_instances")).reviewed_at).toBeNull();
    expect((await notes(claim)).some((n) => n.body.includes(argInst.instance_id))).toBe(true);
    const view = await getArgumentView(argument.id, { include: ["instances"] } as never);
    expect((view as { instances: Array<{ id: string; reviewed: boolean }> }).instances[0]).toMatchObject({
      id: argInst.instance_id,
      reviewed: false,
      marked_unreviewed: true,
    });

    const foreign = randomUUID();
    const out = await asSteward(claim, "set_instance_order", {
      reviewed_instance_ids: [kept, argInst.instance_id, foreign],
    });
    expect(out).toMatchObject({ success: true });
    expect(out.reviewed.sort()).toEqual([kept, argInst.instance_id].sort());
    expect(out.not_found).toEqual([foreign]);
    expect((await review(kept)).reviewed_by).toBe("claim_steward");
    expect((await review(argInst.instance_id, "argument_instances")).reviewed_by).toBe("claim_steward");

    // The order set earlier stands: a call without instance_ids leaves it.
    const [rank] = await rawQuery<{ display_rank: number | null }>(
      `SELECT display_rank FROM claim_instances WHERE id = $1`,
      [ranked]
    );
    expect(rank!.display_rank).toBe(1);
    expect(await unreviewedInstanceCount(claim)).toBe(0);

    // Another node's Steward may not review this node's instances.
    const other = await seedClaim("another node");
    const refused = await at({ agent: "steward", claimId: other }, () =>
      steward("set_instance_order", { claim_id: claim, reviewed_instance_ids: [kept] })
    );
    expect(refused).toMatchObject({ success: false });
  });

  it("on a question: recorded by another agent it is unreviewed, and the question's page says so", async () => {
    const question = await seedClaim("which question is asked");
    await rawQuery(`UPDATE claims SET kind = 'question' WHERE id = $1`, [question]);
    await assess(question, "question");
    const url = await source("A survey that asks it");
    const out = await asAgent("curator", randomUUID(), "record_question_instance", {
      question_id: question, url, verbatim_text: "Which question is asked?", role: "asks",
    });
    expect(out).toMatchObject({ success: true });
    expect((await review(out.instance_id)).reviewed_at).toBeNull();
    expect((await notes(question))[0]!.body).toMatch(/question instance/);
    const detail = await getQuestionDetail(question);
    expect(detail.instances[0]).toMatchObject({
      id: out.instance_id, reviewed: false, marked_unreviewed: true, recorded_by: "curator",
    });

    // Reclassifying it is the Steward's review.
    await at({ agent: "steward", claimId: question }, () =>
      executeInstanceTool(
        "record_question_instance",
        { question_id: question, instance_id: out.instance_id, role: "answers" },
        { role: "question_steward" }
      )
    );
    expect((await review(out.instance_id)).reviewed_by).toBe("claim_steward");
  });
});

describe("on a node not yet assessed", () => {
  it("an instance someone else records is unreviewed, but the page marks none and no note is sent", async () => {
    const claim = await seedClaim("a claim no pass has assessed");
    expect(await nodeAssessed(claim)).toBe(false);
    const ownUrl = await source("A source the Steward records");
    const otherUrl = await source("A source the Curator records");
    const other = await asAgent("curator", randomUUID(), "record_claim_instance", {
      claim_id: claim, url: otherUrl, verbatim_text: "Earlier.", stance: "affirms", source_date: "1990",
    });
    expect(other).toMatchObject({ success: true, reviewed: false });
    const own = await at({ agent: "steward", claimId: claim }, () =>
      steward("record_claim_instance", {
        claim_id: claim, url: ownUrl, verbatim_text: "Later.", stance: "affirms", source_date: "2020",
      })
    );
    expect(await notes(claim)).toHaveLength(0);

    // Not marked, so it does not follow the reviewed ones: the date decides.
    const listed = await listOrderedClaimInstances(claim);
    expect(listed.map((i) => i.id)).toEqual([other.instance_id, own.instance_id]);
    expect(listed[0]).toMatchObject({ reviewed: false, marked_unreviewed: false });

    // The pass brief says the pass reviews them.
    expect(await unreviewedInstancesNote(claim, false)).toMatch(/when this pass ends, every instance recorded/);
  });

  it("a pass that begins with no judgment in force reviews what was recorded before it began", async () => {
    const claim = await seedClaim("a claim about to have its first pass");
    const argument = await addArgument({
      claimId: claim, stance: "for", name: "an argument", content: "Because, the claim.", createdBy: "claim_steward",
    });
    const before = await asAgent("researcher", randomUUID(), "record_claim_instance", {
      claim_id: claim, url: await source("Before the pass"), verbatim_text: "Before.", stance: "affirms",
    });
    const argBefore = await asAgent("researcher", randomUUID(), "record_argument_instance", {
      argument_id: argument.id, url: await source("An argument before"), verbatim_text: "Because.",
      stance: "advances", reading: "full",
    });
    const [{ now: passStartedAt }] = (await rawQuery<{ now: Date }>(`SELECT clock_timestamp() AS now`)) as [{ now: Date }];
    const during = await asAgent("curator", randomUUID(), "record_claim_instance", {
      claim_id: claim, url: await source("During the pass"), verbatim_text: "During.", stance: "affirms",
    });

    expect(await reviewBeforeFirstAssessment(claim, passStartedAt)).toBe(2);
    expect(await review(before.instance_id)).toMatchObject({ reviewed_by: "claim_steward" });
    expect((await review(argBefore.instance_id, "argument_instances")).reviewed_by).toBe("claim_steward");
    expect((await review(during.instance_id)).reviewed_at).toBeNull();
    expect(await notes(claim)).toHaveLength(0);

    // The pass left a judgment: what was recorded during it is now marked.
    await assess(claim);
    const listed = await listOrderedClaimInstances(claim);
    expect(listed.find((i) => i.id === during.instance_id)).toMatchObject({ marked_unreviewed: true });
    expect(listed.find((i) => i.id === before.instance_id)).toMatchObject({ marked_unreviewed: false, reviewed: true });
    expect(await unreviewedInstancesNote(claim, true)).toMatch(/the page marks it as not yet reviewed/);
  });
});
