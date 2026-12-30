/**
 * Scoped ingest over real SQL (services/ingest-focus-service.ts): a plan's
 * ingest of one URL for a focus is its own ledger group with the focus on
 * record, beside the whole-document group; the extraction record decides
 * what an ingest would only repeat; the extraction worker hands the focus
 * to the extractor, records what it read the document for, closes the
 * scoped group, and adds no second instance for a claim the source already
 * carries. The extractor and matcher are faked; everything else is real.
 */
import { setLookoutBudget } from "../../src/services/lookout-budget-service.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

const fake = vi.hoisted(() => ({
  extractInputs: [] as Array<Record<string, unknown>>,
  claims: [] as Array<Record<string, unknown>>,
  matchTo: null as string | null,
  pages: {} as Record<string, string>,
  fetched: [] as string[],
}));

vi.mock("../../src/llm/agents/extractor.js", () => ({
  extractClaims: vi.fn(async (input: Record<string, unknown>) => {
    fake.extractInputs.push(input);
    return fake.claims;
  }),
}));
vi.mock("../../src/llm/agents/matcher.js", () => ({
  matchClaim: vi.fn(async () =>
    fake.matchTo
      ? { outcome: "match", is_match: true, matched_claim_id: fake.matchTo, instance_stance: "affirms" }
      : { outcome: "new", is_match: false, matched_claim_id: null, new_canonical_form: null, instance_stance: "affirms" }
  ),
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
    fake.fetched.push(url);
    const page = fake.pages[url];
    if (page === undefined) throw new Error(`no page at ${url} in this test`);
    return page;
  },
}));

import { fundGrantSelfActions } from "../../src/services/allocation-service.js";
import { cancelActionGroup, materializePlanItems } from "../../src/services/action-service.js";
import {
  ingestCoverage,
  ingestGroup,
  recordExtraction,
  sourceExtractions,
} from "../../src/services/ingest-focus-service.js";
import { flagIngest } from "../../src/services/lookout-service.js";
import { handleUrlExtraction } from "../../src/workers/url-extraction.js";
import { createJob } from "../../src/services/job-service.js";
import { getSourceDocument } from "../../src/services/source-segment-service.js";

const FOCUS = "the author's claims about grid reliability";

async function seedSource(url: string, content: string | null = null): Promise<string> {
  const [s] = await rawQuery<{ id: string }>(
    `INSERT INTO sources (url, title, raw_content) VALUES ($1, 'An essay', $2) RETURNING id`,
    [url, content]
  );
  return s!.id;
}

async function seedLookout(grantId: string): Promise<string> {
  const [l] = await rawQuery<{ id: string }>(
    `INSERT INTO lookouts (grant_id, title, brief) VALUES ($1, 'Watch', $2) RETURNING id`,
    [grantId, "Watch the essays and ingest what bears on the mandate."]
  );
  return l!.id;
}

beforeEach(() => {
  fake.extractInputs = [];
  fake.claims = [];
  fake.matchTo = null;
  fake.pages = {};
  fake.fetched = [];
});

/** An arXiv id no other test uses, so each test's abs address is its own. */
function arxivId(): string {
  const n = Math.floor(Math.random() * 90_000) + 10_000;
  return `2${String(Math.floor(Math.random() * 900) + 100)}.${n}`;
}

describe("plan materialization", () => {
  it("opens one group per focus beside the whole-document group, with the focus on record", async () => {
    const funder = await seedUser("scoped");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const url = `https://example.org/${randomUUID()}`;
    const items = [
      { action: "ingest", url, rationale: "whole" },
      { action: "ingest", url, rationale: "scoped", focus: FOCUS },
      { action: "ingest", url, rationale: "same focus, spaced", focus: `  ${FOCUS.replace(/ /g, "  ")} ` },
    ];
    await rawQuery(`UPDATE grants SET plan = $2::jsonb WHERE id = $1`, [grantId, JSON.stringify({ items })]);
    const out = await materializePlanItems(grantId);
    const groups = out.map((o) => o.ledger.exclusion_group);
    expect(groups[0]).toBe(`ingest:${url}`);
    expect(groups[1]).toBe(ingestGroup(url, FOCUS));
    expect(groups[2]).toBe(groups[1]);
    const rows = await rawQuery<{ exclusion_group: string; label: string }>(
      `SELECT exclusion_group, label FROM actions WHERE target_ref = $1 ORDER BY exclusion_group`,
      [url]
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.exclusion_group === groups[1])!.label).toContain(`focus: ${FOCUS}`);
    const [focus] = await rawQuery<{ focus: string }>(
      `SELECT focus FROM ingest_focuses WHERE exclusion_group = $1`,
      [groups[1]]
    );
    expect(focus!.focus).toBe(FOCUS);
  });
});

