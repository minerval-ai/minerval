/**
 * Requests (constitution Part VII) against real Postgres: the keeper fixed
 * from the targets, the filer labels (a mandate never named), work moving a
 * request into progress, closed states staying closed, the list filters, and
 * the /requests routes.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim, seedGrantWithJob, seedUser, pgCode } from "./helpers.js";
import {
  fileRequest,
  getRequest,
  listRequests,
  recordWork,
  RequestError,
  reviseRequest,
  setRequestState,
} from "../../src/services/request-service.js";

// A stand-in embedder. Every text gets a vector along one axis, so two texts
// are either the same in meaning (cosine 1) or unrelated (cosine 0), and a
// keyword match is never reordered by a stray fraction of similarity:
//   - text about the sun or a solar eclipse lies along axis 0;
//   - a text of one word has the last axis to itself. Every search token
//     these tests mint is one word (`zs` or `zr` and eight hex digits,
//     sometimes with a suffix) and no request's text is, so searching for
//     one matches nothing by meaning. Hashed with the rest, a token landed
//     on some request's axis about once in 1,500 per request and the search
//     then returned that request too;
//   - any other text is hashed onto one of the axes between.
// `down` makes every call fail, as the embedder does when it is.
const embedder = vi.hoisted(() => ({ down: false }));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async (text: string) => {
    if (embedder.down) throw new Error("embedder down");
    const v = new Array(1536).fill(0);
    let h = 0;
    for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 1534;
    const axis = /\b(sun|solar|eclipse)\b/i.test(text) ? 0 : /^\S+$/.test(text.trim()) ? 1535 : 1 + h;
    v[axis] = 1;
    return v;
  }),
}));
import { defineQuantity } from "../../src/services/quantity-service.js";
import { requestRoutes } from "../../src/routes/requests.js";

const BASE = {
  ask: "Recover regional mortality estimates for the 1918 pandemic outside the registered countries.",
  why: "The global estimate turns on how much of the world's mortality the registers missed.",
  satisfiedBy: "Estimates with stated methods for regions holding half the unregistered population.",
};

async function seedSource(): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO sources (url, title) VALUES ($1, 'DB-test source') RETURNING id`,
    [`https://example.org/${randomUUID()}`]
  );
  return row!.id;
}

describe("a request's title", () => {
  const filer = { kind: "admin", agent: "curator" } as const;

  it("is kept as filed and served with the request, and is null where none was given", async () => {
    const titled = await fileRequest({ ...BASE, title: "  Recover regional 1918\n mortality estimates ", bearsOnText: "The 1918 pandemic.", filer });
    expect((await getRequest(titled.id))!.title).toBe("Recover regional 1918 mortality estimates");
    const untitled = await fileRequest({ ...BASE, bearsOnText: "The 1918 pandemic.", filer });
    expect((await getRequest(untitled.id))!.title).toBeNull();
  });

  it("is refused over its limit, on filing and on revision, with the limit stated", async () => {
    const long = "Recover ".repeat(20);
    await expect(fileRequest({ ...BASE, title: long, bearsOnText: "The 1918 pandemic.", filer })).rejects.toThrow(/at most 120 characters/);
    const r = await fileRequest({ ...BASE, title: "Recover regional mortality estimates", bearsOnText: "The 1918 pandemic.", filer });
    await expect(reviseRequest({ requestId: r.id, title: long })).rejects.toThrow(/at most 120 characters/);
    await expect(reviseRequest({ requestId: r.id, title: " " })).rejects.toThrow(RequestError);
    await reviseRequest({ requestId: r.id, title: "Recover mortality estimates for unregistered regions" });
    expect((await getRequest(r.id))!.title).toBe("Recover mortality estimates for unregistered regions");
  });

  it("is served by GET /requests/:id", async () => {
    const r = await fileRequest({ ...BASE, title: "Recover regional mortality estimates", bearsOnText: "The 1918 pandemic.", filer });
    const app = Fastify();
    app.decorate("authenticate", async () => {});
    app.decorate("requireUser", async () => {});
    await app.register(requestRoutes, { prefix: "/requests" });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: `/requests/${r.id}` });
      expect(res.statusCode).toBe(200);
      expect(res.json().title).toBe("Recover regional mortality estimates");
    } finally {
      await app.close();
    }
  });
});

describe("filing", () => {
  it("gives a request on one node to that node's Steward, any other to the Curator", async () => {
    const q = await seedClaim("quantity");
    await defineQuantity({
      claimId: q,
      definition: { measures: "Deaths", unit: { kind: "count" } },
      createdBy: "dbtest",
    });
    const one = await fileRequest({ ...BASE, claimIds: [q], filer: { kind: "admin", agent: "claim_steward" } });
    const view = await getRequest(one.id);
    expect(view).toMatchObject({
      keeper: { kind: "steward", label: "the quantity's Steward" },
      filed_by: { kind: "admin", label: "Claim Steward" },
      bears_on: [{ id: q, kind: "quantity" }],
      state: "open",
    });

    const two = await fileRequest({
      ...BASE,
      claimIds: [q, await seedClaim()],
      addressedTo: "Pathology archives",
      filer: { kind: "admin", agent: "question_steward" },
    });
    expect(await getRequest(two.id)).toMatchObject({
      keeper: { kind: "curator", label: "the Curator" },
      state: "open",
      addressed_to: "Pathology archives",
    });

    const src = await seedSource();
    const onSource = await fileRequest({ ...BASE, claimIds: [q], sourceIds: [src], filer: { kind: "admin", agent: "curator" } });
    expect(await getRequest(onSource.id)).toMatchObject({
      keeper: { kind: "curator" },
      bears_on_sources: [{ id: src, title: "DB-test source" }],
    });

    const unheld = await fileRequest({
      ...BASE,
      bearsOnText: "A regional table the graph does not hold yet",
      filer: { kind: "admin", agent: "curator" },
    });
    expect(await getRequest(unheld.id)).toMatchObject({ keeper: { kind: "curator" }, bears_on: [] });
  });

  it("names a contributor, never a mandate", async () => {
    const user = await seedUser("filer");
    const c = await fileRequest({ ...BASE, claimIds: [await seedClaim()], filer: { kind: "contributor", contributorId: user } });
    expect((await getRequest(c.id))!.filed_by).toEqual({ kind: "contributor", label: expect.stringMatching(/^dbtest filer/) });

    const funder = await seedUser("funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 0 });
    const m = await fileRequest({ ...BASE, claimIds: [await seedClaim()], filer: { kind: "mandate", grantId } });
    expect((await getRequest(m.id))!.filed_by).toEqual({ kind: "mandate", label: "a funded mandate" });
  });

  it("refuses a request with nothing to bear on, or on a node that is not live", async () => {
    await expect(fileRequest({ ...BASE, filer: { kind: "admin", agent: "curator" } })).rejects.toBeInstanceOf(RequestError);
    await expect(
      fileRequest({ ...BASE, claimIds: [randomUUID()], filer: { kind: "admin", agent: "curator" } })
    ).rejects.toThrow(/No active node/);
    // The database holds the keeper invariant too.
    const err = await rawQuery(
      `INSERT INTO requests (ask, why, satisfied_by, filer_kind, keeper_kind) VALUES ('a', 'b', 'c', 'admin', 'steward')`
    ).catch((e) => e);
    expect(pgCode(err)).toBe("23514");
  });
});

describe("work and state", () => {
  it("moves a request into progress with work, and keeps a closed request closed", async () => {
    const claim = await seedClaim();
    const { id } = await fileRequest({ ...BASE, claimIds: [claim], filer: { kind: "admin", agent: "claim_steward" } });
    await recordWork({ requestId: id, byLabel: "Researcher", summary: "Searching regional archives" });
    expect((await getRequest(id))!.state).toBe("in_progress");
    await recordWork({ requestId: id, byLabel: "Researcher", outcome: "negative", summary: "No estimates exist for these regions" });
    // An outcome does not close the request; that is the keeper's call.
    expect((await getRequest(id))!.state).toBe("in_progress");

    await expect(setRequestState({ requestId: id, state: "declined" })).rejects.toThrow(/says why/);
    await setRequestState({ requestId: id, state: "moot", note: "The question it served was withdrawn" });
    const closed = await getRequest(id);
    expect(closed).toMatchObject({ state: "moot", state_note: "The question it served was withdrawn" });
    expect(closed!.work.map((w) => w.outcome)).toEqual([null, "negative"]);
    await expect(setRequestState({ requestId: id, state: "open" })).rejects.toThrow(/already moot/);
    await expect(recordWork({ requestId: id, byLabel: "Researcher", summary: "late" })).rejects.toThrow(/moot/);
    const [row] = await rawQuery<{ closed_at: Date | null }>(`SELECT closed_at FROM requests WHERE id = $1`, [id]);
    expect(row!.closed_at).not.toBeNull();
  });

  it("discloses a mandate's funding of work as an arrangement, not a name", async () => {
    const funder = await seedUser("funder");
    const { jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 0 });
    const { id } = await fileRequest({ ...BASE, claimIds: [await seedClaim()], filer: { kind: "admin", agent: "claim_steward" } });
    await recordWork({ requestId: id, byLabel: "Researcher", outcome: "met", summary: "Found", fundedByJobId: jobId });
    expect((await getRequest(id))!.work[0]!.funded_by).toBe("a funded mandate");
  });
});

describe("listing and routes", () => {
  it("filters by node and by liveness, and serves both routes", async () => {
    const claim = await seedClaim();
    const live = await fileRequest({ ...BASE, claimIds: [claim], filer: { kind: "admin", agent: "claim_steward" } });
    const met = await fileRequest({ ...BASE, claimIds: [claim], filer: { kind: "admin", agent: "claim_steward" } });
    await setRequestState({ requestId: met.id, state: "met" });
    await fileRequest({ ...BASE, claimIds: [await seedClaim()], filer: { kind: "admin", agent: "claim_steward" } });

    const onClaim = await listRequests({ claimId: claim });
    expect(onClaim.total).toBe(2);
    expect(new Set(onClaim.items.map((r) => r.id))).toEqual(new Set([live.id, met.id]));
    const liveOnClaim = await listRequests({ claimId: claim, live: true });
    expect(liveOnClaim.items.map((r) => r.id)).toEqual([live.id]);

    const app = Fastify();
    // The reads are public; the write route (contribute) wants these.
    app.decorate("authenticate", async () => {});
    app.decorate("requireUser", async () => {});
    await app.register(requestRoutes, { prefix: "/requests" });
    await app.ready();
    try {
      const list = await app.inject({ method: "GET", url: `/requests?claim_id=${claim}&state=live` });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toMatchObject({ total: 1, requests: [{ id: live.id, ask: BASE.ask, keeper: { kind: "steward" } }] });
      const one = await app.inject({ method: "GET", url: `/requests/${met.id}` });
      expect(one.json()).toMatchObject({ id: met.id, state: "met", work: [] });
      expect((await app.inject({ method: "GET", url: `/requests/${randomUUID()}` })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  // The index's ways in: by topic, by whom it is asked of, by whether its
  // work waits for funding, by the importance of what it bears on, and the
  // facets that count each under the other filters.
  it("filters by topic, by whom it is asked of and by funding, orders by importance, and counts facets", async () => {
    const word = `zt${randomUUID().slice(0, 8)}`;
    const filer = { kind: "admin" as const, agent: "claim_steward" };
    const minor = await seedClaim();
    const central = await seedClaim();
    await rawQuery(`UPDATE claims SET importance = 0.2 WHERE id = $1`, [minor]);
    await rawQuery(`UPDATE claims SET importance = 0.9 WHERE id = $1`, [central]);
    const [tag] = await rawQuery<{ id: string }>(`INSERT INTO tags (slug, name) VALUES ($1, 'Zt topic') RETURNING id`, [word]);
    await rawQuery(`INSERT INTO taggings (tag_id, subject_kind, subject_id, source) VALUES ($1, 'claim', $2, 'dbtest')`, [
      tag!.id,
      central,
    ]);
    const ask = `Find the ${word} registers.`;
    const onMinor = await fileRequest({ ...BASE, ask, claimIds: [minor], filer });
    const onCentral = await fileRequest({ ...BASE, ask, claimIds: [central], filer, addressedTo: "The national statistics office" });
    const onNothing = await fileRequest({ ...BASE, ask, bearsOnText: "Something the graph does not hold yet", filer });
    const closed = await fileRequest({ ...BASE, ask, claimIds: [minor], filer });
    await setRequestState({ requestId: closed.id, state: "withdrawn", note: "Superseded by a sharper request." });

    const byImportance = await listRequests({ q: word, order: "importance", live: true });
    expect(byImportance.items.map((r) => r.id)).toEqual([onCentral.id, onMinor.id, onNothing.id]);
    expect(byImportance.items[0]).toMatchObject({ importance: 0.9, tags: [{ slug: word, name: "Zt topic" }] });
    expect(byImportance.items[0]!.bears_on[0]).toMatchObject({ id: central, importance: 0.9 });
    expect(byImportance.items[2]).toMatchObject({ importance: null, tags: [] });

    expect((await listRequests({ q: word, tag: word })).items.map((r) => r.id)).toEqual([onCentral.id]);
    expect((await listRequests({ q: word, asked: "named" })).items.map((r) => r.id)).toEqual([onCentral.id]);
    expect((await listRequests({ q: word, asked: "anyone", live: true })).total).toBe(2);
    // A fresh request's work is open on the ledger with nothing behind it; a closed one's is not.
    const waiting = await listRequests({ q: word, waiting: true });
    expect(waiting.items.map((r) => r.id)).not.toContain(closed.id);
    expect(waiting.total).toBe(3);

    // Each facet counts under every filter but its own.
    const { facets } = await listRequests({ q: word, live: true, tag: word, facets: true });
    expect(facets).not.toBeNull();
    expect(facets!.states).toEqual([{ state: (await getRequest(onCentral.id))!.state, count: 1 }]);
    expect(facets!.tags).toEqual([{ slug: word, name: "Zt topic", count: 1 }]);
    expect(facets!.asked).toEqual({ anyone: 0, named: 1, mine: null });
    const untagged = await listRequests({ q: word, live: true, facets: true });
    expect(untagged.facets!.asked).toEqual({ anyone: 2, named: 1, mine: null });
    expect(untagged.facets!.states.reduce((t, s) => t + s.count, 0)).toBe(4);
    expect(untagged.facets!.waiting).toBe(3);

    const app = Fastify();
    app.decorate("authenticate", async () => {});
    app.decorate("requireUser", async () => {});
    await app.register(requestRoutes, { prefix: "/requests" });
    await app.ready();
    try {
      const res = await app.inject({
        method: "GET",
        url: `/requests?q=${word}&state=live&order=importance&facets=true&asked=anyone`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.requests.map((r: { id: string }) => r.id)).toEqual([onMinor.id, onNothing.id]);
      expect(body.requests[0]).toMatchObject({ importance: 0.2, bears_on: [{ id: minor, importance: 0.2 }] });
      expect(body.facets).toMatchObject({ asked: { anyone: 2, named: 1 } });
      expect((await app.inject({ method: "GET", url: `/requests?q=${word}` })).json().facets).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  // Keyword search over requests.text_search: a match in the ask outranks
  // one only in the reasons, and search composes with the other filters.
  it("searches what a request asks and why, ranking the ask first", async () => {
    const word = `zr${randomUUID().slice(0, 8)}`;
    const claim = await seedClaim();
    const filer = { kind: "admin" as const, agent: "claim_steward" };
    const inWhy = await fileRequest({ ...BASE, why: `${BASE.why} See ${word}.`, claimIds: [claim], filer });
    const inAsk = await fileRequest({ ...BASE, ask: `Find the ${word} registers.`, claimIds: [claim], filer });
    const inSatisfied = await fileRequest({
      ...BASE, satisfiedBy: `A ${word} table.`, claimIds: [await seedClaim()], filer,
    });
    await setRequestState({ requestId: inSatisfied.id, state: "met" });
    await fileRequest({ ...BASE, claimIds: [claim], filer });

    const all = await listRequests({ q: word });
    expect(all.total).toBe(3);
    expect(all.items.map((r) => r.id)).toEqual([inAsk.id, inWhy.id, inSatisfied.id]);
    expect((await listRequests({ q: word, live: true })).items.map((r) => r.id)).toEqual([inAsk.id, inWhy.id]);
    expect((await listRequests({ q: word, claimId: claim })).total).toBe(2);
    expect((await listRequests({ q: `${word}nothing` })).total).toBe(0);

    const app = Fastify();
    // The reads are public; the write route (contribute) wants these.
    app.decorate("authenticate", async () => {});
    app.decorate("requireUser", async () => {});
    await app.register(requestRoutes, { prefix: "/requests" });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: `/requests?q=${encodeURIComponent(word)}&state=live` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ total: 2, requests: [{ id: inAsk.id }, { id: inWhy.id }] });
    } finally {
      await app.close();
    }
  });

  // Search by meaning, as claim search does: a request is found by a query
  // that shares none of its words, falls back to keywords when the embedder
  // is down, and is re-embedded when its wording changes.
  it("finds a request by meaning, and keeps its embedding current", async () => {
    const filer = { kind: "admin" as const, agent: "curator" };
    const word = `zs${randomUUID().slice(0, 8)}`;
    const eclipse = await fileRequest({
      ...BASE,
      ask: `Locate the surviving 1919 solar eclipse plates (${word}).`,
      bearsOnText: "the deflection of starlight",
      filer,
    });
    const [{ embedded }] = await rawQuery<{ embedded: boolean }>(
      `SELECT embedding IS NOT NULL AS embedded FROM requests WHERE id = $1`,
      [eclipse.id]
    );
    expect(embedded).toBe(true);

    // No word in common with the request, so only its meaning can match.
    const ids = async (q: string) => (await listRequests({ q, limit: 100 })).items.map((r) => r.id);
    expect(await ids("photographs of the sun")).toContain(eclipse.id);

    // Embedder down: the query falls back to keywords, which it shares none of.
    embedder.down = true;
    try {
      expect(await ids("photographs of the sun")).not.toContain(eclipse.id);
      expect(await ids(word)).toEqual([eclipse.id]);
      // Filing still succeeds, without an embedding.
      const bare = await fileRequest({ ...BASE, bearsOnText: "x", filer });
      const [row] = await rawQuery<{ embedding: unknown }>(`SELECT embedding FROM requests WHERE id = $1`, [bare.id]);
      expect(row!.embedding).toBeNull();
    } finally {
      embedder.down = false;
    }

    // Reworded away from the sun, it no longer matches the sun by meaning.
    await reviseRequest({ requestId: eclipse.id, ask: `Locate the 1919 expedition's field notebooks (${word}).` });
    expect(await ids("photographs of the sun")).not.toContain(eclipse.id);
    expect(await ids(word)).toEqual([eclipse.id]);
  });
});
