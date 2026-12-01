/**
 * The claim list and search narrowed to one label (at_label), against a real
 * database held to clearances: the review labels `r3-a` and `r3-b`, which do
 * not read each other.
 *
 * Each row says the label its node is filed at. Narrowed to a label, the list
 * and the search give only the nodes filed there; narrowed to a label the
 * reader does not read, they give nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { listClaims } from "../../src/services/claim-service.js";
import { hybridSearch } from "../../src/services/search-service.js";
import { A, B, asPerson, seedNode, tag, unwall, wall } from "./review-3-common.js";

const id: Record<string, string> = {};
const both = <T>(fn: () => Promise<T>) => asPerson([A, B, "public"], fn);
const onlyA = <T>(fn: () => Promise<T>) => asPerson([A, "public"], fn);

beforeAll(async () => {
  await wall();
  id.pub = await seedNode("public", "A node on the public graph");
  id.a = await seedNode(A, "A node filed at the first partner's label");
  id.b = await seedNode(B, "A node filed at the second partner's label");
}, 180_000);

afterAll(async () => {
  await unwall();
}, 180_000);

const ours = (rows: Array<{ id: string }>) => rows.map((r) => r.id).filter((x) => Object.values(id).includes(x)).sort();

describe("the claim list narrowed to a label", () => {
  it("gives each row its label, and every label the reader reads when not narrowed", async () => {
    const { results } = await both(() => listClaims({ limit: 200 }));
    expect(ours(results)).toEqual([id.pub!, id.a!, id.b!].sort());
    const labelOf = new Map(results.map((r) => [r.id, r.label]));
    expect(labelOf.get(id.a!)).toBe(A);
    expect(labelOf.get(id.b!)).toBe(B);
    expect(labelOf.get(id.pub!)).toBe("public");
  });

  it("gives only the nodes filed at the label named", async () => {
    expect(ours((await both(() => listClaims({ limit: 200, atLabel: A }))).results)).toEqual([id.a!]);
    expect(ours((await both(() => listClaims({ limit: 200, atLabel: "public" }))).results)).toEqual([id.pub!]);
  });

  it("gives nothing for a label the reader does not read", async () => {
    expect(ours((await onlyA(() => listClaims({ limit: 200, atLabel: B }))).results)).toEqual([]);
  });
});

describe("search narrowed to a label", () => {
  it("gives each hit its label, and only the hits filed at the label named", async () => {
    const all = await both(() => hybridSearch(tag, { limit: 50, minSimilarity: 0.99 }));
    expect(ours(all.results)).toEqual([id.pub!, id.a!, id.b!].sort());
    expect(all.results.find((r) => r.id === id.b)?.label).toBe(B);
    const atB = await both(() => hybridSearch(tag, { limit: 50, minSimilarity: 0.99, atLabel: B }));
    expect(ours(atB.results)).toEqual([id.b!]);
  });

  it("gives nothing for a label the reader does not read", async () => {
    const atB = await onlyA(() => hybridSearch(tag, { limit: 50, minSimilarity: 0.99, atLabel: B }));
    expect(ours(atB.results)).toEqual([]);
  });
});
