/**
 * Instances ingestion records, and their review (§VII.4;
 * instance-review-service.ts), over real SQL. The extractor and matcher are
 * faked; everything else is real.
 *
 *  - Ingestion records its instances unreviewed, as any recorder but the
 *    node's Steward does.
 *  - On a node not yet assessed the page marks none and no note is sent;
 *    the node's first assessing pass reviews them.
 *  - On an assessed node the page marks it, and the node's Steward is sent
 *    a note named for the ingestion job.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";

const fake = vi.hoisted(() => ({
  claims: [] as Array<Record<string, unknown>>,
  matchTo: null as string | null,
}));

vi.mock("../../src/llm/agents/extractor.js", () => ({
  extractClaims: vi.fn(async () => fake.claims),
}));
vi.mock("../../src/llm/agents/matcher.js", () => ({
  matchClaim: vi.fn(async () => ({
    outcome: "match",
    is_match: true,
    matched_claim_id: fake.matchTo,
    instance_stance: "affirms",
  })),
}));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));
vi.mock("../../src/services/source-facts-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/source-facts-service.js")>()),
  refreshSourceFactsOnce: vi.fn(async () => {}),
}));
vi.mock("../../src/services/url-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/url-guard.js")>()),
  assertPublicHttpUrl: async (raw: string) => new URL(raw),
  fetchPublicUrl: async (url: string) => {
    throw new Error(`no page at ${url} in this test`);
  },
}));

import { handleUrlExtraction } from "../../src/workers/url-extraction.js";
import { createJob } from "../../src/services/job-service.js";
import { listOrderedClaimInstances } from "../../src/services/claim-instance-service.js";
import {
  INSTANCE_RECORDED_TRIGGER,
  reviewBeforeFirstAssessment,
} from "../../src/services/instance-review-service.js";

beforeEach(() => {
  fake.claims = [];
  fake.matchTo = null;
});

/** Ingest a stored document whose one statement the Matcher matches to `claimId`. */
async function ingestInto(claimId: string): Promise<{ jobId: string; instanceId: string }> {
  const url = `https://example.org/${randomUUID()}`;
  const [s] = await rawQuery<{ id: string }>(
    `INSERT INTO sources (url, title, raw_content) VALUES ($1, 'A report on the matter', $2) RETURNING id`,
    [url, "<p>A report that states the claim.</p>"]
  );
  fake.matchTo = claimId;
  fake.claims = [
    {
      verbatim_text: "The report states the claim.", context: null, proposed_canonical_form: "The claim holds.",
      claim_type: "empirical_verifiable", confidence: 0.9, importance: 0.5, contestation: 0.5,
      source_location: null, domains: [],
    },
  ];
  const job = await createJob("url_extraction", { sourceId: s!.id, url });
  await handleUrlExtraction({ sourceId: s!.id, jobId: job.id, url });
  const [inst] = await rawQuery<{ id: string }>(
    `SELECT id FROM claim_instances WHERE claim_id = $1 AND source_id = $2`,
    [claimId, s!.id]
  );
  return { jobId: job.id, instanceId: inst!.id };
}

async function review(id: string) {
  const [row] = await rawQuery<{ reviewed_at: Date | null; reviewed_by: string | null; created_by: string }>(
    `SELECT reviewed_at, reviewed_by, created_by FROM claim_instances WHERE id = $1`,
    [id]
  );
  return row!;
}

async function notes(nodeId: string) {
  return rawQuery<{ body: string; sender_ref: string | null; paid: boolean }>(
    `SELECT body, sender_ref, paid FROM node_messages WHERE node_id = $1 AND trigger = $2 ORDER BY created_at`,
    [nodeId, INSTANCE_RECORDED_TRIGGER]
  );
}

describe("an instance ingestion records", () => {
  it("on a node not yet assessed: unreviewed, not marked, no note; the first pass reviews it", async () => {
    const claim = await seedClaim("a fresh claim a report states");
    const { instanceId } = await ingestInto(claim);

    expect(await review(instanceId)).toMatchObject({ reviewed_at: null, created_by: "extractor" });
    const [listed] = await listOrderedClaimInstances(claim);
    expect(listed).toMatchObject({ id: instanceId, reviewed: false, marked_unreviewed: false });
    expect(await notes(claim)).toHaveLength(0);

    // The node's first pass, begun after the ingestion, reviews it as it ends.
    const [{ now }] = (await rawQuery<{ now: Date }>(`SELECT clock_timestamp() AS now`)) as [{ now: Date }];
    expect(await reviewBeforeFirstAssessment(claim, now)).toBe(1);
    expect(await review(instanceId)).toMatchObject({ reviewed_by: "claim_steward" });
  });

  it("on an assessed node: marked on the page, and its Steward is sent a note named for the job", async () => {
    const claim = await seedClaim("an assessed claim a report states");
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, 'supported', 0.7, 'assessed')`,
      [claim]
    );
    const { jobId, instanceId } = await ingestInto(claim);

    expect(await review(instanceId)).toMatchObject({ reviewed_at: null, created_by: "extractor" });
    const [listed] = await listOrderedClaimInstances(claim);
    expect(listed).toMatchObject({ id: instanceId, reviewed: false, marked_unreviewed: true });

    const inbox = await notes(claim);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ sender_ref: `job:${jobId}`, paid: false });
    expect(inbox[0]!.body).toMatch(/ingestion of a submitted source recorded where a source states this node/);
    expect(inbox[0]!.body).toContain(instanceId);
    expect(inbox[0]!.body).toContain("The report states the claim.");
  });
});
