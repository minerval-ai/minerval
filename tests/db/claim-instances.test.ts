/**
 * A claim is a canonical proposition with no home source, and its Steward
 * decides which instances it carries and in what order (migration 0067).
 *
 *  - get_claim returns the canonical record and an instance_count, never the
 *    instances and never a stance tally.
 *  - get_claim_instances pages the instances in reading order: the Steward's
 *    ranks, then the provenance story (origins first, by depth), then the
 *    date of the statement. Insertion order decides nothing.
 *  - detach_claim_instance removes an instance from every read that shows or
 *    weighs the claim's instances, keeps the row and its reading for the
 *    provenance record, and writes the reason to the audit trail;
 *    reattach_claim_instance restores it.
 *  - set_instance_order ranks the listed ids 1..n and clears the rest.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";
import { executeGovernanceTool } from "../../src/llm/tools/governance-tools.js";
import { executeStewardTool } from "../../src/llm/tools/steward-tools.js";
import { executeInstanceTool } from "../../src/llm/tools/instance-tools.js";
import { runWithUsageContext } from "../../src/llm/usage-context.js";
import { getClaimInstances } from "../../src/services/claim-service.js";
import { getProvenanceStory } from "../../src/services/provenance-story-service.js";
import { getClaimSourceMap, recordInstanceReading } from "../../src/services/source-map-service.js";
import { countClaimInstances, listOrderedClaimInstances } from "../../src/services/claim-instance-service.js";
import { assembleEvidenceRecord } from "../../src/services/citation-service.js";

async function source(title: string, sourceType: string, publishedDate: string | null = null) {
  const url = `https://dbtest.example/${randomUUID()}`;
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO sources (url, title, source_type, published_date) VALUES ($1, $2, $3, $4) RETURNING id`,
    [url, title, sourceType, publishedDate]
  );
  return { id: row!.id, url };
}

async function instance(claimId: string, sourceId: string, sourceDate: string | null, stance = "affirms") {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance, source_date)
     VALUES ($1, $2, 'passage', $3, $4) RETURNING id`,
    [claimId, sourceId, stance, sourceDate]
  );
  return row!.id;
}

const gov = async (name: string, input: Record<string, unknown>) =>
  JSON.parse(await executeGovernanceTool(name, input));
const steward = async (name: string, input: Record<string, unknown>) =>
  JSON.parse(await executeStewardTool(name, input));
const ids = (page: { instances: Array<{ id: string }> }) => page.instances.map((i) => i.id);

describe("migration 0067: detach and rank columns on claim_instances", () => {
  it("adds nullable detached_at, detached_reason, detached_by and display_rank", async () => {
    const cols = await rawQuery<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'claim_instances'
          AND column_name IN ('detached_at', 'detached_reason', 'detached_by', 'display_rank')
        ORDER BY column_name`
    );
    expect(cols).toEqual([
      { column_name: "detached_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "detached_by", data_type: "text", is_nullable: "YES" },
      { column_name: "detached_reason", data_type: "text", is_nullable: "YES" },
      { column_name: "display_rank", data_type: "integer", is_nullable: "YES" },
    ]);
  });

  it("leaves a row written without them attached and unranked", async () => {
    const claim = await seedClaim("migration default");
    const s = await source("Plain", "unknown");
    const id = await instance(claim, s.id, null);
    const [row] = await rawQuery<{ detached_at: Date | null; display_rank: number | null }>(
      `SELECT detached_at, display_rank FROM claim_instances WHERE id = $1`,
      [id]
    );
    expect(row).toEqual({ detached_at: null, display_rank: null });
  });
});

describe("a claim's instances and the Steward's control of them", () => {
  let claim: string;
  let news1: string; // recorded first, dated 2020, untraced
  let origin: string; // a dataset: an origin by its kind, dated 2022
  let news2: string; // untraced, dated 2019
  let derived: string; // draws on the dataset, dated 2018
  let news1Url: string;

  beforeAll(async () => {
    claim = await seedClaim("instances");
    const sNews1 = await source("News one", "unknown");
    news1Url = sNews1.url;
    const sOrigin = await source("The dataset", "dataset");
    const sNews2 = await source("News two", "unknown", "2019-03");
    const sDerived = await source("Derived piece", "unknown");
    news1 = await instance(claim, sNews1.id, "2020");
    origin = await instance(claim, sOrigin.id, "2022");
    news2 = await instance(claim, sNews2.id, null, "denies"); // dated by its document
    derived = await instance(claim, sDerived.id, "2018");
    await rawQuery(
      `INSERT INTO claim_provenance_edges (from_instance_id, to_source_id, relation_type, fidelity, evidence, reasoning)
       VALUES ($1, $2, 'derives_from', 'faithful', 'passage', 'why')`,
      [derived, sOrigin.id]
    );
    await recordInstanceReading({
      claimId: claim,
      instanceId: news1,
      support: "supports",
      note: "read it",
      createdBy: "claim_steward",
    });
  });

  it("get_claim returns the canonical record with a count, and instances only on request", async () => {
    const out = await gov("get_claim", {
      claim_id: claim,
      include: ["arguments", "subclaims", "related", "findings"],
    });
    expect(out.claim.id).toBe(claim);
    expect(out.instance_count).toBe(4);
    expect(out).not.toHaveProperty("instances");
    expect(JSON.stringify(out)).not.toMatch(/affirm|denies|verbatim_text/);
    expect(out).toHaveProperty("subclaims");
    expect(out).toHaveProperty("arguments");
    expect(out).toHaveProperty("related");
    expect(out).toHaveProperty("findings");

    const withProvenance = await gov("get_claim", { claim_id: claim, include: ["provenance"] });
    expect(withProvenance.instances).toHaveLength(4);
  });

  it("get_claim_with_context is gone", async () => {
    expect(await executeGovernanceTool("get_claim_with_context", { claim_id: claim })).toMatch(
      /Unknown governance tool/
    );
  });

  it("orders by the story (origins first, then by depth) and then by date, never by insertion", async () => {
    const page = await gov("get_claim_instances", { claim_id: claim });
    expect(ids(page)).toEqual([origin, news2, news1, derived]);
    expect(page.total).toBe(4);
    expect(page.has_more).toBe(false);
    const first = page.instances[0];
    expect(first.story).toMatchObject({ standing: "origin", depth: 0 });
    const n1 = page.instances.find((i: { id: string }) => i.id === news1);
    expect(n1.reading).toMatchObject({ support: "supports", note: "read it" });
    const d = page.instances.find((i: { id: string }) => i.id === derived);
    expect(d.draws_on).toEqual([expect.objectContaining({ source_title: "The dataset", relation_type: "derives_from" })]);
    expect(d.story).toMatchObject({ standing: "derived", depth: 1 });
  });

  it("pages with limit and offset", async () => {
    const p1 = await gov("get_claim_instances", { claim_id: claim, limit: 2 });
    expect(ids(p1)).toEqual([origin, news2]);
    expect(p1).toMatchObject({ total: 4, limit: 2, offset: 0, has_more: true });
    const p2 = await gov("get_claim_instances", { claim_id: claim, limit: 2, offset: 2 });
    expect(ids(p2)).toEqual([news1, derived]);
    expect(p2.has_more).toBe(false);
    const p3 = await gov("get_claim_instances", { claim_id: claim, offset: 10 });
    expect(p3.instances).toEqual([]);
  });

  it("set_instance_order ranks the listed ids first and clears every other rank", async () => {
    let out = await steward("set_instance_order", { claim_id: claim, instance_ids: [derived, news1] });
    expect(out.success).toBe(true);
    expect(ids(await gov("get_claim_instances", { claim_id: claim }))).toEqual([derived, news1, origin, news2]);

    out = await steward("set_instance_order", { claim_id: claim, instance_ids: [news2], reasoning: "the denial first" });
    expect(out.success).toBe(true);
    const ranks = await rawQuery<{ id: string; display_rank: number | null }>(
      `SELECT id, display_rank FROM claim_instances WHERE claim_id = $1`,
      [claim]
    );
    expect(Object.fromEntries(ranks.map((r) => [r.id, r.display_rank]))).toEqual({
      [news2]: 1,
      [news1]: null,
      [origin]: null,
      [derived]: null,
    });
    expect(ids(await gov("get_claim_instances", { claim_id: claim }))).toEqual([news2, origin, news1, derived]);
    // The page and the public read follow the same order.
    expect((await getClaimInstances(claim)).map((i) => i.id)).toEqual([news2, origin, news1, derived]);
    const [audit] = await rawQuery<{ reasoning: string }>(
      `SELECT reasoning FROM audit_log WHERE claim_id = $1 AND action = 'set_instance_order'
        ORDER BY created_at DESC LIMIT 1`,
      [claim]
    );
    expect(audit!.reasoning).toMatch(/the denial first/);
  });

  it("set_instance_order refuses foreign and repeated ids, and an empty list clears the order", async () => {
    const other = await seedClaim("other");
    const s = await source("Elsewhere", "unknown");
    const foreign = await instance(other, s.id, null);
    expect((await steward("set_instance_order", { claim_id: claim, instance_ids: [foreign] })).message).toMatch(
      /Not recorded instances of claim/
    );
    expect((await steward("set_instance_order", { claim_id: claim, instance_ids: [news1, news1] })).message).toMatch(
      /appear once/
    );
    expect((await steward("set_instance_order", { claim_id: claim, instance_ids: [] })).success).toBe(true);
    expect(ids(await gov("get_claim_instances", { claim_id: claim }))).toEqual([origin, news2, news1, derived]);
  });

  it("detach needs a reason and an instance of this claim", async () => {
    expect((await steward("detach_claim_instance", { claim_id: claim, instance_id: news1, reason: " " })).success).toBe(false);
    const other = await seedClaim("other2");
    expect(
      (await steward("detach_claim_instance", { claim_id: other, instance_id: news1, reason: "x" })).message
    ).toMatch(/not a recorded instance/);
  });

  it("detaching removes the instance from counts, pages, the story and the map, and keeps the row", async () => {
    await steward("set_instance_order", { claim_id: claim, instance_ids: [news1] });
    const out = await steward("detach_claim_instance", {
      claim_id: claim,
      instance_id: news1,
      reason: "The piece reports the claim as others' view and takes no side.",
    });
    expect(out).toMatchObject({ success: true, already_detached: false, instance_count: 3 });

    expect((await gov("get_claim", { claim_id: claim })).instance_count).toBe(3);
    expect(await countClaimInstances(claim)).toBe(3);
    expect(ids(await gov("get_claim_instances", { claim_id: claim }))).toEqual([origin, news2, derived]);
    expect((await getClaimInstances(claim)).map((i) => i.id)).not.toContain(news1);
    const story = await getProvenanceStory(claim);
    expect(story.nodes.map((n) => n.source.title)).not.toContain("News one");
    const map = await getClaimSourceMap(claim);
    expect(map.readings[news1]).toBeUndefined();

    // Kept for the provenance record: the row, its reading, and the reason.
    const [row] = await rawQuery<{ detached_reason: string; detached_by: string; display_rank: number | null }>(
      `SELECT detached_reason, detached_by, display_rank FROM claim_instances WHERE id = $1`,
      [news1]
    );
    expect(row).toEqual({
      detached_reason: "The piece reports the claim as others' view and takes no side.",
      detached_by: "claim_steward",
      display_rank: null,
    });
    const readings = await rawQuery(`SELECT 1 FROM claim_instance_readings WHERE instance_id = $1`, [news1]);
    expect(readings).toHaveLength(1);
    const [audit] = await rawQuery<{ reasoning: string }>(
      `SELECT reasoning FROM audit_log WHERE claim_id = $1 AND action = 'detached_claim_instance'`,
      [claim]
    );
    expect(audit!.reasoning).toMatch(/takes no side/);

    // Listed last, with its reason, only when asked for.
    const all = await gov("get_claim_instances", { claim_id: claim, include_detached: true });
    expect(ids(all)).toEqual([origin, news2, derived, news1]);
    expect(all.instances[3].detached).toMatchObject({ by: "claim_steward" });
    expect(all.instances[3].story).toBeNull();
  });

  it("a detached instance cannot be ordered, read into the map, or recorded again", async () => {
    expect((await steward("set_instance_order", { claim_id: claim, instance_ids: [news1] })).message).toMatch(
      /Detached instances cannot be ordered/
    );
    await expect(
      recordInstanceReading({ claimId: claim, instanceId: news1, support: "supports", createdBy: "claim_steward" })
    ).rejects.toThrow(/detached/);
    const again = await steward("record_claim_instance", {
      claim_id: claim,
      url: news1Url,
      verbatim_text: "the passage",
      stance: "affirms",
    });
    expect(again).toMatchObject({ success: false, deduplicated: true, instance_id: news1 });
    expect(again.message).toMatch(/reattach_claim_instance/);
    expect(await countClaimInstances(claim)).toBe(3);
  });

  it("reattaching restores the instance at the default position", async () => {
    const out = await steward("reattach_claim_instance", {
      claim_id: claim,
      instance_id: news1,
      reason: "On a full reading the piece endorses the claim in its own voice.",
    });
    expect(out).toMatchObject({ success: true, was_detached: true, instance_count: 4 });
    expect(ids(await gov("get_claim_instances", { claim_id: claim }))).toEqual([origin, news2, news1, derived]);
    const [row] = await rawQuery<{ detached_at: Date | null; detached_reason: string | null }>(
      `SELECT detached_at, detached_reason FROM claim_instances WHERE id = $1`,
      [news1]
    );
    expect(row).toEqual({ detached_at: null, detached_reason: null });
    const audit = await rawQuery(
      `SELECT 1 FROM audit_log WHERE claim_id = $1 AND action = 'reattached_claim_instance'`,
      [claim]
    );
    expect(audit).toHaveLength(1);
    // Reattaching what is attached changes nothing.
    expect(
      await steward("reattach_claim_instance", { claim_id: claim, instance_id: news1, reason: "again" })
    ).toMatchObject({ success: true, was_detached: false });
  });
});

describe("record_claim_instance deduplicates per (claim, source, speaker) (#481)", () => {
  let claim: string;
  let paperUrl: string;
  const record = (speaker: string | undefined, verbatim: string) =>
    steward("record_claim_instance", {
      claim_id: claim,
      url: paperUrl,
      verbatim_text: verbatim,
      stance: "affirms",
      ...(speaker ? { speaker } : {}),
    });

  beforeAll(async () => {
    claim = await seedClaim("two voices in one paper");
    paperUrl = (await source("A jointly signed paper", "journal_article")).url;
  });

  it("holds two speakers' assertions from one source, and dedups each speaker", async () => {
    const gowers = await record("W. T. Gowers", "Section 5: I believe the claim holds.");
    const tsimerman = await record("Jacob Tsimerman", "Section 9: the claim holds.");
    expect(gowers).toMatchObject({ success: true });
    expect(gowers.deduplicated).toBeUndefined();
    expect(tsimerman).toMatchObject({ success: true });
    expect(tsimerman.deduplicated).toBeUndefined();
    expect(tsimerman.instance_id).not.toBe(gowers.instance_id);
    expect(tsimerman.source_id).toBe(gowers.source_id);

    // The same voice again, in any case, is the same instance.
    const again = await record("jacob tsimerman", "Section 9 on a re-read.");
    expect(again).toMatchObject({ deduplicated: true, instance_id: tsimerman.instance_id });
    expect(await countClaimInstances(claim)).toBe(2);
  });

  it("a call without a speaker deduplicates against the whole source", async () => {
    const out = await record(undefined, "Someone in the paper asserts it.");
    expect(out).toMatchObject({ success: true, deduplicated: true });
    expect(out.message).toMatch(/with speaker set/);
    expect(await countClaimInstances(claim)).toBe(2);
  });

  it("an unattributed instance blocks a named voice until it is attributed", async () => {
    const other = await seedClaim("unattributed first");
    const url = (await source("Another paper", "journal_article")).url;
    const first = await steward("record_claim_instance", {
      claim_id: other,
      url,
      verbatim_text: "Unattributed passage.",
      stance: "affirms",
    });
    const named = await steward("record_claim_instance", {
      claim_id: other,
      url,
      verbatim_text: "A named passage.",
      stance: "affirms",
      speaker: "A. Author",
    });
    expect(named).toMatchObject({ deduplicated: true, instance_id: first.instance_id });
    expect(named.message).toMatch(/names no speaker/);
    expect(await countClaimInstances(other)).toBe(1);
  });
});

describe("a mention: a source that refers to the claim without taking a side", () => {
  it("is recorded by the Steward, served with its stance, and counted apart from both camps", async () => {
    const claim = await seedClaim("a claim much cited in the debate");
    const study = await source("The study", "journal_article");
    const explainer = await source("An explainer on the debate", "news_article");
    await instance(claim, study.id, "2020", "affirms");

    const out = await steward("record_claim_instance", {
      claim_id: claim,
      url: explainer.url,
      verbatim_text: "The finding has been cited on both sides of the debate.",
      stance: "mentions",
    });
    expect(out).toMatchObject({ success: true });

    // The instance belongs to the claim: it counts as one of its instances.
    expect(await countClaimInstances(claim)).toBe(2);
    // Every read that serves the instances carries the stance, so a reader
    // can tell the mention from the voices.
    const page = await listOrderedClaimInstances(claim);
    expect(page.find((i) => i.id === out.instance_id)?.stance).toBe("mentions");
    const pub = await getClaimInstances(claim);
    expect(pub.find((i) => i.id === out.instance_id)?.stance).toBe("mentions");
    const gp = await gov("get_claim_instances", { claim_id: claim });
    expect(gp.instances.find((i: { id: string }) => i.id === out.instance_id)?.stance).toBe("mentions");

    // The citation record's tally: the mention is no vote.
    const record = await assembleEvidenceRecord(claim);
    expect(record!.disagreement).toMatchObject({
      affirming_instances: 1,
      denying_instances: 0,
      posing_instances: 0,
      mentioning_instances: 1,
    });
  });
});

describe("an instance is recorded on the claim a source states, whoever reads it (§II.7)", () => {
  const atRun = <T>(ctx: { claimId?: string; agent: string }, fn: () => Promise<T>) =>
    runWithUsageContext(ctx, fn);

  it("a Steward's run on node A records on claim B; correcting or detaching it stays B's Steward's", async () => {
    const a = await seedClaim("the node the run stewards");
    const b = await seedClaim("another claim a source states");
    const s = await source("A report that states B", "news_article");

    const recorded = await atRun({ claimId: a, agent: "steward" }, () =>
      steward("record_claim_instance", { claim_id: b, url: s.url, verbatim_text: "B holds.", stance: "affirms" })
    );
    expect(recorded).toMatchObject({ success: true });
    const [row] = await rawQuery<{ claim_id: string; created_by: string }>(
      `SELECT claim_id, created_by FROM claim_instances WHERE id = $1`,
      [recorded.instance_id]
    );
    expect(row).toEqual({ claim_id: b, created_by: "claim_steward" });
    expect(recorded.message).toMatch(/The claim's Steward owns the instance set and may correct or detach it/);

    // A's run may not curate B's instances.
    const update = await atRun({ claimId: a, agent: "steward" }, () =>
      steward("update_claim_instance", { claim_id: b, instance_id: recorded.instance_id, stance: "denies", reasoning: "x" })
    );
    expect(update).toMatchObject({ success: false });
    expect(update.message).toMatch(/Not written/);
    const detach = await atRun({ claimId: a, agent: "steward" }, () =>
      steward("detach_claim_instance", { claim_id: b, instance_id: recorded.instance_id, reason: "x" })
    );
    expect(detach).toMatchObject({ success: false });
    const order = await atRun({ claimId: a, agent: "steward" }, () =>
      steward("set_instance_order", { claim_id: b, instance_ids: [recorded.instance_id] })
    );
    expect(order).toMatchObject({ success: false });
    const [after] = await rawQuery<{ stance: string; detached_at: Date | null; display_rank: number | null }>(
      `SELECT stance, detached_at, display_rank FROM claim_instances WHERE id = $1`,
      [recorded.instance_id]
    );
    expect(after).toEqual({ stance: "affirms", detached_at: null, display_rank: null });

    // B's own Steward may.
    const own = await atRun({ claimId: b, agent: "steward" }, () =>
      steward("detach_claim_instance", { claim_id: b, instance_id: recorded.instance_id, reason: "states another proposition" })
    );
    expect(own).toMatchObject({ success: true });
  });

  it("any other agent records on any claim, as itself, and is told the Steward's tools for a detached one", async () => {
    const b = await seedClaim("a claim the Curator meets in a source");
    const s = await source("A paper the Curator read", "journal_article");
    const first = await atRun({ agent: "curator" }, () =>
      executeInstanceTool("record_claim_instance", { claim_id: b, url: s.url, verbatim_text: "B, as the paper puts it.", stance: "affirms" }, { role: "curator" })
    );
    const recorded = JSON.parse(first!);
    expect(recorded).toMatchObject({ success: true });
    const [row] = await rawQuery<{ created_by: string }>(`SELECT created_by FROM claim_instances WHERE id = $1`, [
      recorded.instance_id,
    ]);
    expect(row!.created_by).toBe("curator");

    await atRun({ claimId: b, agent: "steward" }, () =>
      steward("detach_claim_instance", { claim_id: b, instance_id: recorded.instance_id, reason: "misreads the paper" })
    );
    const again = JSON.parse(
      (await atRun({ agent: "audit" }, () =>
        executeInstanceTool("record_claim_instance", { claim_id: b, url: s.url, verbatim_text: "B again.", stance: "affirms" }, { role: "audit" })
      ))!
    );
    expect(again).toMatchObject({ success: false, deduplicated: true, instance_id: recorded.instance_id });
    expect(again.message).toMatch(/reattach_claim_instance/);
    expect(again.message).toMatch(/claim's\s+Steward's/);
  });
});