describe("what an ingest would only repeat", () => {
  it("covers by a whole reading, by the same focus, or (with no records) by the old rule", async () => {
    const fresh = `https://example.org/${randomUUID()}`;
    expect(await ingestCoverage(fresh, null)).toEqual({ covered: false });

    // Legacy: a source extracted before records existed is covered whole and scoped.
    const legacyUrl = `https://example.org/${randomUUID()}`;
    const legacy = await seedSource(legacyUrl);
    const claim = await seedClaim("legacy claim");
    await rawQuery(
      `INSERT INTO claim_instances (claim_id, source_id, verbatim_text) VALUES ($1, $2, 'x')`,
      [claim, legacy]
    );
    expect(await ingestCoverage(legacyUrl, null)).toMatchObject({ covered: true, by: "legacy" });
    expect(await ingestCoverage(legacyUrl, FOCUS)).toMatchObject({ covered: true, by: "legacy" });

    // A source row nothing was ever extracted from (a cited URL) can be read for a focus.
    const citedUrl = `https://example.org/${randomUUID()}`;
    await seedSource(citedUrl);
    expect(await ingestCoverage(citedUrl, FOCUS)).toEqual({ covered: false });

    // Read for a focus: the same focus is covered; another focus, or whole, is not.
    const scopedUrl = `https://example.org/${randomUUID()}`;
    const scoped = await seedSource(scopedUrl);
    await recordExtraction({ sourceId: scoped, focus: FOCUS, claimsExtracted: 2, claimsCreated: 2, claimsMatched: 0 });
    expect(await ingestCoverage(scopedUrl, ` ${FOCUS} `)).toMatchObject({ covered: true, by: "same_focus" });
    expect(await ingestCoverage(scopedUrl, "claims about housing")).toEqual({ covered: false, sourceId: scoped });
    expect(await ingestCoverage(scopedUrl, null)).toEqual({ covered: false, sourceId: scoped });

    // Read whole: everything is covered.
    await recordExtraction({ sourceId: scoped, focus: null, claimsExtracted: 5, claimsCreated: 3, claimsMatched: 2 });
    expect(await ingestCoverage(scopedUrl, "claims about housing")).toMatchObject({ covered: true, by: "whole" });
  });

  it("at an arXiv abs address, covers only by a reading of the paper's full text (#1394)", async () => {
    const id = arxivId();
    const abs = `https://arxiv.org/abs/${id}`;
    const source = await seedSource(abs, "<html>the abstract page</html>");
    // Read before readings recorded where their text came from: the abstract page.
    expect(await ingestCoverage(abs, null)).toEqual({ covered: false, sourceId: source });
    await recordExtraction({ sourceId: source, focus: null, claimsExtracted: 2, claimsCreated: 2, claimsMatched: 0 });
    expect(await ingestCoverage(abs, null)).toEqual({ covered: false, sourceId: source });
    // Fetched from the abs address itself: still the abstract page.
    await recordExtraction({ sourceId: source, focus: null, claimsExtracted: 2, claimsCreated: 0, claimsMatched: 2, fetchedFrom: abs });
    expect(await ingestCoverage(abs, null)).toEqual({ covered: false, sourceId: source });
    await recordExtraction({
      sourceId: source, focus: null, claimsExtracted: 9, claimsCreated: 7, claimsMatched: 2,
      fetchedFrom: `https://arxiv.org/pdf/${id}`,
    });
    expect(await ingestCoverage(abs, null)).toMatchObject({ covered: true, by: "whole" });
  });

  it("at an arXiv DOI address, covers as at the abs address", async () => {
    const id = arxivId();
    const doi = `https://doi.org/10.48550/arXiv.${id}`;
    const source = await seedSource(doi, "<html>the abstract page</html>");
    await recordExtraction({ sourceId: source, focus: null, claimsExtracted: 2, claimsCreated: 2, claimsMatched: 0 });
    expect(await ingestCoverage(doi, null)).toEqual({ covered: false, sourceId: source });
    // Read whole as the source at the paper's pdf address.
    const pdf = await seedSource(`https://arxiv.org/pdf/${id}`, "The paper.");
    await recordExtraction({ sourceId: pdf, focus: null, claimsExtracted: 9, claimsCreated: 7, claimsMatched: 2 });
    expect(await ingestCoverage(doi, null)).toMatchObject({ covered: true, by: "whole" });
  });

  it("flagIngest reads again a source whose done ingest did not cover it, once", async () => {
    const funder = await seedUser("reread-flag");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const lookoutId = await seedLookout(grantId);
    const id = arxivId();
    const abs = `https://arxiv.org/abs/${id}`;
    const source = await seedSource(abs, "<html>the abstract page</html>");
    await recordExtraction({ sourceId: source, focus: null, claimsExtracted: 2, claimsCreated: 2, claimsMatched: 0 });
    const [row] = await rawQuery<{ id: string }>(
      `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
       VALUES ('ingest', $1, 'standard', $2, 'Ingest', 1000, 'done') RETURNING id`,
      [ingestGroup(abs, null), abs]
    );
    const raise = () =>
      flagIngest({ lookoutId, grantId, url: abs, rationale: "the paper, not its abstract", budgetMicroUsd: 500_000 });

    expect(await raise()).toMatchObject({ ok: true, duplicate: false, action_id: row!.id });
    const [a] = await rawQuery<{ status: string }>(`SELECT status FROM actions WHERE id = $1`, [row!.id]);
    expect(a!.status).not.toBe("done");

    // Read in full: the next ask is refused as covered.
    await rawQuery(`UPDATE actions SET status = 'done' WHERE id = $1`, [row!.id]);
    await recordExtraction({
      sourceId: source, focus: null, claimsExtracted: 9, claimsCreated: 7, claimsMatched: 2,
      fetchedFrom: `https://arxiv.org/pdf/${id}`,
    });
    expect(await raise()).toMatchObject({ ok: false, code: "ALREADY_IN_GRAPH" });
  });

  it("a cancelled ingest, or a done one of an address the graph holds no source at, stays closed", async () => {
    const funder = await seedUser("reread-closed");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const lookoutId = await seedLookout(grantId);
    const url = `https://example.org/${randomUUID()}`;
    await rawQuery(
      `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
       VALUES ('ingest', $1, 'standard', $2, 'Ingest', 1000, 'done')`,
      [ingestGroup(url, null), url]
    );
    const raise = (u: string) =>
      flagIngest({ lookoutId, grantId, url: u, rationale: "bears on the mandate", budgetMicroUsd: 500_000 });
    expect(await raise(url)).toMatchObject({ ok: false, code: "LEDGER" });

    const held = `https://example.org/${randomUUID()}`;
    const source = await seedSource(held);
    await recordExtraction({
      sourceId: source, focus: null, claimsExtracted: 1, claimsCreated: 0, claimsMatched: 0,
      documentProblem: { kind: "unreadable", note: "a paywall" },
    });
    await rawQuery(
      `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
       VALUES ('ingest', $1, 'standard', $2, 'Ingest', 1000, 'cancelled')`,
      [ingestGroup(held, null), held]
    );
    expect(await raise(held)).toMatchObject({ ok: false, code: "LEDGER" });
  });

  it("flagIngest raises a scoped ingest on the ledger, refuses it twice, and still allows the whole document", async () => {
    const funder = await seedUser("scoped-flag");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const lookoutId = await seedLookout(grantId);
    const url = `https://example.org/${randomUUID()}`;
    // Paid from the budget in the lookout's charge, as a feed's auto_ingest pays (payFromBudget).
    const set = await setLookoutBudget({ lookoutId, totalMicroUsd: 1_000_000, reason: "For ingests." });
    expect(set.ok).toBe(true);
    const raise = (focus?: string) =>
      flagIngest({ lookoutId, grantId, url, rationale: "bears on the mandate", focus, budgetMicroUsd: 500_000, payFromBudget: true });

    const first = await raise(FOCUS);
    expect(first).toMatchObject({ ok: true, duplicate: false });
    const again = await raise(FOCUS);
    expect(again).toMatchObject({ ok: true, duplicate: true });
    const whole = await raise();
    expect(whole).toMatchObject({ ok: true, duplicate: false });

    // One ledger row per focus, the focus on record, each paid from the
    // lookout's budget, the mandate's money (#695); nothing on the plan.
    const rows = await rawQuery<{ group: string; focus: string | null; budget: string }>(
      `SELECT a.exclusion_group AS group, f.focus, al.amount_micro_usd AS budget
         FROM actions a
         JOIN action_allocations al ON al.exclusion_group = a.exclusion_group AND al.grant_id = $2 AND al.released_at IS NULL
         LEFT JOIN ingest_focuses f ON f.exclusion_group = a.exclusion_group
        WHERE a.kind = 'ingest' AND a.target_ref = $1
        ORDER BY a.created_at ASC, a.id ASC`,
      [url, grantId]
    );
    expect(rows).toEqual([
      { group: ingestGroup(url, FOCUS), focus: FOCUS, budget: "500000" },
      { group: ingestGroup(url, null), focus: null, budget: "500000" },
    ]);
    const [g] = await rawQuery<{ plan: { items?: unknown[] } | null }>(`SELECT plan FROM grants WHERE id = $1`, [grantId]);
    expect(g!.plan?.items ?? []).toEqual([]);
  });
});

