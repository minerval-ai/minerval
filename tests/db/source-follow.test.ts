/**
 * A source followed from its submission to the assessment of what it brings
 * in (services/source-follow-service.ts): the orders a submission asked for
 * are placed once it is read, on its unassessed nodes, the most important
 * first and no more than asked; and the progress read says where the
 * reading and each node stand.
 */
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../../src/queue/client.js", () => ({
  enqueueContribution: vi.fn().mockResolvedValue(undefined),
}));

import { rawQuery } from "../../src/db/client.js";
import { createSourceProposal } from "../../src/services/intake-service.js";
import { getSourceProgress, orderAssessmentsForSource } from "../../src/services/source-follow-service.js";

async function contributor() {
  const [c] = await rawQuery<{ id: string }>(
    `INSERT INTO contributors (display_name, external_id) VALUES ('follow test', $1) RETURNING id`,
    [`dbtest:follow:${randomUUID()}`]
  );
  return c!.id;
}

async function claim(sourceId: string, importance: number, status?: string) {
  const [c] = await rawQuery<{ id: string }>(
    `INSERT INTO claims (text, importance) VALUES ($1, $2) RETURNING id`,
    [`A claim the document states (${randomUUID().slice(0, 8)})`, importance]
  );
  await rawQuery(
    `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance) VALUES ($1, $2, 'its words', 'affirms')`,
    [c!.id, sourceId]
  );
  if (status) {
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, $2, 0.8, 'dbtest')`,
      [c!.id, status]
    );
  }
  return c!.id;
}

async function submitted(assessClaims?: number) {
  const who = await contributor();
  const { contribution, sourceId } = await createSourceProposal({
    url: `https://example.org/${randomUUID()}`,
    contributorId: who,
    assessClaims,
  });
  return { who, contributionId: contribution.id, sourceId };
}

async function read(sourceId: string, contributionId: string) {
  await rawQuery(`UPDATE contributions SET review_status = 'accepted' WHERE id = $1`, [contributionId]);
  await rawQuery(
    `INSERT INTO jobs (type, status, input, completed_at) VALUES ('url_extraction', 'completed', $1::jsonb, now())`,
    [JSON.stringify({ sourceId })]
  );
}

describe("a source followed through to assessment", () => {
  it("places the orders asked for once the source is read, most important first, and no more", async () => {
    const { who, contributionId, sourceId } = await submitted(2);
    const minor = await claim(sourceId, 0.2);
    const major = await claim(sourceId, 0.9);
    const middle = await claim(sourceId, 0.6);
    const settled = await claim(sourceId, 0.95, "supported");

    // Nothing is ordered before review accepts the submission.
    expect(await orderAssessmentsForSource(sourceId)).toBe(0);
    const waiting = await getSourceProgress(sourceId);
    expect(waiting!.reading).toBe("pending_review");
    expect(waiting!.assess_claims).toEqual({ asked: 2, ordered: 0 });

    await read(sourceId, contributionId);
    expect(await orderAssessmentsForSource(sourceId)).toBe(2);
    const orders = await rawQuery<{ claim_id: string; user_id: string; contribution_id: string }>(
      `SELECT claim_id, user_id, contribution_id FROM assessment_orders WHERE contribution_id = $1`,
      [contributionId]
    );
    expect(orders.map((o) => o.claim_id).sort()).toEqual([major, middle].sort());
    expect(orders.every((o) => o.user_id === who)).toBe(true);

    // A second call places nothing more: what was asked for is ordered.
    expect(await orderAssessmentsForSource(sourceId)).toBe(0);

    const progress = await getSourceProgress(sourceId);
    expect(progress!.reading).toBe("extracted");
    expect(progress!.read_at).not.toBeNull();
    expect(progress!.assess_claims).toEqual({ asked: 2, ordered: 2 });
    expect(progress!.counts).toEqual({ stated: 4, assessed: 1, running: 0, queued: 2, unassessed: 1 });
    const state = new Map(progress!.nodes.map((n) => [n.id, n.state]));
    expect(state.get(major)).toBe("queued");
    expect(state.get(middle)).toBe("queued");
    expect(state.get(minor)).toBe("unassessed");
    expect(state.get(settled)).toBe("assessed");
    expect(progress!.nodes.find((n) => n.id === settled)!.status).toBe("supported");
    expect(progress!.nodes[0]!.page_url).toContain("/claims/");
  });

  it("orders nothing for a submission that asked for a reading only", async () => {
    const { contributionId, sourceId } = await submitted();
    await claim(sourceId, 0.9);
    await read(sourceId, contributionId);
    expect(await orderAssessmentsForSource(sourceId)).toBe(0);
    const progress = await getSourceProgress(sourceId);
    expect(progress!.assess_claims).toBeNull();
    expect(progress!.counts).toMatchObject({ stated: 1, unassessed: 1, queued: 0 });
  });

  it("returns null for a source the graph does not hold", async () => {
    expect(await getSourceProgress(randomUUID())).toBeNull();
    expect(await getSourceProgress("not-an-id")).toBeNull();
  });
});
