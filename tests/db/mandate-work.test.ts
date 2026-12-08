/**
 * What a mandate's page reads about its work, against real Postgres: each
 * kind counted whole (claims, questions and quantities are all judgments), a
 * node judged twice listed once with its passes, the kinds paged and ordered,
 * its Grantmaker's notes kept as a history with a cap, where its Grantmaker
 * stands, and who may read a mandate that has not started.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { rawQuery } from "../../src/db/client.js";
import { seedAction, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";
import {
  MANDATE_UPDATES_KEPT,
  grantmakerSittings,
  grantmakerStanding,
  listMandateUpdates,
  listMandateWork,
  mandateFindings,
  mandateWorkCounts,
  recordMandateUpdate,
} from "../../src/services/mandate-work-service.js";
import { getPublicMandate, listMandatesPage, readableMandateRef } from "../../src/services/mandate-service.js";

async function mandate(grantStatus = "active") {
  const funder = await seedUser("work-funder");
  const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000, grantStatus });
  return { funder, grantId, jobId, ref: { id: grantId, budgetJobId: jobId } };
}

describe("a mandate's completed work", () => {
  it("counts claims, questions and quantities as judgments, and a node judged twice once", async () => {
    const { jobId, ref } = await mandate();
    const claim = await seedClaim("work claim");
    const question = await seedClaim("work question");
    const quantity = await seedClaim("work quantity");
    await rawQuery(`UPDATE claims SET importance = 9 WHERE id = $1`, [question]);
    await rawQuery(`UPDATE claims SET importance = 2 WHERE id = $1`, [claim]);
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, funded_by_job_id, assessed_at, is_current)
       VALUES ($1, 'doubtful', 0.5, 't', $2, now() - interval '2 hours', false),
              ($1, 'supported', 0.8, 't', $2, now() - interval '1 hour', true)`,
      [claim, jobId]
    );
    await rawQuery(
      `INSERT INTO question_assessments (claim_id, standing, reasoning_trace, funded_by_job_id, assessed_at)
       VALUES ($1, 'open', 't', $2, now() - interval '3 hours')`,
      [question, jobId]
    );
    await rawQuery(
      `INSERT INTO quantity_estimates (claim_id, estimate, work, funded_by_job_id, assessed_at)
       VALUES ($1, '{}'::jsonb, 'w', $2, now())`,
      [quantity, jobId]
    );
    // Another payer's judgment is not this mandate's work.
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, 'supported', 0.9, 't')`,
      [await seedClaim("someone else's")]
    );

    const counts = await mandateWorkCounts(ref);
    expect(counts.assessments).toEqual({ nodes: 3, claims: 1, questions: 1, quantities: 1, passes: 4 });

    const recent = await listMandateWork(ref, { kind: "assessments" });
    expect(recent.total).toBe(3);
    expect(recent.items.map((i) => i.claim_id)).toEqual([quantity, claim, question]);
    const judgedTwice = recent.items.find((i) => i.claim_id === claim)!;
    expect(judgedTwice).toMatchObject({ node_kind: "claim", verdict: "supported", passes: 2 });

    const important = await listMandateWork(ref, { kind: "assessments", order: "importance" });
    expect(important.items[0]!.claim_id).toBe(question);

    const questions = await listMandateWork(ref, { kind: "assessments", node: "question" });
    expect(questions.total).toBe(1);
    expect(questions.items[0]).toMatchObject({ claim_id: question, node_kind: "question", verdict: "open" });

    const second = await listMandateWork(ref, { kind: "assessments", limit: 1, offset: 1 });
    expect(second.total).toBe(3);
    expect(second.items.map((i) => i.claim_id)).toEqual([claim]);
  });

  it("sets the node's judgment in force now beside the verdict the mandate's pass recorded", async () => {
    const { jobId, ref } = await mandate();
    const moved = await seedClaim("work claim a later pass moved");
    const kept = await seedClaim("work claim still as judged");
    // The mandate judged both; another payer has since judged the first again.
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, funded_by_job_id, assessed_at, is_current)
       VALUES ($1, 'supported', 0.55, 't', $3, now() - interval '2 days', false),
              ($2, 'supported', 0.7, 't', $3, now() - interval '2 days', true)`,
      [moved, kept, jobId]
    );
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, assessed_at, is_current)
       VALUES ($1, 'doubtful', 0.72, 't', now(), true)`,
      [moved]
    );

    const page = await listMandateWork(ref, { kind: "assessments" });
    expect(page.total).toBe(2);
    expect(page.items.find((i) => i.claim_id === moved)).toMatchObject({
      verdict: "supported",
      passes: 1,
      current_verdict: "doubtful",
    });
    expect(page.items.find((i) => i.claim_id === moved)!.current_assessed_at).toBeTruthy();
    expect(page.items.find((i) => i.claim_id === kept)).toMatchObject({
      verdict: "supported",
      current_verdict: "supported",
    });
  });

  it("lists research, proposals and findings, each with its whole count", async () => {
    const { funder, grantId, jobId, ref } = await mandate();
    const node = await seedClaim("work node");
    await rawQuery(
      `INSERT INTO research_runs (grant_id, claim_id, requested_by, task, model, model_tier, ceiling_micro_usd, status)
       VALUES ($1, $2, 'grantmaker', 'Find the trial registry entry', 'm', 'standard', 1000000, 'done')`,
      [grantId, node]
    );
    await rawQuery(
      `INSERT INTO contributions (claim_id, contributor_id, contribution_type, content, review_status, funded_by_job_id)
       VALUES ($1, $2, 'propose_claim', 'A proposed node', 'accepted', $3),
              ($1, $2, 'evidence', 'Not a proposal', 'accepted', $3)`,
      [node, funder, jobId]
    );
    await rawQuery(
      `INSERT INTO agent_findings (headline, account, claim_id, importance, agent, job_id, status)
       VALUES ('A finding', 'What was found.', $1, 6, 'grantmaker', $2, 'published'),
              ('A bigger finding', 'What was found.', $1, 9, 'grantmaker', $2, 'published')`,
      [node, jobId]
    );

    const counts = await mandateWorkCounts(ref);
    expect(counts).toMatchObject({ research: 1, proposals: 1, findings: 2, sources: 0, requests: 0 });

    const research = await listMandateWork(ref, { kind: "research" });
    expect(research.total).toBe(1);
    expect(research.items[0]).toMatchObject({ task: "Find the trial registry entry", claim_id: node });

    const proposals = await listMandateWork(ref, { kind: "proposals" });
    expect(proposals.items.map((i) => i.text)).toEqual(["A proposed node"]);

    expect((await mandateFindings(ref, 1)).map((f) => f.headline)).toEqual(["A bigger finding"]);
    expect((await listMandateWork(ref, { kind: "sources" })).total).toBe(0);
    expect((await listMandateWork(ref, { kind: "requests" })).total).toBe(0);
  });
});

describe("a Grantmaker's updates", () => {
  it("keeps each note, newest first, and the latest as last_review", async () => {
    const { grantId } = await mandate();
    await recordMandateUpdate(grantId, "First note.");
    await recordMandateUpdate(grantId, "Second note.");
    const page = await listMandateUpdates(grantId);
    expect(page.total).toBe(2);
    expect(page.updates.map((u) => u.note)).toEqual(["Second note.", "First note."]);
    const [row] = await rawQuery<{ note: string }>(
      `SELECT mandate->'last_review'->>'note' AS note FROM grants WHERE id = $1`,
      [grantId]
    );
    expect(row!.note).toBe("Second note.");
    expect((await listMandateUpdates(grantId, { limit: 1, offset: 1 })).updates[0]!.note).toBe("First note.");
  });

  it("keeps no more than its cap, dropping the oldest", async () => {
    const { grantId } = await mandate();
    const old = Array.from({ length: MANDATE_UPDATES_KEPT }, (_, i) => ({ at: new Date().toISOString(), note: `n${i}` }));
    await rawQuery(`UPDATE grants SET mandate = jsonb_build_object('updates', $2::jsonb) WHERE id = $1`, [
      grantId,
      JSON.stringify(old),
    ]);
    await recordMandateUpdate(grantId, "newest");
    const page = await listMandateUpdates(grantId, { limit: 50 });
    expect(page.total).toBe(MANDATE_UPDATES_KEPT);
    expect(page.updates[0]!.note).toBe("newest");
    const last = await listMandateUpdates(grantId, { limit: 1, offset: MANDATE_UPDATES_KEPT - 1 });
    expect(last.updates[0]!.note).toBe("n1");
  });

  it("shows the one note of a mandate written before notes were kept", async () => {
    const { grantId } = await mandate();
    await rawQuery(
      `UPDATE grants SET mandate = jsonb_build_object('last_review', jsonb_build_object('at', now(), 'note', 'Only one.')) WHERE id = $1`,
      [grantId]
    );
    const page = await listMandateUpdates(grantId);
    expect(page.updates.map((u) => u.note)).toEqual(["Only one."]);
  });
});

describe("where a mandate's Grantmaker stands", () => {
  it("is none without a live session", async () => {
    const { grantId } = await mandate();
    expect((await grantmakerStanding(grantId)).state).toBe("none");
  });

  it("is waiting with its check-in, the runs still open and the nodes watched", async () => {
    const { grantId } = await mandate();
    const session = randomUUID();
    await rawQuery(`INSERT INTO agent_sessions (id, role, status) VALUES ($1, 'grantmaker', 'waiting')`, [session]);
    await rawQuery(`UPDATE grants SET grantmaker_session_id = $2 WHERE id = $1`, [grantId, session]);
    const open = await seedAction({ group: `standing-${randomUUID()}`, costMicroUsd: 1000 });
    const node = await seedClaim("watched");
    const due = new Date(Date.now() + 3_600_000);
    await rawQuery(
      `INSERT INTO subscriptions (subscriber_kind, subscriber_ref, filter, due_at, reason, created_by)
       VALUES ('session', $1, $2::jsonb, NULL, 'r', 'dbtest'), ('session', $1, $3::jsonb, NULL, 'r', 'dbtest'), ('session', $1, '{}'::jsonb, $4, 'r', 'dbtest')`,
      [session, JSON.stringify({ action_ids: [open] }), JSON.stringify({ node_ids: [node] }), due]
    );
    const standing = await grantmakerStanding(grantId);
    expect(standing).toMatchObject({ state: "waiting", runs_awaited: 1, nodes_watched: 1, spend_threshold: false });
    expect(new Date(standing.check_in_at!).getTime()).toBe(due.getTime());
  });
});

describe("a Grantmaker's sittings", () => {
  it("lists its review passes newest first, the one under way unfinished, and says which are public", async () => {
    const { jobId, ref } = await mandate();
    await rawQuery(
      `INSERT INTO agent_runs (agent, job_id, started_at, finished_at, outcome, steps, private_reasons)
       VALUES ('mandate_review', $1, now() - interval '2 hours', now() - interval '1 hour', 'ok', 14, '{}'),
              ('mandate_review', $1, now() - interval '5 minutes', NULL, NULL, 3, '{input:grantmaker-brief}'),
              ('steward', $1, now(), now(), 'ok', 9, '{}')`,
      [jobId]
    );
    const sittings = await grantmakerSittings(ref);
    expect(sittings.map((s) => [s.finished_at === null, s.steps, s.public])).toEqual([
      [true, 3, false],
      [false, 14, true],
    ]);
  });
});

describe("who may read a mandate", () => {
  // A mandate made before directing the public graph was public was promised
  // privacy until it started (tests/db/directed-in-public.test.ts has the rest).
  it("shows one made before the rule that has not started to its funder and to nobody else", async () => {
    const { funder, grantId, jobId } = await mandate("pending_approval");
    await rawQuery(`UPDATE grants SET directed_in_public = false WHERE id = $1`, [grantId]);
    const stranger = await seedUser("work-stranger");
    expect(await readableMandateRef(grantId, null)).toBeNull();
    expect(await readableMandateRef(grantId, stranger)).toBeNull();
    expect(await readableMandateRef(grantId, funder)).toEqual({ id: grantId, budgetJobId: jobId });
    expect(await getPublicMandate(grantId, stranger)).toBeNull();
    const own = await getPublicMandate(grantId, funder);
    expect(own?.id).toBe(grantId);
  });

  it("shows one directed in public that has not started to anyone", async () => {
    const { grantId, jobId } = await mandate("pending_approval");
    expect(await readableMandateRef(grantId, null)).toEqual({ id: grantId, budgetJobId: jobId });
    expect(await getPublicMandate(grantId, null)).toMatchObject({ id: grantId, directed_in_public: true });
  });

  it("shows a live one to anyone, with its counts, and, made before the rule, funder notes only to its funder", async () => {
    const { funder, grantId, jobId } = await mandate();
    await rawQuery(`UPDATE grants SET directed_in_public = false WHERE id = $1`, [grantId]);
    expect(await readableMandateRef(grantId, null)).toEqual({ id: grantId, budgetJobId: jobId });
    await rawQuery(
      `UPDATE grants SET mandate = jsonb_build_object('funder_notes', jsonb_build_array(jsonb_build_object('at', now(), 'note', 'Look at the registry.'))) WHERE id = $1`,
      [grantId]
    );
    const pub = await getPublicMandate(grantId, null);
    expect(pub?.work_counts.assessments.nodes).toBe(0);
    expect(pub?.grantmaker.state).toBe("none");
    expect(pub?.funder_notes ?? []).toEqual([]);
    const own = await getPublicMandate(grantId, funder);
    expect(own?.funder_notes?.length).toBe(1);
  });
});

describe("the list of mandates", () => {
  // Other tests leave mandates behind, so each check here finds its own by a word no other title has.
  async function named(word: string, opts: { grantStatus?: string; jobStatus?: string; budget?: number; funder?: string } = {}) {
    const funder = opts.funder ?? (await seedUser("list-funder"));
    const { grantId, jobId } = await seedGrantWithJob({
      funderId: funder,
      budgetMicroUsd: opts.budget ?? 10_000_000,
      grantStatus: opts.grantStatus,
      jobStatus: opts.jobStatus,
    });
    await rawQuery(`UPDATE grants SET mandate = jsonb_build_object('title', $2::text, 'objective', 'An objective.') WHERE id = $1`, [
      grantId,
      `Listed ${word}`,
    ]);
    return { funder, grantId, jobId };
  }

  it("finds by words, counts each state, and keeps drafts out of the public list", async () => {
    const word = `zq${randomUUID().slice(0, 8)}`;
    const active = await named(word, { budget: 30_000_000 });
    const paused = await named(word, { jobStatus: "paused_budget", budget: 20_000_000 });
    const finished = await named(word, { grantStatus: "completed" });
    const draft = await named(word, { grantStatus: "pending_approval" });
    await named("something else entirely");

    const any = await listMandatesPage({ q: word, state: "any" });
    expect(any.total).toBe(3);
    expect(any.states).toMatchObject({ any: 3, live: 2, active: 1, paused: 1, finished: 1 });
    expect(any.mandates.map((m) => m.id)).toEqual([active.grantId, paused.grantId, finished.grantId]);
    expect(any.mandates.map((m) => m.id)).not.toContain(draft.grantId);
    expect(any.scopes.mine).toBeNull();

    const live = await listMandatesPage({ q: word });
    expect(live.mandates.map((m) => m.id)).toEqual([active.grantId, paused.grantId]);
    expect((await listMandatesPage({ q: word, state: "paused" })).mandates.map((m) => m.id)).toEqual([paused.grantId]);

    const second = await listMandatesPage({ q: word, state: "any", limit: 1, offset: 1 });
    expect(second.total).toBe(3);
    expect(second.mandates.map((m) => m.id)).toEqual([paused.grantId]);
  });

  it("matches a wildcard in the words as itself", async () => {
    const word = `zq${randomUUID().slice(0, 8)}`;
    await named(word);
    expect((await listMandatesPage({ q: `${word.slice(0, 4)}%${word.slice(-2)}`, state: "any" })).total).toBe(0);
  });

  it("lists a funder's own from the first draft, what needs them first, and counts the nodes judged", async () => {
    const word = `zq${randomUUID().slice(0, 8)}`;
    const funder = await seedUser("list-owner");
    const working = await named(word, { funder });
    const draft = await named(word, { funder, grantStatus: "pending_approval" });
    await named(word);
    const claim = await seedClaim("listed claim");
    const question = await seedClaim("listed question");
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, funded_by_job_id) VALUES ($1, 'supported', 0.7, 't', $2)`,
      [claim, working.jobId]
    );
    await rawQuery(
      `INSERT INTO question_assessments (claim_id, standing, reasoning_trace, funded_by_job_id) VALUES ($1, 'open', 't', $2)`,
      [question, working.jobId]
    );

    const mine = await listMandatesPage({ scope: "mine", viewerUserId: funder, state: "any", q: word });
    expect(mine.mandates.map((m) => m.id)).toEqual([draft.grantId, working.grantId]);
    expect(mine.mandates.map((m) => m.needs_you)).toEqual([true, false]);
    expect(mine.mandates[1]!.assessments).toBe(2);
    expect(mine.states.needs_you).toBe(1);
    expect(mine.scopes.mine).toBe(2);

    expect((await listMandatesPage({ scope: "mine", state: "any", q: word })).mandates).toEqual([]);
    const pub = await listMandatesPage({ q: word, state: "any", viewerUserId: funder });
    expect(pub.mandates.find((m) => m.id === working.grantId)?.needs_you).toBe(false);
    expect(pub.mandates.some((m) => m.id === draft.grantId)).toBe(false);
  });
});
