/**
 * An event about more than one node or source (a request bearing on
 * several) lists the rest in refs.nodes and refs.sources, and a filter by
 * node, beneath or over a node, tag or source matches any of them
 * (subscription-service.ts, matches). Before, only the event's one node_id
 * was looked at, so a mandate following a topic missed a request filed on
 * two of its nodes whenever the first was outside it.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []) }));

import { matches } from "../../../src/services/subscription-service.js";
import type { EventRow } from "../../../src/services/event-service.js";

const N1 = "11111111-1111-4111-8111-111111111111";
const N2 = "22222222-2222-4222-8222-222222222222";
const ROOT = "33333333-3333-4333-8333-333333333333";
const S1 = "44444444-4444-4444-8444-444444444444";
const S2 = "55555555-5555-4555-8555-555555555555";

const event = (over: Partial<EventRow> = {}): EventRow => ({
  seq: 1,
  at: "2026-12-08T00:00:00Z",
  kind: "request_filed",
  node_id: N1,
  action_id: null,
  grant_id: null,
  source_id: S1,
  refs: { request: "r", nodes: [N1, N2], sources: [S1, S2] },
  summary: "Request filed",
  payload: {},
  sensitivity_label: "public",
  ...over,
});

// N2 sits beneath ROOT and carries the tag "nutrition"; N1 is elsewhere.
const graph = {
  ancestors: async (n: string) => new Set(n === N2 ? [ROOT] : []),
  descendants: async (n: string) => new Set(n === ROOT ? [N2] : []),
  tags: async (n: string) => new Set(n === N2 ? ["nutrition"] : []),
};

describe("an event naming several nodes and sources", () => {
  it("matches a filter on any of them, not only the first", async () => {
    expect(await matches(event(), { node_ids: [N2] }, graph)).toBe(true);
    expect(await matches(event(), { source_ids: [S2] }, graph)).toBe(true);
    expect(await matches(event(), { under: [ROOT] }, graph)).toBe(true);
    expect(await matches(event(), { tags: ["nutrition"] }, graph)).toBe(true);
    expect(await matches(event(), { kinds: ["request_filed"], tags: ["nutrition"] }, graph)).toBe(true);
  });

  it("still matches nothing it does not name", async () => {
    expect(await matches(event(), { tags: ["economics"] }, graph)).toBe(false);
    expect(await matches(event(), { kinds: ["assessed"] }, graph)).toBe(false);
    expect(await matches(event({ refs: { request: "r" }, node_id: N1, source_id: null }), { tags: ["nutrition"] }, graph)).toBe(false);
  });

  it("matches an event on one node as it always did", async () => {
    const one = event({ kind: "assessed", node_id: N2, source_id: null, refs: {} });
    expect(await matches(one, { node_ids: [N2] }, graph)).toBe(true);
    expect(await matches(one, { under: [ROOT] }, graph)).toBe(true);
    expect(await matches(event({ kind: "assessed", node_id: null, source_id: null, refs: {} }), { under: [ROOT] }, graph)).toBe(false);
  });
});