describe("plan items that read again", () => {
  it("an item met for the first time reopens a done ingest that did not cover the document; it asks once", async () => {
    const funder = await seedUser("reread-plan");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const id = arxivId();
    const abs = `https://arxiv.org/abs/${id}`;
    const source = await seedSource(abs, "<html>the abstract page</html>");
    await recordExtraction({ sourceId: source, focus: null, claimsExtracted: 2, claimsCreated: 2, claimsMatched: 0 });
    const [row] = await rawQuery<{ id: string }>(
      `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
       VALUES ('ingest', $1, 'standard', $2, 'Ingest', 1000, 'done') RETURNING id`,
      [ingestGroup(abs, null), abs]
    );
    await rawQuery(`UPDATE grants SET plan = $2::jsonb WHERE id = $1`, [
      grantId,
      JSON.stringify({ items: [{ action: "ingest", url: abs, rationale: "the paper" }] }),
    ]);
    const [first] = await materializePlanItems(grantId);
    expect(first!.ledger).toMatchObject({ status: "open", action_id: row!.id });

    // It ran and still did not cover the document: the item reads done and
    // does not reopen the row again.
    await rawQuery(`UPDATE actions SET status = 'done' WHERE id = $1`, [row!.id]);
    const [second] = await materializePlanItems(grantId);
    expect(second!.ledger).toMatchObject({ status: "done", action_id: row!.id });
    const [third] = await materializePlanItems(grantId);
    expect(third!.ledger).toMatchObject({ status: "done" });
  });

  it("a new item for a cancelled ingest runs it again, once, and says why the last attempt failed (#1817)", async () => {
    const funder = await seedUser("replan");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const url = `https://example.org/${randomUUID()}`;
    const item = (rationale: string) => ({ action: "ingest", url, focus: FOCUS, rationale });
    const addItem = (i: unknown) =>
      rawQuery(
        `UPDATE grants SET plan = jsonb_build_object('items', COALESCE(plan->'items', '[]'::jsonb) || $2::jsonb) WHERE id = $1`,
        [grantId, JSON.stringify([i])]
      );
    await addItem(item("the essay"));
    const [first] = await materializePlanItems(grantId);
    const group = first!.ledger.exclusion_group!;
    const reason = "the site did not serve it (HTTP 503)";
    await cancelActionGroup(group, reason);

    // The item that asked keeps the row's standing: it does not retry itself.
    const [failed] = await materializePlanItems(grantId);
    expect(failed!.ledger).toMatchObject({ status: "cancelled", action_id: first!.ledger.action_id, reason });

    // The failed attempt left the source's row and part of its claims, with
    // no reading on record.
    await seedSource(url, "the text");
    await addItem(item("the site is back"));
    const again = await materializePlanItems(grantId);
    expect(again[1]!.ledger).toMatchObject({ status: "open", action_id: first!.ledger.action_id });
    expect(again[1]!.ledger.reason).toContain(reason);
    // The mandate pays for it as for any ingest its plan opens.
    await fundGrantSelfActions();
    const [held] = await rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM action_allocations
        WHERE exclusion_group = $1 AND grant_id = $2 AND released_at IS NULL AND amount_micro_usd > spent_micro_usd`,
      [group, grantId]
    );
    expect(held!.n).toBe(1);

    // It failed again: the second item has had its try too.
    await cancelActionGroup(group, "it is still down");
    for (let look = 0; look < 2; look++) {
      const out = await materializePlanItems(grantId);
      expect(out[1]!.ledger).toMatchObject({ status: "cancelled", reason: "it is still down" });
    }
  });

  it("an item for a document read in full reads done", async () => {
    const funder = await seedUser("covered-plan");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const url = `https://example.org/${randomUUID()}`;
    const source = await seedSource(url, "the text");
    await recordExtraction({ sourceId: source, focus: null, claimsExtracted: 2, claimsCreated: 2, claimsMatched: 0 });
    await rawQuery(
      `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
       VALUES ('ingest', $1, 'standard', $2, 'Ingest', 1000, 'done')`,
      [ingestGroup(url, null), url]
    );
    await rawQuery(`UPDATE grants SET plan = $2::jsonb WHERE id = $1`, [
      grantId,
      JSON.stringify({ items: [{ action: "ingest", url, rationale: "the essay" }] }),
    ]);
    const [out] = await materializePlanItems(grantId);
    expect(out!.ledger).toMatchObject({ status: "done" });
  });
});

