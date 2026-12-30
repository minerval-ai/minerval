/**
 * A node's lookout over real SQL (lookout-service.ts, fundLookoutRuns;
 * lookout-budget-service.ts; lookout-tools.ts). Its Steward puts a budget
 * in its charge from the node's fund, each share keeping its funder; the
 * budget pays for its runs and what they commission: each run is placed
 * with all the budget holds, and what it does not spend stays in the
 * budget. A lookout whose budget cannot pay for a run does not run: it is
 * paused, the node's inbox is told, and it resumes once its budget can.
 * Retiring it gives its budget back to the fund. What the lookout passes on
 * goes to its Steward's inbox. It follows feeds as a mandate's lookout does,
 * and GET /lookouts/:id/feed-items reads what they brought. Only the node's
 * own Steward changes it or its feeds; a mandate's lookouts are refused to
 * it.
 */
import { describe, it, expect, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const net = vi.hoisted(() => ({ pages: new Map<string, string>(), fetched: [] as string[] }));

vi.mock("../../src/services/url-guard.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/services/url-guard.js")>();
  return {
    ...real,
    assertPublicHttpUrl: async (raw: string) => new URL(raw),
    fetchPublicUrl: async (url: string) => {
      net.fetched.push(url);
      const body = net.pages.get(url);
      if (body === undefined) throw new Error(`Failed to fetch ${url}: 404`);
      return body;
    },
  };
});

