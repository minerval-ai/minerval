/**
 * Common Notes (docs/common-notes.md) over real SQL, with Common Notes
 * faked: a lookout feed of kind common_notes records the posts it lists and
 * keeps their text as each item's body, skipping videos; a correspondent
 * whose outlet is Common Notes sees the passages the graph recorded in those
 * posts with the graph's judgment; a note is held only where the passage
 * is the post's own text; only the
 * mandate's manager's decision sends anything to Common Notes; a held note
 * the graph's judgment has moved under is stale; readers' votes land on the
 * posted note's row.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";

vi.hoisted(() => {
  process.env.COMMON_NOTES_PUBLIC_KEY = "test-public-key";
  process.env.COMMON_NOTES_NOTEWRITER_KEY = "cnw_test-notewriter-key";
});

const cn = vi.hoisted(() => ({
  posts: [] as Array<{ id: string; url: string; title: string; source: string; text: string }>,
  calls: [] as string[],
  added: [] as Array<{ reservation: string; note: unknown }>,
  reserveBusy: false,
  votes: [] as Array<{ note: string; helpful: number; somewhat_helpful: number; not_helpful: number }>,
}));

vi.mock("../../src/services/common-notes-client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/services/common-notes-client.js")>();
  return {
    ...real,
    commonNotesClient: () => ({
      me: async () => {
        cn.calls.push("me");
        return {
          notewriter: { id: "nw", name: "Minerval" },
          limits: { notes_per_day: 20, max_open: 2, lease_minutes: 120 },
          notes_left: 20,
          open: [],
          last_7_days: { done: 0, skipped: 0, failed: 0, expired: 0, notes: 0 },
        };
      },
      posts: async () => {
        cn.calls.push("posts");
        return {
          posts: cn.posts.map((p) => ({
            id: p.id, url: p.url, title: p.title, source: p.source, creator: "An Author",
            published_at: new Date().toISOString(), listed_at: new Date().toISOString(), others: 0, readers: 0,
          })),
          next: null,
        };
      },
      post: async (id: string) => {
        cn.calls.push(`post:${id}`);
        const p = cn.posts.find((x) => x.id === id);
        if (!p) throw new real.CommonNotesError(404, "P0002", "no such post");
        return { id: p.id, url: p.url, title: p.title, source: p.source, text: p.text };
      },
      reserve: async (postId: string) => {
        cn.calls.push(`reserve:${postId}`);
        if (cn.reserveBusy) return { kind: "busy", reservations: 9 };
        return { kind: "reserved", reservation: `r-${postId}`, deadline: new Date().toISOString(), post: {} };
      },
      addNote: async (reservation: string, note: unknown) => {
        cn.calls.push(`add:${reservation}`);
        cn.added.push({ reservation, note });
        return { kind: "posted", note: `note-${cn.added.length}-${randomUUID().slice(0, 6)}` };
      },
      finish: async (reservation: string) => {
        cn.calls.push(`finish:${reservation}`);
        return {};
      },
      fail: async (reservation: string) => {
        cn.calls.push(`fail:${reservation}`);
        return {};
      },
      notes: async () => ({ notes: cn.votes.map((v) => ({ ...v, created_at: "", post: "", url: "", passage: "", text: "" })), next: null }),
    }),
  };
});

import { rawQuery } from "../../src/db/client.js";
import { seedGrantWithJob, seedUser } from "./helpers.js";
import { addFeed, getFeed, pollFeed } from "../../src/services/feed-service.js";
import {
  decideCommonNote,
  getCommonNote,
  passagesOnPosts,
  proposeCommonNote,
  readCommonNotesVotes,
  staleness,
} from "../../src/services/common-notes-service.js";
import { createCorrespondent } from "../../src/services/correspondent-service.js";
import { executeGraphReadTool } from "../../src/llm/tools/graph-read-tools.js";
import { getOrCreateSource, pageHashOf } from "../../src/services/source-service.js";
import { getRecordedPage, resetRecordedPages } from "../../src/services/recorded-page-service.js";

const BODY =
  "The town council met on Tuesday. Coffee consumption causes stomach cancer in most adults, the speaker said. " +
  "Turnout was lower than last year.";
const PASSAGE = "Coffee consumption causes stomach cancer in most adults";

async function setUp() {
  const funder = await seedUser("cn");
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 10_000_000 });
  const [l] = await rawQuery<{ id: string }>(
    `INSERT INTO lookouts (grant_id, title, brief, heartbeat_hours, triggers)
     VALUES ($1, 'Common Notes watch', $2, 24, '["manual"]'::jsonb) RETURNING id`,
    [grantId, "Read what Common Notes lists and ingest it."]
  );
  const postId = randomUUID();
  const url = `https://writer-${postId.slice(0, 8)}.example/p/coffee`;
  cn.posts = [
    { id: postId, url, title: "Council notes", source: "substack", text: BODY },
    { id: randomUUID(), url: `https://youtube.example/${postId}`, title: "A video", source: "youtube", text: "transcript" },
  ];
  const added = await addFeed({ grantId, lookoutId: l!.id, url: "https://commonnotes.net", createdBy: "test" });
  if (!added.ok) throw new Error(JSON.stringify(added));
  return { funder, grantId, lookoutId: l!.id, feedId: added.feed_id, postId, url };
}

/** The ingest's part, done by hand: the post as a source, a passage on a claim, and an assessment. */
async function recordPassage(url: string, status: string, stance = "affirms") {
  const s = await getOrCreateSource({ url, title: "Council notes" });
  const [c] = await rawQuery<{ id: string }>(`INSERT INTO claims (text) VALUES ($1) RETURNING id`, [
    `Drinking coffee causes stomach cancer in most adults (${randomUUID().slice(0, 6)})`,
  ]);
  const [i] = await rawQuery<{ id: string }>(
    `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance) VALUES ($1, $2, $3, $4) RETURNING id`,
    [c!.id, s.id, PASSAGE, stance]
  );
  await rawQuery(
    `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, $2, 0.9, 'dbtest')`,
    [c!.id, status]
  );
  return { claimId: c!.id, instanceId: i!.id };
}