describe("the extraction worker", () => {
  it("at an arXiv abs address that holds the abstract page, reads the paper as the source at its pdf address (#1394)", async () => {
    const funder = await seedUser("abs-reread");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const id = arxivId();
    const abs = `https://arxiv.org/abs/${id}`;
    const pdf = `https://arxiv.org/pdf/${id}`;
    const sourceId = await seedSource(abs, "<html>the abstract page</html>");
    await recordExtraction({ sourceId, focus: null, claimsExtracted: 1, claimsCreated: 1, claimsMatched: 0 });
    fake.pages[pdf] = "The paper, whole.";
    const job = await createJob("url_extraction", { sourceId, url: abs });
    await rawQuery(`INSERT INTO grant_sources (grant_id, source_id, url, job_id) VALUES ($1, $2, $3, $4)`, [
      grantId, sourceId, abs, job.id,
    ]);
    await handleUrlExtraction({ sourceId, jobId: job.id, url: abs });

    expect(fake.fetched).toEqual([pdf]);
    expect(fake.extractInputs[0]).toMatchObject({ content: "The paper, whole." });
    // The abstract page stays the abs source's text; the paper is a source of its own.
    const [a] = await rawQuery<{ raw_content: string }>(`SELECT raw_content FROM sources WHERE id = $1`, [sourceId]);
    expect(a!.raw_content).toBe("<html>the abstract page</html>");
    const [p] = await rawQuery<{ id: string; raw_content: string }>(`SELECT id, raw_content FROM sources WHERE url = $1`, [pdf]);
    expect(p!.raw_content).toBe("The paper, whole.");
    const [e] = await rawQuery<{ fetched_from: string | null }>(
      `SELECT fetched_from FROM source_extractions WHERE source_id = $1`,
      [p!.id]
    );
    expect(e!.fetched_from).toBe(pdf);
    // The mandate's pipeline names the source that was read.
    const [gs] = await rawQuery<{ source_id: string }>(`SELECT source_id FROM grant_sources WHERE job_id = $1`, [job.id]);
    expect(gs!.source_id).toBe(p!.id);
    expect(await ingestCoverage(abs, null)).toMatchObject({ covered: true, by: "whole" });

    // Read again: the abs source still holds only the abstract page, and the
    // paper's source already holds the paper, which is read as stored.
    fake.fetched = [];
    fake.extractInputs = [];
    const again = await createJob("url_extraction", { sourceId, url: abs });
    await handleUrlExtraction({ sourceId, jobId: again.id, url: abs });
    expect(fake.extractInputs[0]).toMatchObject({ content: "The paper, whole." });
  });

  it("at an arXiv DOI address, reads the paper, not the abstract page it resolves to", async () => {
    const id = arxivId();
    const doi = `https://dx.doi.org/10.48550/ARXIV.${id}`;
    const sourceId = await seedSource(doi);
    fake.pages[`https://arxiv.org/pdf/${id}`] = "The paper.";
    const job = await createJob("url_extraction", { sourceId, url: doi });
    await handleUrlExtraction({ sourceId, jobId: job.id, url: doi });
    expect(fake.fetched).toEqual([`https://arxiv.org/pdf/${id}`]);
    expect(fake.extractInputs[0]).toMatchObject({ content: "The paper." });
    expect(await ingestCoverage(doi, null)).toMatchObject({ covered: true, by: "whole" });
  });

  it("at an arXiv abs address with no text yet, stores the paper there and records where from", async () => {
    const id = arxivId();
    const abs = `https://arxiv.org/abs/${id}`;
    const sourceId = await seedSource(abs);
    fake.pages[`https://arxiv.org/pdf/${id}`] = "The paper.";
    const job = await createJob("url_extraction", { sourceId, url: abs });
    await handleUrlExtraction({ sourceId, jobId: job.id, url: abs });
    const [e] = await rawQuery<{ fetched_from: string | null }>(
      `SELECT fetched_from FROM source_extractions WHERE source_id = $1`,
      [sourceId]
    );
    expect(e!.fetched_from).toBe(`https://arxiv.org/pdf/${id}`);

    // A later reading reads the stored paper without fetching it again.
    fake.fetched = [];
    const again = await createJob("url_extraction", { sourceId, url: abs });
    await handleUrlExtraction({ sourceId, jobId: again.id, url: abs });
    expect(fake.fetched).toEqual([]);
    expect(await ingestCoverage(abs, null)).toMatchObject({ covered: true, by: "whole" });
  });

  it("elsewhere reads the text it stored, and records no address", async () => {
    const url = `https://example.org/${randomUUID()}`;
    const sourceId = await seedSource(url, "<p>An essay.</p>");
    const job = await createJob("url_extraction", { sourceId, url });
    await handleUrlExtraction({ sourceId, jobId: job.id, url });
    expect(fake.fetched).toEqual([]);
    const [e] = await rawQuery<{ fetched_from: string | null }>(
      `SELECT fetched_from FROM source_extractions WHERE source_id = $1`,
      [sourceId]
    );
    expect(e!.fetched_from).toBeNull();
  });

  it("reads for the focus, records it, closes the scoped group, and adds no second instance", async () => {
    const funder = await seedUser("scoped-extract");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50_000_000 });
    const url = `https://example.org/${randomUUID()}`;
    const sourceId = await seedSource(url, "<p>An essay about the grid, and about other things.</p>");
    const existing = await seedClaim("already linked from this source");
    await rawQuery(
      `INSERT INTO claim_instances (claim_id, source_id, verbatim_text) VALUES ($1, $2, 'earlier reading')`,
      [existing, sourceId]
    );
    const group = ingestGroup(url, FOCUS);
    const [action] = await rawQuery<{ id: string }>(
      `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, status)
       VALUES ('ingest', $1, 'standard', $2, 'Ingest', 1000, 'running') RETURNING id`,
      [group, url]
    );
    const job = await createJob("url_extraction", { sourceId, url });

    fake.matchTo = existing;
    fake.claims = [
      {
        verbatim_text: "the grid", context: null, proposed_canonical_form: "The grid is fragile.",
        claim_type: "empirical_verifiable", confidence: 0.9, importance: 0.5, contestation: 0.5,
        source_location: null, domains: [],
      },
    ];
    await handleUrlExtraction({ sourceId, jobId: job.id, url, focus: FOCUS, ingestGroup: group, grantId });

    expect(fake.extractInputs[0]).toMatchObject({ focus: FOCUS });
    const instances = await rawQuery<{ id: string }>(
      `SELECT id FROM claim_instances WHERE claim_id = $1 AND source_id = $2`,
      [existing, sourceId]
    );
    expect(instances).toHaveLength(1);
    const records = await sourceExtractions(sourceId);
    expect(records).toEqual([
      expect.objectContaining({ focus: FOCUS, grant_id: grantId, claims_extracted: 1, claims_matched: 1, claims_created: 0 }),
    ]);
    const [a] = await rawQuery<{ status: string }>(`SELECT status FROM actions WHERE id = $1`, [action!.id]);
    expect(a!.status).not.toBe("running");
    const [j] = await rawQuery<{ result: Record<string, unknown> }>(`SELECT result FROM jobs WHERE id = $1`, [job.id]);
    expect(j!.result).toMatchObject({ instances_already_recorded: 1, focus: FOCUS });

    // The source page's document view carries the record.
    const doc = await getSourceDocument(sourceId);
    expect(doc!.extractions).toHaveLength(1);
  });
});
