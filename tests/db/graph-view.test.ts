/**
 * The whole-graph map against real tables (docs/graph-view.md): a layout
 * made from the embeddings, a node added later placed among its
 * neighbours without moving the rest, and the reads /graph serves.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { rawQuery } from "../../src/db/client.js";
import { layOutGraph, placeNewNodes } from "../../src/services/graph-layout-service.js";
import { graphEdges, graphLayout, graphTag, graphTags } from "../../src/services/graph-service.js";
import { seedAction, seedClaim, seedUser } from "./helpers.js";

const DIMS = 1536;

/** A unit vector near axis `axis`, with a little of axis `axis + 1 + i` to tell the members apart. */
function near(axis: number, i: number): number[] {
  const v = new Array<number>(DIMS).fill(0);
  v[axis] = 1;
  v[(axis + 50 + i) % DIMS] = 0.15;
  return v;
}

async function claimAt(label: string, vector: number[]): Promise<string> {
  const id = await seedClaim(label);
  await rawQuery(`UPDATE claims SET embedding = $2::vector WHERE id = $1`, [id, `[${vector.join(",")}]`]);
  return id;
}

async function tag(slug: string, name: string, ids: string[]): Promise<void> {
  const [t] = await rawQuery<{ id: string }>(
    `INSERT INTO tags (slug, name, description) VALUES ($1, $2, 'dbtest') RETURNING id`,
    [slug, name]
  );
  for (const id of ids) {
    await rawQuery(
      `INSERT INTO taggings (tag_id, subject_kind, subject_id, source) VALUES ($1, 'claim', $2, 'operator')`,
      [t!.id, id]
    );
  }
}

async function edge(parent: string, child: string, relation = "supports"): Promise<void> {
  await rawQuery(
    `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, relation_type, reasoning) VALUES ($1, $2, $3, 'dbtest')`,
    [parent, child, relation]
  );
}

const centre = (pts: Array<{ x: number; y: number }>) => ({
  x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
  y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
});