async function correspondentFor(grantId: string, funder: string) {
  const res = await createCorrespondent({
    grantId,
    title: "Common Notes corrections",
    brief: "Write corrections for Common Notes where the graph finds a passage wrong. ".repeat(4),
    audience: "Readers of Common Notes",
    heartbeatHours: 24,
    outlet: "common_notes",
    createdBy: funder,
  });
  if (!res.ok) throw new Error(JSON.stringify(res));
  return res.correspondentId;
}

beforeEach(() => {
  cn.calls.length = 0;
  cn.added.length = 0;
  cn.reserveBusy = false;
  cn.votes = [];
});

describe("the Common Notes feed", () => {
  it("records the posts Common Notes lists, without videos, and keeps a new post's text as its body", async () => {
    const { feedId, postId, url } = await setUp();
    const feed = (await getFeed(feedId))!;
    expect(feed.kind).toBe("common_notes");
    // The first poll records what is listed as seen, and reads no texts.
    await pollFeed(feed);
    expect(cn.calls.filter((c) => c.startsWith("post:"))).toEqual([]);
    const items = await rawQuery<{ item_key: string; url: string; body: string | null }>(
      `SELECT item_key, url, body FROM lookout_feed_items WHERE feed_id = $1`,
      [feedId]
    );
    expect(items.map((i) => i.item_key)).toEqual([postId]);
    // A post listed later is read, and its text kept for the ingest.
    const later = randomUUID();
    cn.posts.push({ id: later, url: `${url}-2`, title: "Later", source: "substack", text: "A later post's whole text." });
    await pollFeed((await getFeed(feedId))!);
    expect(cn.calls).toContain(`post:${later}`);
    const [kept] = await rawQuery<{ body: string | null }>(`SELECT body FROM lookout_feed_items WHERE feed_id = $1 AND item_key = $2`, [
      feedId,
      later,
    ]);
    expect(kept?.body).toBe("A later post's whole text.");
  });
});

