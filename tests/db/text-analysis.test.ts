/**
 * Background text analyses (MCP extract_claims / assess_text), against real
 * Postgres: the job comes back before the work runs, progress is readable
 * while it runs, the result is the asking account's alone, a failure is
 * recorded, an analysis whose process died reads as failed, and a finished
 * one is deleted a day later, since its result quotes the reader's text.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import {
  expireTextAnalyses,
  getTextAnalysis,
  settleTextAnalyses,
  startTextAnalysis,
} from "../../src/services/text-analysis-service.js";
import { seedUser } from "./helpers.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { open, promise };
}

describe("text analyses", () => {
  it("returns before the work runs, shows progress, then the result", async () => {
    const userId = await seedUser("analysis-basic");
    const owner = { userId, apiKeyId: null };
    const first = gate();
    const second = gate();
    const job = await startTextAnalysis("assess_text", { max_claims: 2 }, owner, async (progress) => {
      await first.promise;
      await progress({ claims_extracted: 2, judgments: [{ verdict: "supported" }] });
      await second.promise;
      return { claims_extracted: 2, judgments: [{ verdict: "supported" }, { verdict: "unknown" }] };
    });

    expect((await getTextAnalysis(job.id, owner))).toMatchObject({
      status: "processing",
      result: null,
    });

    first.open();
    // Wait for the progress write rather than a fixed delay: on a busy runner
    // it can take longer than any delay chosen here, and a failure before
    // second.open() leaves the analysis pending, so every later test's
    // settleTextAnalyses() waits on it until it times out.
    await expect
      .poll(async () => (await getTextAnalysis(job.id, owner))?.result, { timeout: 5000 })
      .not.toBeNull();
    expect(await getTextAnalysis(job.id, owner)).toMatchObject({
      status: "processing",
      result: { claims_extracted: 2, judgments: [{ verdict: "supported" }] },
    });

    second.open();
    await settleTextAnalyses();
    const done = await getTextAnalysis(job.id, owner);
    expect(done).toMatchObject({ status: "complete", error: null });
    expect((done!.result as { judgments: unknown[] }).judgments).toHaveLength(2);
    expect(done!.completed_at).not.toBeNull();
    // The text is never stored, only the parameters.
    const [row] = await rawQuery<{ input: unknown }>(`SELECT input FROM jobs WHERE id = $1`, [job.id]);
    expect(row!.input).toEqual({ max_claims: 2 });
  });

  it("is readable by the account that asked and no one else", async () => {
    const userId = await seedUser("analysis-owner");
    const other = await seedUser("analysis-other");
    const job = await startTextAnalysis("extract_claims", {}, { userId, apiKeyId: null }, async () => ({
      claims: [],
    }));
    await settleTextAnalyses();
    expect(await getTextAnalysis(job.id, { userId, apiKeyId: null })).not.toBeNull();
    expect(await getTextAnalysis(job.id, { userId: other, apiKeyId: null })).toBeNull();
    expect(await getTextAnalysis(job.id, { userId: null, apiKeyId: null })).toBeNull();
  });

  it("records why an analysis failed", async () => {
    const userId = await seedUser("analysis-fail");
    const owner = { userId, apiKeyId: null };
    const job = await startTextAnalysis("extract_claims", {}, owner, async () => {
      throw new Error("the extractor timed out");
    });
    await settleTextAnalyses();
    expect(await getTextAnalysis(job.id, owner)).toMatchObject({
      status: "failed",
      error: "the extractor timed out",
    });
  });

  it("records a deployment fault by its class, not the provider's words (#967)", async () => {
    const userId = await seedUser("analysis-fault");
    const owner = { userId, apiKeyId: null };
    const job = await startTextAnalysis("extract_claims", {}, owner, async () => {
      throw Object.assign(
        new Error("402 This request's maximum cost exceeds your available credits. Add credits, or lower max_tokens or prompt size."),
        { status: 402 }
      );
    });
    await settleTextAnalyses();
    const view = await getTextAnalysis(job.id, owner);
    expect(view).toMatchObject({ status: "failed" });
    // To a caller, "your available credits" reads as their own balance.
    expect(view!.error).toContain("a deployment fault");
    expect(view!.error).toContain("It is not your balance or your request");
    expect(view!.error).not.toMatch(/402|max_tokens|Add credits/);
  });

  it("reads an analysis whose process died as failed", async () => {
    const userId = await seedUser("analysis-lost");
    const owner = { userId, apiKeyId: null };
    const job = await startTextAnalysis("extract_claims", {}, owner, async () => ({ claims: [] }));
    await settleTextAnalyses();
    // An analysis that stopped beating while still processing.
    await rawQuery(
      `UPDATE jobs SET status = 'processing', completed_at = NULL,
              result = jsonb_build_object('heartbeat_at', to_jsonb(now() - interval '10 minutes'))
        WHERE id = $1`,
      [job.id]
    );
    expect(await getTextAnalysis(job.id, owner)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/interrupted/),
    });
  });

  it("deletes a finished analysis a day after it finished, and leaves the rest", async () => {
    const userId = await seedUser("analysis-expiry");
    const owner = { userId, apiKeyId: null };
    const old = await startTextAnalysis("extract_claims", {}, owner, async () => ({ claims: [] }));
    const fresh = await startTextAnalysis("extract_claims", {}, owner, async () => ({ claims: [] }));
    await settleTextAnalyses();
    await rawQuery(`UPDATE jobs SET completed_at = now() - interval '25 hours' WHERE id = $1`, [old.id]);
    const other = await rawQuery<{ id: string }>(
      `INSERT INTO jobs (type, status, input, completed_at) VALUES ('ingest', 'complete', '{}'::jsonb, now() - interval '400 days') RETURNING id`
    );

    expect(await expireTextAnalyses()).toBeGreaterThanOrEqual(1);
    expect(await getTextAnalysis(old.id, owner)).toBeNull();
    expect(await getTextAnalysis(fresh.id, owner)).toMatchObject({ status: "complete" });
    // Only text analyses expire; other jobs are not a reader's own text.
    expect(await rawQuery(`SELECT id FROM jobs WHERE id = $1`, [other[0]!.id])).toHaveLength(1);
  });
});