describe("the whole-graph map", () => {
  const a: string[] = [];
  const b: string[] = [];
  const suffix = randomUUID().slice(0, 8);
  const slugA = `graph-a-${suffix}`;
  const slugB = `graph-b-${suffix}`;

  beforeAll(async () => {
    for (let i = 0; i < 20; i++) a.push(await claimAt(`graph-a-${i}`, near(0, i)));
    for (let i = 0; i < 20; i++) b.push(await claimAt(`graph-b-${i}`, near(700, i)));
    await tag(slugA, `Graph A ${suffix}`, a);
    await tag(slugB, `Graph B ${suffix}`, b);
    // a0 → a1 → a2 is one piece; a3 → a4 another; a5 rests on a node in B.
    await edge(a[0]!, a[1]!);
    await edge(a[1]!, a[2]!, "requires");
    await edge(a[3]!, a[4]!, "contradicts");
    await edge(a[5]!, b[0]!);
    await rawQuery(`UPDATE claims SET importance = 0.95 WHERE id = $1`, [a[3]!]);
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current) VALUES ($1, 'supported', 0.8, 'dbtest', TRUE)`,
      [a[0]!]
    );
    // Work on a1 is under way: a commission pays for it. The row on a2 is open on the ledger and nobody has
    // paid for it, which is not work under way.
    await seedAction({ group: `graph-${suffix}`, costMicroUsd: 1, claimId: a[1]! });
    await rawQuery(
      `INSERT INTO action_allocations (exclusion_group, claim_id, user_id, amount_micro_usd, commissioned_by, brief, reason)
       VALUES ($1, $2, $3, 5000000, 'claim_steward', 'dbtest brief', 'dbtest reason')`,
      [`graph-${suffix}`, a[1]!, await seedUser("graph-funder")]
    );
    await seedAction({ group: `graph-unpaid-${suffix}`, costMicroUsd: 1, claimId: a[2]! });
  });

  it("lays the graph out by meaning, and a node added later goes among its neighbours without moving the rest", async () => {
    const { laidOut, version } = await layOutGraph({ epochs: 80 });
    expect(laidOut).toBeGreaterThanOrEqual(40);
    const places = async () =>
      new Map(
        (await rawQuery<{ node_id: string; x: number; y: number }>(
          `SELECT node_id, x, y FROM graph_positions WHERE node_id = ANY ($1::uuid[])`,
          [[...a, ...b]]
        )).map((r) => [r.node_id, { x: Number(r.x), y: Number(r.y) }])
      );
    const before = await places();
    const ca = centre(a.map((id) => before.get(id)!));
    const cb = centre(b.map((id) => before.get(id)!));
    const spread = Math.max(...a.map((id) => Math.hypot(before.get(id)!.x - ca.x, before.get(id)!.y - ca.y)));
    expect(Math.hypot(ca.x - cb.x, ca.y - cb.y)).toBeGreaterThan(spread);

    const late = await claimAt("graph-a-late", near(0, 99));
    expect(await placeNewNodes()).toBeGreaterThanOrEqual(1);
    const [row] = await rawQuery<{ x: number; y: number; placed_by: string; layout_version: number }>(
      `SELECT x, y, placed_by, layout_version FROM graph_positions WHERE node_id = $1`,
      [late]
    );
    expect(row!.placed_by).toBe("neighbours");
    expect(row!.layout_version).toBe(version);
    const lateAt = { x: Number(row!.x), y: Number(row!.y) };
    expect(Math.hypot(lateAt.x - ca.x, lateAt.y - ca.y)).toBeLessThan(Math.hypot(lateAt.x - cb.x, lateAt.y - cb.y));
    expect(await places()).toEqual(before);
    // Placed once: a second pass finds nothing of ours waiting.
    await placeNewNodes();
    const [count] = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM graph_positions WHERE node_id = $1`, [late]);
    expect(count!.n).toBe(1);
  });

  it("gives every placed node with its status, importance and work, and the edges", async () => {
    const layout = await graphLayout();
    const at = (id: string) => layout.nodes.id.indexOf(id);
    expect(at(a[0]!)).toBeGreaterThanOrEqual(0);
    expect(layout.nodes.status[at(a[0]!)]).toBe("supported");
    expect(layout.nodes.status[at(a[2]!)]).toBeNull();
    expect(layout.nodes.work[at(a[1]!)]).toBe(true);
    expect(layout.nodes.work[at(a[2]!)]).toBe(false);
    expect(layout.nodes.importance[at(a[3]!)]).toBeCloseTo(0.95);
    // Most important first.
    expect(at(a[3]!)).toBeLessThan(at(a[2]!));

    const edges = await graphEdges();
    const i = edges.parent.findIndex((p, k) => p === a[1] && edges.child[k] === a[2]);
    expect(edges.relation[i]).toBe("requires");
  });

  it("draws each tag where its nodes sit, with its edges inside and out and its work", async () => {
    const { tags, bundles } = await graphTags();
    const ta = tags.find((t) => t.slug === slugA)!;
    const tb = tags.find((t) => t.slug === slugB)!;
    expect(ta).toMatchObject({ count: 20, edges_inside: 3, edges_out: 1, work: 1 });
    expect(tb).toMatchObject({ count: 20, edges_inside: 0, edges_out: 1, work: 0 });
    expect(ta.area).not.toBeNull();
    expect(Math.hypot(ta.area!.x - tb.area!.x, ta.area!.y - tb.area!.y)).toBeGreaterThan(0);
    expect(bundles).toContainEqual({ a: [slugA, slugB].sort()[0], b: [slugA, slugB].sort()[1], edges: 1 });
  });

  it("lays one tag out as pieces, largest first, then the nodes alone, with the outside node in its tag", async () => {
    const view = (await graphTag(slugA, 150))!;
    expect(view.count).toBe(20);
    expect(view.pieces).toHaveLength(2);
    expect(view.pieces[1]!.map((n) => n.id).sort()).toEqual([a[3]!, a[4]!].sort());
    expect(Object.fromEntries(view.pieces[0]!.map((n) => [n.id, n.depth]))).toEqual({ [a[0]!]: 0, [a[1]!]: 1, [a[2]!]: 2 });
    expect(view.alone).toContain(a[5]);
    expect(view.nodes.find((n) => n.id === a[5])!.edges_out).toBe(1);
    expect(view.outside).toEqual([expect.objectContaining({ id: b[0], tag: { slug: slugB, name: `Graph B ${suffix}` } })]);
    expect(view.edges_inside).toBe(3);
    expect(view.edges_out).toBe(1);
    expect(view.joined_to).toEqual([{ slug: slugB, name: `Graph B ${suffix}`, edges: 1 }]);

    const top = (await graphTag(slugA, 5))!;
    expect(top.nodes).toHaveLength(5);
    expect(top.nodes[0]!.id).toBe(a[3]);
    expect(top.count).toBe(20);

    expect(await graphTag(`no-such-${suffix}`, 10)).toBeNull();
  });
});
