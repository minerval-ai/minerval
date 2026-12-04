/**
 * The reading room for Correspondents (#1281) over real SQL and the real
 * routes: an output keeps the graph's judgment of each node it quotes as it
 * was when published and is shown it as it is now; the directory searches
 * and orders by latest output; outputs list newest first across
 * correspondents and page by cursor; a run that publishes nothing is on the
 * record; following, pausing, saving and the combined feed are an account's
 * own, and the feed's key is shown once and replaced by a new one.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "reading-room-web-tier-key";
vi.hoisted(() => {
  process.env.API_KEYS = "reading-room-web-tier-key";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import {
  createCorrespondent,
  publishCorrespondentUpdate,
  recordCorrespondentRun,
} from "../../src/services/correspondent-service.js";
import { seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

let app: FastifyInstance;
beforeAll(async () => {
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
});

async function person(): Promise<{ id: string; externalId: string }> {
  const id = await seedUser("reader");
  const [row] = await rawQuery<{ external_id: string }>(`SELECT external_id FROM contributors WHERE id = $1`, [id]);
  return { id, externalId: row!.external_id };
}

function as(who: { externalId: string } | null, method: string, url: string, payload?: unknown) {
  return app.inject({
    method: method as "GET",
    url,
    headers: who ? { "x-api-key": SERVICE_KEY, "x-acting-user": who.externalId } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

async function assess(claimId: string, status: string, confidence: number): Promise<void> {
  await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1 AND is_current`, [claimId]);
  await rawQuery(
    `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current) VALUES ($1, $2, $3, 'db test', true)`,
    [claimId, status, confidence]
  );
}

async function correspondent(title: string, opts: { name?: string; audience?: string; heartbeat?: number } = {}) {
  const funder = await seedUser("reading-room funder");
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 10_000_000 });
  const res = await createCorrespondent({
    grantId,
    title,
    name: opts.name ?? null,
    brief: "Tell the readers what moved on the nodes in scope, and why it matters to them, plainly.",
    audience: opts.audience ?? "people following this in the reading room test",
    heartbeatHours: opts.heartbeat ?? 168,
    createdBy: "seed",
  });
  if (!res.ok) throw new Error(res.message);
  return { id: res.correspondentId, grantId };
}

async function publish(c: { id: string; grantId: string }, title: string, items: Array<{ claim_id: string }> = []) {
  const { updateId } = await publishCorrespondentUpdate({
    correspondentId: c.id,
    grantId: c.grantId,
    title,
    summary: `${title}, in a line`,
    body: `The body of ${title}, in Markdown.`,
    items: items.map((i) => ({ ...i, reason: "It is what this output is about.", change_ids: [] })),
    notCovered: { changes: [], changes_total: 0, more_after_window: false, unexamined: "" },
    changesFrom: "a",
    changesTo: "b",
  });
  await recordCorrespondentRun({ correspondentId: c.id, note: "Published.", cursorTo: null, updateId });
  return updateId;
}

describe("an output and the graph's judgment of what it quotes", () => {
  it("keeps the judgment it was published with and shows the judgment now beside it", async () => {
    const claim = await seedClaim("reading room: a node an output quotes");
    await assess(claim, "supported", 0.7);
    const c = await correspondent("Reading room: judgments then and now");
    const updateId = await publish(c, "A node, supported", [{ claim_id: claim }]);
    await assess(claim, "doubtful", 0.6);

    const res = await as(null, "GET", `/correspondents/${c.id}/updates/${updateId}`);
    expect(res.statusCode, res.body).toBe(200);
    const u = res.json().update;
    expect(u.summary).toBe("A node, supported, in a line");
    expect(u.items[0].then).toMatchObject({ kind: "claim", status: "supported", confidence: 0.7 });
    expect(u.items[0].now).toMatchObject({ kind: "claim", status: "doubtful", confidence: 0.6 });

    const [row] = await rawQuery<{ last_update_at: Date | null }>(`SELECT last_update_at FROM correspondents WHERE id = $1`, [c.id]);
    expect(row!.last_update_at).not.toBeNull();
  });
});

describe("the directory", () => {
  it("finds a correspondent by its name, audience or brief, and puts the one that published last first", async () => {
    const tag = randomUUID().slice(0, 8);
    const quiet = await correspondent(`Quiet one ${tag}`, { audience: `readers of ${tag}`, heartbeat: 24 });
    const busy = await correspondent(`Busy one ${tag}`, { name: `Busy ${tag}`, audience: `readers of ${tag}` });
    await publish(busy, "Something happened");

    const res = await as(null, "GET", `/correspondents?q=${tag}`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.total).toBe(2);
    expect(body.correspondents.map((x: { id: string }) => x.id)).toEqual([busy.id, quiet.id]);
    expect(body.correspondents[0].name).toBe(`Busy ${tag}`);

    const daily = await as(null, "GET", `/correspondents?q=${tag}&cadence=daily`);
    expect(daily.json().correspondents.map((x: { id: string }) => x.id)).toEqual([quiet.id]);
  });
});

describe("outputs across correspondents", () => {
  it("lists them newest first, from the correspondents asked for, a page at a time", async () => {
    const one = await correspondent("Reading room: across, one");
    const two = await correspondent("Reading room: across, two");
    const a = await publish(one, "First");
    const b = await publish(two, "Second");
    const c = await publish(one, "Third");

    const first = await as(null, "GET", `/correspondent-updates?correspondent_ids=${one.id},${two.id}&limit=2`);
    expect(first.statusCode, first.body).toBe(200);
    const page1 = first.json();
    expect(page1.updates.map((u: { id: string }) => u.id)).toEqual([c, b]);
    expect(page1.updates[0].correspondent).toMatchObject({ id: one.id, title: "Reading room: across, one" });
    expect(page1.next).toBeTruthy();

    const second = await as(null, "GET", `/correspondent-updates?correspondent_ids=${one.id},${two.id}&limit=2&before=${page1.next}`);
    expect(second.json().updates.map((u: { id: string }) => u.id)).toEqual([a]);
    expect(second.json().next).toBeNull();
  });

  it("asks for an account before showing what it follows or saved", async () => {
    const res = await as(null, "GET", `/correspondent-updates?following=true`);
    expect(res.statusCode).toBe(401);
  });
});

describe("every run", () => {
  it("records a run that published nothing, and keeps a failed run's error off the record", async () => {
    const c = await correspondent("Reading room: every run");
    await publish(c, "Published one");
    await recordCorrespondentRun({ correspondentId: c.id, note: "Nothing in scope moved; I wrote nothing.", cursorTo: null });
    await recordCorrespondentRun({ correspondentId: c.id, note: "(run failed: provider error 500)", cursorTo: null, failed: true });

    const res = await as(null, "GET", `/correspondents/${c.id}/runs`);
    expect(res.statusCode, res.body).toBe(200);
    const { runs, total } = res.json();
    expect(total).toBe(3);
    expect(runs[0]).toMatchObject({ failed: true, note: null, update: null });
    expect(runs[1]).toMatchObject({ failed: false, note: "Nothing in scope moved; I wrote nothing.", update: null });
    expect(runs[2].update.title).toBe("Published one");
  });
});

describe("following", () => {
  it("follows, pauses, saves and unfollows, each private to the account", async () => {
    const reader = await person();
    const other = await person();
    const c = await correspondent("Reading room: followed");
    const elsewhere = await correspondent("Reading room: not followed");
    const mine = await publish(c, "From the one I follow");
    await publish(elsewhere, "From another");

    expect((await as(reader, "PUT", `/correspondents/${c.id}/follow`, {})).statusCode).toBe(200);
    const following = await as(reader, "GET", `/correspondents/following`);
    expect(following.json().following.map((f: { correspondent_id: string }) => f.correspondent_id)).toEqual([c.id]);
    expect((await as(other, "GET", `/correspondents/following`)).json().following).toEqual([]);

    const feed = await as(reader, "GET", `/correspondent-updates?following=true`);
    expect(feed.json().updates.map((u: { id: string }) => u.id)).toEqual([mine]);

    // Paused, it stays listed but its outputs leave the list.
    const paused = await as(reader, "PUT", `/correspondents/${c.id}/follow`, { paused: true });
    expect(paused.json().follow.paused).toBe(true);
    expect((await as(reader, "GET", `/correspondent-updates?following=true`)).json().updates).toEqual([]);

    expect((await as(reader, "PUT", `/correspondent-updates/${mine}/save`)).statusCode).toBe(200);
    const saved = await as(reader, "GET", `/correspondent-updates?saved=true`);
    expect(saved.json().updates).toMatchObject([{ id: mine, saved: true }]);
    expect((await as(other, "GET", `/correspondent-updates?saved=true`)).json().updates).toEqual([]);
    await as(reader, "DELETE", `/correspondent-updates/${mine}/save`);
    expect((await as(reader, "GET", `/correspondent-updates?saved=true`)).json().updates).toEqual([]);

    expect((await as(reader, "DELETE", `/correspondents/${c.id}/follow`)).json().unfollowed).toBe(true);
    expect((await as(reader, "GET", `/correspondents/following`)).json().following).toEqual([]);
  });

  it("refuses to follow what does not exist", async () => {
    const reader = await person();
    expect((await as(reader, "PUT", `/correspondents/${randomUUID()}/follow`, {})).statusCode).toBe(404);
    expect((await as(reader, "PUT", `/correspondent-updates/${randomUUID()}/save`)).statusCode).toBe(404);
  });

  it("serves the combined feed by a key shown once, which a new key replaces", async () => {
    const reader = await person();
    const c = await correspondent("Reading room: in the combined feed", { name: "The combined one" });
    await publish(c, "An entry for the feed reader");
    await as(reader, "PUT", `/correspondents/${c.id}/follow`, {});

    const made = await as(reader, "POST", `/correspondents/following/feed-key`);
    expect(made.statusCode, made.body).toBe(200);
    const { key } = made.json();
    const [stored] = await rawQuery<{ key_hash: string }>(`SELECT key_hash FROM correspondent_feed_keys WHERE account_id = $1`, [
      reader.id,
    ]);
    expect(stored!.key_hash).not.toContain(key);

    const atom = await as(null, "GET", `/correspondents/following/feed?key=${encodeURIComponent(key)}`);
    expect(atom.statusCode, atom.body).toBe(200);
    expect(atom.headers["content-type"]).toContain("application/atom+xml");
    expect(atom.body).toContain("An entry for the feed reader");
    expect(atom.body).toContain("<name>The combined one</name>");

    const again = await as(reader, "POST", `/correspondents/following/feed-key`);
    expect(again.json().key).not.toBe(key);
    expect((await as(null, "GET", `/correspondents/following/feed?key=${encodeURIComponent(key)}`)).statusCode).toBe(404);

    const opml = await as(reader, "GET", `/correspondents/following/opml`);
    expect(opml.body).toContain(`/correspondents/${c.id}/feed`);
  });
});
