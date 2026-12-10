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
import { graphEdges, graphLabels, graphLayout, graphTag, graphTags } from "../../src/services/graph-service.js";
import { buildApp } from "../../src/server/app.js";
import { A, B, C, asPerson, seedNode, system, tag, unwall, version, wall } from "./review-3-common.js";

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
let atC = "";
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
  // C reads A: reading at C draws A's node too, below it.
  atC = await node(C, near(0, 92));
  // pub[1] is judged at public and again, differently, at A; pub[2] at
  // public alone. C judges pub[1] too, as a label above A.
  await version(pub[1]!, "public", "verified", "Public's verdict.");
  await version(pub[1]!, A, "refuted", "A's verdict.");
  await version(pub[1]!, C, "unknown", "C's verdict.");
  await version(pub[2]!, "public", "supported", "Public's verdict.");
  await version(atA, A, "supported", "A's own node.");
  await system(async () => {
    const [t] = await rawQuery<{ id: string }>(
      `INSERT INTO tags (slug, name, description, sensitivity_label) VALUES ($1, 'Graph labels', 'dbtest', 'public') RETURNING id`,
      [slug]
    );
    for (const [id, label] of [[pub[0]!, "public"], [atA, A], [atB, B], [atC, C]] as const) {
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

describe("the map read at one label (?at=)", () => {
  const reader = [A, C, "public"];
  const of = (layout: Awaited<ReturnType<typeof graphLayout>>, id: string) => {
    const i = layout.nodes.id.indexOf(id);
    return i < 0
      ? null
      : { status: layout.nodes.status[i], layer: layout.nodes.layer?.[i], below: layout.nodes.below?.[i] };
  };

  it("offers the labels holding nodes the reader reads", async () => {
    const names = (await asPerson(reader, () => graphLabels())).map((l) => l.name);
    expect(names).toEqual(expect.arrayContaining([A, C, "public"]));
    expect(names).not.toContain(B);
  });

  it("draws what the label reads, its own nodes, and the nodes below it judges with the verdict beneath", async () => {
    const atLabelA = await asPerson(reader, () => graphLayout(A));
    expect(atLabelA.at).toBe(A);
    // C reads A, but A does not read C: C's node is not drawn at A.
    expect(atLabelA.nodes.id).not.toContain(atC);
    expect(atLabelA.nodes.id).not.toContain(atB);
    expect(of(atLabelA, atA)).toEqual({ status: "supported", layer: "own", below: null });
    // A's verdict stands at A, not C's above it, though the reader reads C.
    expect(of(atLabelA, pub[1]!)).toEqual({ status: "refuted", layer: "judged", below: "verified" });
    expect(of(atLabelA, pub[2]!)).toEqual({ status: "supported", layer: null, below: null });
    expect(of(atLabelA, pub[3]!)).toEqual({ status: null, layer: null, below: null });

    // At C, C's verdict stands and A's is what lies beneath it.
    const atLabelC = await asPerson(reader, () => graphLayout(C));
    expect(of(atLabelC, atC)?.layer).toBe("own");
    expect(of(atLabelC, atA)).toEqual({ status: "supported", layer: null, below: null });
    expect(of(atLabelC, pub[1]!)).toEqual({ status: "unknown", layer: "judged", below: "refuted" });

    // Read of everything, the reader's own clearance decides and nothing is marked.
    const all = await asPerson(reader, () => graphLayout());
    expect(all.at).toBeNull();
    expect(all.nodes.layer).toBeUndefined();
    expect(all.nodes.id).toEqual(expect.arrayContaining([atA, atC]));
  });

  it("counts each tag's nodes as the label reads them, and how many are its own", async () => {
    const tags = await asPerson(reader, () => graphTags(A));
    expect(tags.tags.find((t) => t.slug === slug)).toMatchObject({ count: 2, own: 1 });
    const view = await asPerson(reader, () => graphTag(slug, 50, A));
    expect(view?.at).toBe(A);
    expect(view?.own).toBe(1);
    expect(view?.nodes.map((n) => n.id).sort()).toEqual([pub[0]!, atA].sort());
    expect(view?.nodes.find((n) => n.id === atA)?.layer).toBe("own");
    const edges = await asPerson(reader, () => graphEdges(A));
    expect(Array.isArray(edges.parent)).toBe(true);
  });

  it("refuses over HTTP a label that holds no node the reader reads", async () => {
    const app = await buildApp();
    try {
      const unknown = await app.inject({ method: "GET", url: "/graph/layout?at=no-such-label" });
      expect(unknown.statusCode).toBe(404);
      const publicAt = await app.inject({ method: "GET", url: "/graph/tags?at=public" });
      expect(publicAt.statusCode, publicAt.body).toBe(200);
      const layout = await app.inject({ method: "GET", url: "/graph/layout?at=public" });
      expect(layout.json()).toMatchObject({ at: "public" });
      expect(layout.json().labels.map((l: { name: string }) => l.name)).toContain("public");
    } finally {
      await app.close();
    }
  });
});