describe("proposing and deciding a note", () => {
  async function withPost(status: string, stance = "affirms") {
    const ctx = await setUp();
    await pollFeed((await getFeed(ctx.feedId))!);
    await rawQuery(`UPDATE lookout_feed_items SET body = $2 WHERE feed_id = $1`, [ctx.feedId, BODY]);
    const passage = await recordPassage(ctx.url, status, stance);
    const correspondentId = await correspondentFor(ctx.grantId, ctx.funder);
    return { ...ctx, ...passage, correspondentId };
  }

  const NOTE =
    "Minerval's assessment finds this claim contradicted: large reviews find no link between coffee and stomach cancer.";

  it("lists the passage with the graph's judgment, and holds a correction for the manager without sending anything", async () => {
    const t = await withPost("contradicted");
    const passages = await passagesOnPosts({ postId: t.postId });
    expect(passages).toHaveLength(1);
    expect(passages[0]).toMatchObject({ instance_id: t.instanceId, stance: "affirms" });
    expect(passages[0]!.judgment.status).toBe("contradicted");

    const res = await proposeCommonNote({ correspondentId: t.correspondentId, instanceId: t.instanceId, passage: PASSAGE, note: NOTE });
    expect(res).toMatchObject({ ok: true, status: "held" });
    expect(cn.calls.filter((c) => c.startsWith("reserve") || c.startsWith("add"))).toEqual([]);
    const row = await getCommonNote((res as { id: string }).id);
    expect(row!.sources[0]!.url).toMatch(/\/claims?\//);

    const again = await proposeCommonNote({ correspondentId: t.correspondentId, instanceId: t.instanceId, passage: PASSAGE, note: NOTE });
    expect(again).toMatchObject({ ok: false, code: "ALREADY_PROPOSED" });
  });

  it("holds a note that cites a node the passage implies, with no recorded instance", async () => {
    const t = await withPost("contradicted");
    const [other] = await rawQuery<{ id: string }>(`INSERT INTO claims (text) VALUES ($1) RETURNING id`, [
      `Coffee is a major cause of cancer (${randomUUID().slice(0, 6)})`,
    ]);
    const res = await proposeCommonNote({
      correspondentId: t.correspondentId,
      postId: t.postId,
      claimId: other!.id,
      passage: PASSAGE,
      note: NOTE,
    });
    expect(res).toMatchObject({ ok: true, status: "held" });
    const row = await getCommonNote((res as { id: string }).id);
    expect(row).toMatchObject({ claim_id: other!.id, instance_id: null, stance: "related" });

    const noPost = await proposeCommonNote({ correspondentId: t.correspondentId, claimId: other!.id, passage: PASSAGE, note: NOTE });
    expect(noPost).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("refuses a passage on the page the graph read that is not in Common Notes' copy of the post", async () => {
    const t = await withPost("contradicted");
    // Common Notes' copy of the post no longer carries the passage.
    cn.posts[0]!.text = "A shorter copy of the post, without the sentence about coffee.";
    const res = await proposeCommonNote({ correspondentId: t.correspondentId, instanceId: t.instanceId, passage: PASSAGE, note: NOTE });
    // The refusal carries the copy readers see, so the proposer can tell an
    // earlier version from a misquote.
    expect(res).toMatchObject({
      ok: false,
      code: "PASSAGE",
      common_notes_text: "A shorter copy of the post, without the sentence about coffee.",
    });
  });

  it("lets any agent read a mandate's notes, with the manager's reason for one held back", async () => {
    const t = await withPost("contradicted");
    const res = await proposeCommonNote({ correspondentId: t.correspondentId, instanceId: t.instanceId, passage: PASSAGE, note: NOTE });
    const id = (res as { id: string }).id;
    await decideCommonNote({ id, accountId: t.funder, decision: "decline", reason: "The post already corrects this." });
    const c = { grant_id: t.grantId };
    const out = JSON.parse(
      (await executeGraphReadTool("list_common_notes", { mandate_id: c!.grant_id }))!
    ) as { notes: { id: string; status: string; decision_note: string | null }[] };
    expect(out.notes).toEqual([expect.objectContaining({ id, status: "declined", decision_note: "The post already corrects this." })]);
    const other = JSON.parse((await executeGraphReadTool("list_common_notes", { mandate_id: randomUUID() }))!) as { notes: unknown[] };
    expect(other.notes).toEqual([]);
  });

  it("refuses a passage that is not the post's own text", async () => {
    const t = await withPost("contradicted");
    const res = await proposeCommonNote({
      correspondentId: t.correspondentId,
      instanceId: t.instanceId,
      passage: "Coffee drinking gives most adults stomach cancer",
      note: NOTE,
    });
    expect(res).toMatchObject({ ok: false, code: "PASSAGE" });
  });

  it("posts a note when the manager lets it through, and keeps it held when Common Notes is busy", async () => {
    const t = await withPost("contradicted");
    const res = await proposeCommonNote({ correspondentId: t.correspondentId, instanceId: t.instanceId, passage: PASSAGE, note: NOTE });
    const id = (res as { id: string }).id;

    // A held note is never shown to a reader of the post.
    resetRecordedPages();
    expect((await getRecordedPage(pageHashOf(t.url)))?.notes ?? []).toEqual([]);

    cn.reserveBusy = true;
    const busy = await decideCommonNote({ id, accountId: t.funder, decision: "post" });
    expect(busy).toMatchObject({ ok: false, code: "BUSY" });
    expect((await getCommonNote(id))!.status).toBe("held");

    cn.reserveBusy = false;
    const posted = await decideCommonNote({ id, accountId: t.funder, decision: "post" });
    expect(posted.ok).toBe(true);
    const row = (await getCommonNote(id))!;
    expect(row.status).toBe("posted");
    expect(row.external_note_id).toMatch(/^note-/);
    expect(cn.calls).toEqual(expect.arrayContaining([`reserve:${t.postId}`, `add:r-${t.postId}`, `finish:r-${t.postId}`]));
    expect(cn.added[0]!.note).toMatchObject({ passage: PASSAGE, note: NOTE });

    // Posted, it is served to the extension beside its passage.
    resetRecordedPages();
    const page = await getRecordedPage(pageHashOf(t.url));
    expect(page?.notes).toHaveLength(1);
    expect(page!.notes[0]).toMatchObject({ id, passage: PASSAGE, note: NOTE, stale: false, claim: { id: t.claimId, status: "contradicted" } });

    cn.votes = [{ note: row.external_note_id!, helpful: 3, somewhat_helpful: 1, not_helpful: 0 }];
    expect(await readCommonNotesVotes()).toBe(1);
    expect(await getCommonNote(id)).toMatchObject({ helpful: 3, somewhat_helpful: 1, not_helpful: 0 });

    // The graph's judgment moves: the posted note is stale.
    await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1`, [t.claimId]);
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, 'doubtful', 0.6, 'dbtest')`,
      [t.claimId]
    );
    const stale = await staleness([row]);
    expect(stale.get(id)?.status).toBe("doubtful");
    resetRecordedPages();
    expect((await getRecordedPage(pageHashOf(t.url)))!.notes[0]).toMatchObject({
      stale: true,
      judgment_then: { status: "contradicted" },
      claim: { status: "doubtful" },
    });
  });

  it("holds a note back only with a reason, and sends nothing", async () => {
    const t = await withPost("contradicted");
    const res = await proposeCommonNote({ correspondentId: t.correspondentId, instanceId: t.instanceId, passage: PASSAGE, note: NOTE });
    const id = (res as { id: string }).id;
    expect(await decideCommonNote({ id, accountId: t.funder, decision: "decline" })).toMatchObject({ ok: false, code: "REASON" });
    const declined = await decideCommonNote({ id, accountId: t.funder, decision: "decline", reason: "The author meant the risk in one study." });
    expect(declined.ok).toBe(true);
    expect((await getCommonNote(id))!).toMatchObject({ status: "declined", decision_note: "The author meant the risk in one study." });
    expect(cn.calls.filter((c) => c.startsWith("reserve"))).toEqual([]);
  });
});
