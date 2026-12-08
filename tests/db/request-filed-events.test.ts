/**
 * A request filed reaches whoever follows what it bears on, whatever it
 * bears on (issue #1330, the part already built):
 *  - the event log records one request_filed event naming every node and
 *    source it bears on, so a mandate, lookout or session subscribed by
 *    node, tag or source is told;
 *  - the change stream has a request_filed entry under each node it bears
 *    on, not only under a single keeper node;
 *  - the request.filed event type carries every filing, including one that
 *    bears only on a source, which no entry of the change stream holds.
 * And words in addressed_to that name no party leave the request open.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    const v = new Array(1536).fill(0);
    v[7] = 1;
    return v;
  }),
}));

import { fileRequest, getRequest, reviseRequest } from "../../src/services/request-service.js";
import { listGraphChanges, encodeChangeCursor, toMicroIso } from "../../src/services/graph-change-service.js";
import { pollEvents } from "../../src/services/event-types.js";

const BASE = {
  ask: "Reanalyse the trial's raw data with the prespecified outcome.",
  why: "The published analysis switched outcomes; the prespecified one decides the matter either way.",
  satisfiedBy: "The prespecified analysis, with code.",
};

async function seedSource(): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(`INSERT INTO sources (url, title) VALUES ($1, 'DB-test source') RETURNING id`, [
    `https://example.org/${randomUUID()}`,
  ]);
  return row!.id;
}

const ZERO = "00000000-0000-0000-0000-000000000000";

describe("a request filed", () => {
  it("is on the event log with every node and source it bears on", async () => {
    const [a, b, s] = [await seedClaim("first"), await seedClaim("second"), await seedSource()];
    const { id } = await fileRequest({ ...BASE, claimIds: [a, b], sourceIds: [s], filer: { kind: "admin", agent: "curator" } });
    const [event] = await rawQuery<{ kind: string; node_id: string; source_id: string; refs: Record<string, unknown>; summary: string }>(
      `SELECT kind, node_id, source_id, refs, summary FROM events WHERE kind = 'request_filed' AND refs->>'request' = $1`,
      [id]
    );
    expect(event).toMatchObject({ kind: "request_filed", node_id: a, source_id: s });
    expect(event!.refs).toMatchObject({ request: id, nodes: [a, b], sources: [s] });
    expect(event!.summary).toContain("Request filed: Reanalyse");
  });

  it("is in the change stream under each node it bears on", async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const [a, b] = [await seedClaim("first"), await seedClaim("second")];
    const { id } = await fileRequest({ ...BASE, claimIds: [a, b], filer: { kind: "admin", agent: "curator" } });
    for (const node of [a, b]) {
      const page = await listGraphChanges({ since, scope: { under: [node] }, kinds: ["request_filed"] });
      expect(page.changes.map((c) => [c.kind, c.claim_id])).toEqual([["request_filed", node]]);
      expect(page.changes[0]!.summary).toMatch(new RegExp(`^Request ${id}: Reanalyse`));
    }
  });

  it("is a request.filed event even when it bears only on a source", async () => {
    const start = encodeChangeCursor(toMicroIso(new Date(Date.now() - 1000).toISOString()), ZERO);
    const s = await seedSource();
    const { id } = await fileRequest({ ...BASE, sourceIds: [s], budgetUsd: 3, filer: { kind: "admin", agent: "curator" } });
    let cursor: string = start;
    let found: Record<string, unknown> | undefined;
    for (let i = 0; i < 20 && !found; i++) {
      const r = await pollEvents({ name: "request.filed", cursor, maxEvents: 50 });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      found = r.page.events.find((e) => e.eventId === id)?.data;
      if (!r.page.hasMore) break;
      cursor = r.page.cursor;
    }
    expect(found).toMatchObject({ request_id: id, node_ids: [], source_ids: [s], addressed_to: null, budget_usd: 3 });
    expect(String(found!.page_url)).toMatch(new RegExp(`/requests/${id}$`));
  });
});

describe("addressed_to that names no party", () => {
  it("files the request open to anyone, and withdraws an address on revision", async () => {
    const node = await seedClaim("node");
    const open = await fileRequest({ ...BASE, claimIds: [node], addressedTo: "Open to anyone", filer: { kind: "admin", agent: "curator" } });
    expect(await getRequest(open.id)).toMatchObject({ state: "open", addressed_to: null });

    const named = await fileRequest({ ...BASE, claimIds: [node], addressedTo: "The trial's sponsor", filer: { kind: "admin", agent: "curator" } });
    expect(await getRequest(named.id)).toMatchObject({ state: "addressed", addressed_to: "The trial's sponsor" });
    await reviseRequest({ requestId: named.id, addressedTo: "Anyone who can do it" });
    expect(await getRequest(named.id)).toMatchObject({ state: "open", addressed_to: null });
  });
});
