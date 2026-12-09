/**
 * The whole-graph map held to clearances (docs/graph-view.md): the review
 * labels `r3-a` and `r3-b`, which both read `public` and not each other.
 *
 * The joint layout is made from the public nodes alone, the label every
 * label holding nodes reads. A node at a partner's label is placed only
 * among the nodes its label reads, so its place says nothing of the other
 * partner's. A reader is given the places, tags and counts of what they
 * read and nothing else.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { layOutGraph, placeNewNodes } from "../../src/services/graph-layout-service.js";
import { graphLayout, graphTag, graphTags } from "../../src/services/graph-service.js";
import { A, B, asPerson, seedNode, system, tag, unwall, wall } from "./review-3-common.js";

const DIMS = 1536;
function near(axis: number, i: number): string {
  const v = new Array<number>(DIMS).fill(0);
  v[axis] = 1;
  v[(axis + 50 + i) % DIMS] = 0.15;
  return `[${v.join(",")}]`;
}

const pub: string[] = [];
let atA = "";
let atB = "";
const slug = `graph-labels-${tag}`;

async function node(label: string, vector: string): Promise<string> {
  const id = await seedNode(label, "A node on the map");
  await system(() => rawQuery(`UPDATE claims SET embedding = $2::vector WHERE id = $1`, [id, vector]));
  return id;
}

beforeAll(async () => {
  await wall();
  for (let i = 0; i < 12; i++) pub.push(await node("public", near(i < 6 ? 0 : 400, i)));
  atA = await node(A, near(0, 90));
  // B's node is nearest A's in meaning; A's place must not be made from it.
  atB = await node(B, near(0, 91));
  await system(async () => {
    const [t] = await rawQuery<{ id: string }>(
      `INSERT INTO tags (slug, name, description, sensitivity_label) VALUES ($1, 'Graph labels', 'dbtest', 'public') RETURNING id`,
      [slug]
    );
    for (const [id, label] of [[pub[0]!, "public"], [atA, A], [atB, B]] as const) {
      await rawQuery(
        `INSERT INTO taggings (tag_id, subject_kind, subject_id, source, sensitivity_label) VALUES ($1, 'claim', $2, 'operator', $3)`,
        [t!.id, id, label]
      );
    }
  });
}, 180_000);

afterAll(async () => {
  await unwall();
}, 180_000);

describe("the map's places at labels", () => {
  it("lays out the public nodes jointly and places each partner's node among what its label reads", async () => {
    await layOutGraph({ epochs: 40 });
    while ((await placeNewNodes()) > 0) {
      // Place everything waiting.
    }
    const rows = await system(() =>
      rawQuery<{ node_id: string; placed_by: string; sensitivity_label: string }>(
        `SELECT node_id, placed_by, sensitivity_label FROM graph_positions WHERE node_id = ANY ($1::uuid[])`,
        [[...pub, atA, atB]]
      )
    );
    const by = new Map(rows.map((r) => [r.node_id, r]));
    for (const id of pub) expect(by.get(id)).toMatchObject({ placed_by: "layout", sensitivity_label: "public" });
    expect(by.get(atA)).toMatchObject({ placed_by: "neighbours", sensitivity_label: A });
    expect(by.get(atB)).toMatchObject({ placed_by: "neighbours", sensitivity_label: B });
  });

  it("gives a reader the places of what they read and nothing else", async () => {
    const onlyA = await asPerson([A, "public"], () => graphLayout());
    expect(onlyA.nodes.id).toContain(atA);
    expect(onlyA.nodes.id).toContain(pub[0]);
    expect(onlyA.nodes.id).not.toContain(atB);
    const both = await asPerson([A, B, "public"], () => graphLayout());
    expect(both.nodes.id).toEqual(expect.arrayContaining([atA, atB]));
  });

  it("counts a tag's nodes at read time, from what the reader reads", async () => {
    const onlyA = await asPerson([A, "public"], () => graphTags());
    expect(onlyA.tags.find((t) => t.slug === slug)?.count).toBe(2);
    const both = await asPerson([A, B, "public"], () => graphTags());
    expect(both.tags.find((t) => t.slug === slug)?.count).toBe(3);
    const publicOnly = await asPerson(["public"], () => graphTag(slug, 50));
    expect(publicOnly?.count).toBe(1);
    expect(publicOnly?.nodes.map((n) => n.id)).toEqual([pub[0]]);
  });
});