import { rawQuery } from "../../src/db/client.js";
import { ASSESS_GROUP, completeAction, openDueAgentRuns } from "../../src/services/action-service.js";
import { commissionNodePass } from "../../src/services/commission-service.js";
import { grantCommittedMicroUsd } from "../../src/services/regrant-service.js";
import {
  flagNote,
  flagReassessment,
  fundLookoutRuns,
  getLookout,
  listLookoutFlags,
  lookoutRunCostMicroUsd,
} from "../../src/services/lookout-service.js";
import { LOOKOUT_BUDGET_GROUP, lookoutBudgetState } from "../../src/services/lookout-budget-service.js";
import { NODE_FUND_GROUP, addToNodeFund, nodeFundHistory, nodeFundLeftMicroUsd } from "../../src/services/node-fund-service.js";
import { executeLookoutTool, nodeLookoutNote as stewardLookoutNote } from "../../src/llm/tools/lookout-tools.js";
import { executeNodeFundTool } from "../../src/llm/tools/node-fund-tools.js";
import { getUsageContext, runWithUsageContext, withPassBudget } from "../../src/llm/usage-context.js";
import { feedPollTick } from "../../src/workers/lookout-triggers.js";
import { OWL, creditOwls, owlBalance, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

/** The lookout tools as a Steward's run calls them: the poster is the node the run is on. */
const executeStewardLookoutTool = async (name: string, input: Record<string, unknown>) => {
  const nodeId = getUsageContext().claimId!;
  return executeLookoutTool(name, input, { poster: { kind: "node", nodeId }, createdBy: `steward:${nodeId}` });
};

function rss(site: string, ids: string[]): string {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed at ${site}</title><link>${site}</link>
    ${ids.map((i) => `<item><title>Post ${i}</title><link>${site}/p/${i}</link><guid>${site}/p/${i}</guid><description>About ${i}</description></item>`).join("")}
  </channel></rss>`;
}

const BRIEF =
  "Watch the two trials this verdict rests on for retractions, corrections and failed replications.";

async function standardRow(claimId: string): Promise<string> {
  const [r] = await rawQuery<{ id: string }>(
    `SELECT id FROM actions WHERE exclusion_group = $1 AND variant = 'standard'`,
    [ASSESS_GROUP(claimId)]
  );
  return r!.id;
}

/** A running Steward pass on a fresh node, paid by a person or a mandate, and a way to act inside it. */
async function stewardPass(payer: "user" | "grant", budgetOwls = 4) {
  const node = await seedClaim("watched");
  const user = await seedUser("steward-lookout funder");
  let grantId: string | null = null;
  if (payer === "user") {
    await creditOwls(user, 20 * OWL);
  } else {
    grantId = (await seedGrantWithJob({ funderId: user, budgetMicroUsd: 50 * OWL })).grantId;
  }
  const res = await commissionNodePass({
    payer: payer === "user" ? { kind: "user", userId: user } : { kind: "grant", grantId: grantId! },
    claimId: node,
    budgetMicroUsd: budgetOwls * OWL,
    brief: "Look at this node.",
    commissionedBy: payer === "user" ? "person" : "program_officer",
  });
  if (!res.ok) throw new Error(res.message);
  const actionId = await standardRow(node);
  await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [actionId]);
  const inPass = async <T>(fn: () => Promise<T>, onNode = node) =>
    runWithUsageContext({ claimId: onNode, agent: "steward" }, () =>
      withPassBudget({ microUsd: budgetOwls * OWL, source: "a commission", funding: { actionId } }, fn)
    ).then((r) => r.value);
  const call = (name: string, input: Record<string, unknown>, onNode = node) =>
    inPass(async () => JSON.parse((await executeStewardLookoutTool(name, input))!), onNode);
  /** The Steward keeps part of its pass's budget in the node's fund (node_fund keep). */
  const keep = async (owls: number) => {
    const out = await inPass(async () => JSON.parse((await executeNodeFundTool("node_fund", { action: "keep", owls, reason: "For the watch." }))!));
    if (!out.success) throw new Error(out.message);
  };
  return { node, user, grantId, actionId, inPass, call, keep };
}

const fundRows = (nodeId: string) =>
  rawQuery<{ user_id: string | null; grant_id: string | null; amount: string; spent: string }>(
    `SELECT user_id, grant_id, amount_micro_usd::text AS amount, spent_micro_usd::text AS spent
       FROM action_allocations WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL
      ORDER BY created_at`,
    [NODE_FUND_GROUP(nodeId)]
  );

async function lookoutRun(lookoutId: string) {
  const [r] = await rawQuery<{ id: string; status: string }>(
    `SELECT id, status FROM actions WHERE exclusion_group = $1`,
    [`lookout:${lookoutId}`]
  );
  return r ?? null;
}

describe("a node's lookout", () => {
  it("takes no money from the pass at posting, watches the node by default, and without a budget starts paused", async () => {
    const s = await stewardPass("user");
    await s.keep(1);
    const balanceBefore = await owlBalance(s.user);
    const out = await s.inPass(async () => {
      const r = JSON.parse(
        (await executeStewardLookoutTool("post_lookout", { title: "Trial watch", brief: BRIEF, triggers: ["retraction", "graph"] }))!
      );
      return { r, ceiling: getUsageContext().passBudget!.microUsd };
    });
    expect(out.r.success).toBe(true);
    // Nothing left the pass for it.
    expect(out.ceiling).toBe(4 * OWL);
    expect(out.r.note).toContain("Its budget cannot pay for a run");
    expect(out.r.note).toContain("so it is paused; it starts on its own once update_lookout's budget_owls gives it one that can.");
    expect(out.r.note).toContain("This node's fund holds 1 owls");
    const lookout = (await getLookout(out.r.lookout_id))!;
    expect(lookout).toMatchObject({ node_id: s.node, grant_id: null, status: "paused", paused_for_fund: true, territory_claim_ids: [s.node] });
    // The node's fund pays for none of its runs.
    expect(await fundRows(s.node)).toEqual([{ user_id: s.user, grant_id: null, amount: String(OWL), spent: "0" }]);
    expect(await owlBalance(s.user)).toBe(balanceBefore);
    await openDueAgentRuns();
    await fundLookoutRuns();
    expect(await lookoutRun(lookout.id)).toBeNull();
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL);
    // The Steward's brief shows it paused, and the decision it awaits.
    const note = await stewardLookoutNote(s.node);
    expect(note).toContain(`${lookout.id} "Trial watch" (paused: its budget cannot pay for a run. It awaits your decision`);
    expect(note).toContain("update_lookout budget_owls");
    expect(note).toContain("moved from this node's fund, which holds 1 owls");
  });

  it("with a budget of 0 does not run: it pauses, tells the node, and resumes once its Steward gives it a budget", async () => {
    const s = await stewardPass("user");
    await s.keep(2);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF, budget_owls: 1 });
    expect(await getLookout(id)).toMatchObject({ status: "active" });
    // Its Steward takes the budget back: the lookout is active with nothing to pay for a run.
    const lowered = await s.call("update_lookout", { lookout_id: id, budget_owls: 0 });
    expect(lowered.success).toBe(true);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(2 * OWL);
    await openDueAgentRuns();
    expect((await lookoutRun(id))!.status).toBe("open");
    await fundLookoutRuns();
    expect(await getLookout(id)).toMatchObject({ status: "paused", paused_for_fund: true });
    expect((await lookoutRun(id))!.status).toBe("cancelled");
    // The fund paid nothing.
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(2 * OWL);
    const [m] = await rawQuery<{ body: string; sender_kind: string; trigger: string }>(
      `SELECT body, sender_kind, trigger FROM node_messages WHERE node_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [s.node]
    );
    expect(m).toMatchObject({ sender_kind: "lookout", trigger: "lookout_flag" });
    expect(m!.body).toContain(`Your lookout "Trial watch" (${id}) is paused: the budget in its charge holds 0 owls`);
    expect(m!.body).toContain(`Its brief: "${BRIEF}"`);
    expect(m!.body).toContain("resumes on its own");

    // Still short on the next tick: it stays paused, and is not reported again.
    await fundLookoutRuns();
    expect(await getLookout(id)).toMatchObject({ status: "paused", paused_for_fund: true });
    const [n] = await rawQuery<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM node_messages WHERE node_id = $1 AND sender_kind = 'lookout'`,
      [s.node]
    );
    expect(n!.n).toBe(1);

    // Its Steward gives it a budget: the next tick resumes it, due at once, and its run is placed from that budget.
    const topped = await s.call("update_lookout", { lookout_id: id, budget_owls: 1 });
    expect(topped.success).toBe(true);
    await fundLookoutRuns();
    const resumed = (await getLookout(id))!;
    expect(resumed).toMatchObject({ status: "active", paused_for_fund: false });
    expect(new Date(resumed.next_due_at).getTime()).toBeLessThanOrEqual(Date.now());
    await openDueAgentRuns();
    expect((await lookoutRun(id))!.status).toBe("open");
    await fundLookoutRuns();
    expect(await lookoutBudgetState(id)).toEqual({ heldMicroUsd: 0, outMicroUsd: OWL });
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL);

    // A lookout its Steward paused is not resumed by money.
    await s.call("update_lookout", { lookout_id: id, status: "paused" });
    await fundLookoutRuns();
    expect(await getLookout(id)).toMatchObject({ status: "paused", paused_for_fund: false });
    // Resumed with a budget that cannot pay for a run, it stays paused until one can.
    await rawQuery(`UPDATE actions SET status = 'running' WHERE exclusion_group = $1`, [`lookout:${id}`]);
    await completeAction((await lookoutRun(id))!.id, OWL);
    const resumedShort = await s.call("update_lookout", { lookout_id: id, status: "active" });
    expect(resumedShort.message).toContain("so it stays paused until budget_owls gives it one that can");
    expect(await getLookout(id)).toMatchObject({ status: "paused", paused_for_fund: true });
  });

  it("starts paused when posted with no budget, and starts once its Steward gives it one", async () => {
    const s = await stewardPass("user");
    const posted = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF });
    expect(posted.success).toBe(true);
    expect(posted.note).toContain("so it is paused");
    expect(await getLookout(posted.lookout_id)).toMatchObject({ status: "paused", paused_for_fund: true });
    await openDueAgentRuns();
    expect(await lookoutRun(posted.lookout_id)).toBeNull();
    await s.keep(1);
    // Money in the node's fund is not money in its charge.
    await fundLookoutRuns();
    expect(await getLookout(posted.lookout_id)).toMatchObject({ status: "paused", paused_for_fund: true });
    await s.call("update_lookout", { lookout_id: posted.lookout_id, budget_owls: 1 });
    await fundLookoutRuns();
    expect(await getLookout(posted.lookout_id)).toMatchObject({ status: "active", paused_for_fund: false });
  });

  it("sends what it passes on to its Steward's inbox, unpaid", async () => {
    const s = await stewardPass("user");
    await s.keep(2);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF });
    const other = await seedClaim("rests on the trial");

    const note = await flagNote({ lookoutId: id, text: "The second trial's registry entry changed its primary outcome." });
    expect(note).toMatchObject({ ok: true, note: "Sent to your Steward's inbox, for its next pass." });

    const raised = await flagReassessment({
      lookoutId: id,
      grantId: null,
      claimId: other,
      rationale: "Its cited trial was retracted on Crossref this week.",
      budgetMicroUsd: 0.4 * OWL,
    });
    expect(JSON.stringify(raised)).toContain("Sent to your Steward's inbox");
    const bodies = (
      await rawQuery<{ body: string }>(`SELECT body FROM node_messages WHERE node_id = $1 ORDER BY created_at`, [s.node])
    ).map((r) => r.body);
    expect(bodies.some((b) => b.includes("registry entry changed"))).toBe(true);
    expect(bodies.some((b) => b.includes(`raises node ${other}`) && b.includes("retracted on Crossref"))).toBe(true);
    // Passing on pays for nothing: the fund is as the Steward left it.
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(2 * OWL);
    const [onPass] = await rawQuery<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM action_allocations WHERE exclusion_group = $1 AND released_at IS NULL`,
      [ASSESS_GROUP(other)]
    );
    expect(onPass!.n).toBe(0);
  });

  it("holds a budget drawn from the node's fund; each run is placed with all of it, and what a run leaves stays in it", async () => {
    const s = await stewardPass("user");
    await s.keep(3);
    const posted = await s.call("post_lookout", {
      title: "Trial watch", brief: BRIEF, budget_owls: 2, budget_guidance: "Passes on this node only.",
    });
    expect(posted.success).toBe(true);
    const id = posted.lookout_id as string;
    expect(posted.budget).toMatchObject({ held_owls: 2, guidance: "Passes on this node only." });
    // Moved from the fund, keeping its funder; the fund is what goes back to.
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL);
    const held = await rawQuery<{ user_id: string; fund_group: string; amount: string }>(
      `SELECT user_id, fund_group, amount_micro_usd::text AS amount FROM action_allocations
        WHERE exclusion_group = $1 AND action_id IS NULL AND released_at IS NULL`,
      [LOOKOUT_BUDGET_GROUP(id)]
    );
    expect(held).toEqual([{ user_id: s.user, fund_group: NODE_FUND_GROUP(s.node), amount: String(2 * OWL) }]);

    await openDueAgentRuns();
    const row = (await lookoutRun(id))!;
    expect(await fundLookoutRuns()).toBeGreaterThanOrEqual(1);
    // The run was placed with the whole budget, not the run's cap, and not from the fund.
    const onRun = await rawQuery<{ amount: string; fund_group: string; user_id: string }>(
      `SELECT amount_micro_usd::text AS amount, fund_group, user_id FROM action_allocations
        WHERE exclusion_group = $1 AND released_at IS NULL`,
      [`lookout:${id}`]
    );
    expect(onRun.reduce((t, r) => t + Number(r.amount), 0)).toBe(2 * OWL);
    expect(onRun.every((r) => r.fund_group === LOOKOUT_BUDGET_GROUP(id) && r.user_id === s.user)).toBe(true);
    expect(await lookoutBudgetState(id)).toEqual({ heldMicroUsd: 0, outMicroUsd: 2 * OWL });
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL);

    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [row.id]);
    await completeAction(row.id, 0.3 * OWL);
    expect(await lookoutBudgetState(id)).toEqual({ heldMicroUsd: 1.7 * OWL, outMicroUsd: 0 });
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL);

    // Retiring it gives what it holds back to the node's fund, to its funder.
    const balance = await owlBalance(s.user);
    const retired = await s.call("update_lookout", { lookout_id: id, status: "retired" });
    expect(retired.success).toBe(true);
    expect(retired.message).toContain("1.7 owls of its budget went back where it came from");
    expect(await lookoutBudgetState(id)).toEqual({ heldMicroUsd: 0, outMicroUsd: 0 });
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(2.7 * OWL);
    expect(await owlBalance(s.user)).toBe(balance);
  });

  it("leaves the node's fund as it is when retired, and only its own node's Steward may amend it", async () => {
    const s = await stewardPass("user");
    await s.keep(1);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF });
    const stranger = await seedClaim("another node");
    const refused = await s.call("update_lookout", { lookout_id: id, status: "retired" }, stranger);
    expect(refused.success).toBe(false);

    const balance = await owlBalance(s.user);
    const retired = await s.call("update_lookout", { lookout_id: id, status: "retired" });
    expect(retired).toMatchObject({ success: true, message: "Updated. Retired." });
    expect(await owlBalance(s.user)).toBe(balance);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL);
    expect(await stewardLookoutNote(s.node)).toBe("");
  });

  it("is retired when its node leaves the graph", async () => {
    const s = await stewardPass("user");
    await s.keep(1);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF });
    await rawQuery(`UPDATE claims SET state = 'merged' WHERE id = $1`, [s.node]);
    await fundLookoutRuns();
    expect(await getLookout(id)).toMatchObject({ status: "retired" });
  });

  it("pays a mandate's share of the node's fund without counting it twice against the mandate", async () => {
    const s = await stewardPass("grant");
    await s.keep(1);
    const before = await grantCommittedMicroUsd(s.grantId!);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF, budget_owls: lookoutRunCostMicroUsd() / OWL });
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(OWL - lookoutRunCostMicroUsd());
    await openDueAgentRuns();
    await fundLookoutRuns();
    expect((await lookoutRun(id))!.status).toBe("open");
    const placed = await rawQuery<{ grant_id: string | null; fund_group: string }>(
      `SELECT grant_id, fund_group FROM action_allocations WHERE exclusion_group = $1 AND released_at IS NULL`,
      [`lookout:${id}`]
    );
    expect(placed.every((r) => r.grant_id === s.grantId && r.fund_group === LOOKOUT_BUDGET_GROUP(id))).toBe(true);
    expect(await grantCommittedMicroUsd(s.grantId!)).toBe(before);

    // A mandate that closes takes its money out of the fund's reach.
    await rawQuery(`UPDATE grants SET status = 'completed' WHERE id = $1`, [s.grantId]);
    expect(await nodeFundLeftMicroUsd(s.node)).toBe(0);
  });

  it("is on the record: GET /claims/:id/lookouts shows its brief, the node's fund and flags, and not who paid", async () => {
    const s = await stewardPass("user");
    await s.keep(2);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF, budget_owls: 1 });
    await flagNote({ lookoutId: id, text: "The second trial's registry entry changed its primary outcome." });
    const { buildApp } = await import("../../src/server/app.js");
    const app: FastifyInstance = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: `/claims/${s.node}/lookouts` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.lookouts).toHaveLength(1);
      expect(body.lookouts[0]).toMatchObject({
        id, title: "Trial watch", brief: BRIEF, status: "active", paused_for_fund: false, fund_owls: 1, budget: { held_owls: 1 },
      });
      expect(body.lookouts[0].flags[0]).toMatchObject({ kind: "note" });
      expect(res.body).not.toContain(s.user);
      const missing = await app.inject({ method: "GET", url: `/claims/00000000-0000-4000-8000-000000000000/lookouts` });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
  it("follows a feed its Steward adds, which the tick polls, and GET /lookouts/:id/feed-items reads", async () => {
    const s = await stewardPass("user");
    await s.keep(2);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF, budget_owls: 1 });
    const site = `https://blog-${randomUUID().slice(0, 8)}.example`;
    net.pages.set(`${site}/feed`, rss(site, []));
    const added = await s.call("add_feed", { lookout_id: id, url: `${site}/feed` });
    expect(added).toMatchObject({ success: true });
    const [row] = await rawQuery<{ lookout_id: string }>(`SELECT lookout_id FROM lookout_feeds WHERE id = $1`, [added.feed_id]);
    expect(row!.lookout_id).toBe(id);

    net.pages.set(`${site}/feed`, rss(site, ["a", "b"]));
    await rawQuery(`UPDATE lookout_feeds SET next_poll_at = now() - interval '1 minute' WHERE id = $1`, [added.feed_id]);
    net.fetched.length = 0;
    await feedPollTick({ maxFeeds: 1000 });
    expect(net.fetched).toContain(`${site}/feed`);

    const tuned = await s.call("update_feed", { lookout_id: id, feed_id: added.feed_id, auto_ingest: true });
    expect(tuned).toMatchObject({ success: true });
    const report = await s.call("feed_report", { lookout_id: id });
    expect(report.feeds).toBe(1);

    const { buildApp } = await import("../../src/server/app.js");
    const app: FastifyInstance = await buildApp();
    try {
      const res = await app.inject({ method: "GET", url: `/lookouts/${id}/feed-items` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.lookout).toMatchObject({ id, node_id: s.node, mandate_id: null });
      expect(JSON.stringify(body)).toContain(`${site}/p/a`);
      const one = await app.inject({ method: "GET", url: `/lookouts/${id}/feed-items?feed_id=${added.feed_id}&status=new,seen` });
      expect(one.statusCode).toBe(200);
      const bad = await app.inject({ method: "GET", url: `/lookouts/${id}/feed-items?status=nonsense` });
      expect(bad.statusCode).toBe(400);
      const otherFeed = await app.inject({ method: "GET", url: `/lookouts/${id}/feed-items?feed_id=${randomUUID()}` });
      expect(otherFeed.statusCode).toBe(404);
      const missing = await app.inject({ method: "GET", url: `/lookouts/${randomUUID()}/feed-items` });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("refuses a Steward another node's lookout and a mandate's, and their feeds", async () => {
    const s = await stewardPass("user");
    const other = await stewardPass("user");
    const { lookout_id: theirs } = await other.call("post_lookout", { title: "Their watch", brief: BRIEF });
    const site = `https://blog-${randomUUID().slice(0, 8)}.example`;
    net.pages.set(`${site}/feed`, rss(site, []));
    const theirFeed = await other.call("add_feed", { lookout_id: theirs, url: `${site}/feed` });
    expect(theirFeed.success).toBe(true);

    const funder = await seedUser("mandate funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 10 * OWL });
    const [m] = await rawQuery<{ id: string }>(
      `INSERT INTO lookouts (grant_id, title, brief, heartbeat_hours, triggers)
       VALUES ($1, 'Mandate watch', $2, 24, '["manual"]'::jsonb) RETURNING id`,
      [grantId, BRIEF]
    );
    const mandates = m!.id;

    for (const lookoutId of [theirs, mandates]) {
      for (const [name, input] of [
        ["update_lookout", { brief: BRIEF + " Also corrections.", status: "paused" }],
        ["add_feed", { url: `${site}/feed` }],
        ["update_feed", { feed_id: theirFeed.feed_id, status: "removed" }],
        ["poke_lookout", { note: "Look again." }],
        ["lookout_report", {}],
        ["feed_report", {}],
      ] as const) {
        const r = await s.call(name, { lookout_id: lookoutId, ...input });
        expect(r, `${name} on ${lookoutId === theirs ? "another node's" : "a mandate's"} lookout`).toMatchObject({
          success: false,
          code: "NOT_FOUND",
        });
      }
    }
    expect(await getLookout(theirs)).toMatchObject({ status: "paused", paused_for_fund: true });
    expect(await getLookout(mandates)).toMatchObject({ status: "active" });
    const [feed] = await rawQuery<{ status: string }>(`SELECT status FROM lookout_feeds WHERE id = $1`, [theirFeed.feed_id]);
    expect(feed!.status).toBe("active");
    const listed = await s.call("list_lookouts", {});
    expect(JSON.stringify(listed)).not.toContain(theirs);
    expect(JSON.stringify(listed)).not.toContain(mandates);
  });
});

describe("a reassess flag and the pass that reads it (#1812)", () => {
  async function mandateLookout() {
    const node = await seedClaim("flagged");
    const { grantId } = await seedGrantWithJob({ funderId: await seedUser("flag funder"), budgetMicroUsd: 10 * OWL });
    const [l] = await rawQuery<{ id: string }>(
      `INSERT INTO lookouts (grant_id, title, brief, created_by) VALUES ($1, 'Trial watch', $2, 'dbtest') RETURNING id`,
      [grantId, BRIEF]
    );
    const flag = async (rationale: string) => {
      const r = await flagReassessment({ lookoutId: l!.id, grantId, claimId: node, rationale, budgetMicroUsd: 0 });
      if (!r.ok) throw new Error(r.problem);
      return r;
    };
    const unread = () =>
      rawQuery<{ body: string }>(
        `SELECT body FROM node_messages WHERE node_id = $1 AND trigger = 'lookout_flag' AND read_at IS NULL ORDER BY created_at`,
        [node]
      );
    return { node, grantId, lookoutId: l!.id, flag, unread };
  }

  it("raises a new flag after a pass answered the last one, whether or not the row is open again", async () => {
    const m = await mandateLookout();
    const first = await m.flag("The journal retracted the first trial.");
    await rawQuery(
      `UPDATE node_messages SET read_at = now(), answered_at = now(), outcome = 'no_change', outcome_note = 'It was never relied on.'
        WHERE node_id = $1`,
      [m.node]
    );
    // The row is reopened by other work on the node, and the node was not assessed anew.
    await rawQuery(`UPDATE actions SET status = 'open' WHERE exclusion_group = $1`, [ASSESS_GROUP(m.node)]);
    const [seen] = await listLookoutFlags(m.lookoutId);
    expect(seen).toMatchObject({ waiting: false, ran: true, moved: false, answer: "no_change", answer_note: "It was never relied on." });

    const second = await m.flag("A replication of the second trial failed.");
    expect(second.duplicate).toBe(false);
    expect(second.flag_id).not.toBe(first.flag_id);
    const waiting = await m.unread();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.body).toContain("replication of the second trial failed");
  });

  it("adds what a repeat says to the waiting flag, for the Steward and the mandate, unless the words are already there", async () => {
    const m = await mandateLookout();
    const first = await m.flag("The journal retracted the first trial.");
    const second = await m.flag("A replication of the second trial failed.");
    const third = await m.flag("The journal retracted the first trial.");
    expect([second, third].map((r) => [r.duplicate, r.flag_id])).toEqual([[true, first.flag_id], [true, first.flag_id]]);
    expect((await m.unread()).map((x) => x.body.split(": ").pop())).toEqual([
      "The journal retracted the first trial.",
      "A replication of the second trial failed.",
    ]);
    const inbox = await rawQuery<{ summary: string }>(`SELECT summary FROM mandate_inbox WHERE grant_id = $1`, [m.grantId]);
    expect(inbox.map((i) => i.summary)).toEqual(["The journal retracted the first trial.\nA replication of the second trial failed."]);
    const flags = await listLookoutFlags(m.lookoutId);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ repeats: 2, waiting: true, ran: false, answer: null });
  });
});

describe("a node's lookout that runs on a mandate's money", () => {
  it("is listed for the mandate that pays, with what it paid, and stays its Steward's to change", async () => {
    const s = await stewardPass("grant");
    await s.keep(2);
    const { lookout_id: id } = await s.call("post_lookout", { title: "Trial watch", brief: BRIEF, budget_owls: 2, budget_guidance: "Retractions only." });
    const asMandate = async (grantId: string, name: string, input: Record<string, unknown> = {}) =>
      JSON.parse((await executeLookoutTool(name, input, { poster: { kind: "mandate", grantId }, createdBy: "officer" }))!);

    const before = await asMandate(s.grantId!, "list_lookouts");
    expect(before).toMatchObject({ lookouts: 0, rows: [] });
    expect(before.on_nodes).toMatchObject([
      {
        id, title: "Trial watch", brief: BRIEF, status: "active", node_id: s.node,
        budget: { held_owls: 2, guidance: "Retractions only." }, fund_owls: 0,
        from_this_mandate: { spent_on_runs_owls: 0, unspent_owls: 2 },
      },
    ]);

    // One run, metered at half an owl; the rest goes back to the budget.
    await openDueAgentRuns();
    await fundLookoutRuns();
    const run = (await lookoutRun(id))!;
    expect((await asMandate(s.grantId!, "list_lookouts")).on_nodes[0].from_this_mandate).toEqual({ spent_on_runs_owls: 0, unspent_owls: 2 });
    await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [run.id]);
    await completeAction(run.id, OWL / 2);
    expect((await asMandate(s.grantId!, "list_lookouts")).on_nodes[0].from_this_mandate).toEqual({ spent_on_runs_owls: 0.5, unspent_owls: 1.5 });

    // Read, not changed; and no other mandate is shown it, nor the node told who pays.
    expect(await asMandate(s.grantId!, "update_lookout", { lookout_id: id, status: "retired" })).toMatchObject({ success: false, code: "NOT_FOUND" });
    const { grantId: other } = await seedGrantWithJob({ funderId: s.user, budgetMicroUsd: 5 * OWL });
    expect(await asMandate(other, "list_lookouts")).toEqual({ lookouts: 0, rows: [] });
    const own = await s.call("list_lookouts", {});
    expect(own.rows).toHaveLength(1);
    expect(JSON.stringify(own)).not.toContain(s.grantId!);
  });
});
