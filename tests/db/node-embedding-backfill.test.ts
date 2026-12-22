/**
 * What the graph does with rows written while the embedder was down, against
 * real Postgres: they are given a vector afterwards, and until then a search
 * in words says that it is one. The embedder is a stub.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => new Array(1536).fill(0.01)),
}));

import { rawQuery } from "../../src/db/client.js";
import { withSystemClearance } from "../../src/db/clearance.js";
import { currentLabel } from "../../src/llm/usage-context.js";
import { generateEmbedding } from "../../src/services/embedding-service.js";
import { executeGraphReadTool } from "../../src/llm/tools/graph-read-tools.js";
import { backfillMissingEmbeddings } from "../../src/services/node-embedding-service.js";
import { hybridSearch } from "../../src/services/search-service.js";
import { seedClaim } from "./helpers.js";

const embed = vi.mocked(generateEmbedding);
const outOfCredits = () => Object.assign(new Error("429 You have no credits remaining."), { status: 429 });
const pass = (limit = 10_000) => withSystemClearance("a test of the backfill", () => backfillMissingEmbeddings(limit));
const hasVector = async (table: string, id: string) =>
  (await rawQuery<{ has: boolean }>(`SELECT embedding IS NOT NULL AS has FROM ${table} WHERE id = $1`, [id]))[0]!.has;

beforeEach(async () => {
  await pass();
  embed.mockClear();
});

describe("the backfill", () => {
  it("gives a claim, an artifact, a tag, a finding and a request the vector of the words each is found by", async () => {
    const claim = await seedClaim("no-vector");
    const list = await seedClaim("no-vector-list");
    await rawQuery(`UPDATE claims SET kind = 'artifact' WHERE id = $1`, [list]);
    await rawQuery(
      `INSERT INTO artifact_specs (claim_id, subtype, statement, purpose, inclusion, created_by) VALUES ($1, 'list', 'The spec.', 'to test', 'anything', 'steward')`,
      [list]
    );
    const slug = `t-${randomUUID()}`;
    const [tag] = await rawQuery<{ id: string }>(
      `INSERT INTO tags (slug, name, description) VALUES ($1, $1, 'About tests.') RETURNING id`,
      [slug]
    );
    const [finding] = await rawQuery<{ id: string }>(
      `INSERT INTO agent_findings (headline, account, claim_id, importance, agent) VALUES ('A headline', 'An account', $1, 3, 'steward') RETURNING id`,
      [claim]
    );
    await pass();
    const said = embed.mock.calls.map(([text]) => text);
    expect(said).toContain((await rawQuery<{ text: string }>(`SELECT text FROM claims WHERE id = $1`, [claim]))[0]!.text);
    expect(said.find((t) => t.includes("The spec."))).toMatch(/For: to test\nIncludes: anything$/);
    expect(said).toContain(`${slug}: About tests.`);
    expect(said).toContain("A headline\n\nAn account");
    expect(await hasVector("claims", claim)).toBe(true);
    expect(await hasVector("claims", list)).toBe(true);
    expect(await hasVector("tags", tag!.id)).toBe(true);
    expect(await hasVector("agent_findings", finding!.id)).toBe(true);
    expect(await pass()).toEqual({ pending: 0, embedded: 0, failed: 0 });
  });

  it("works at the row's own label, stays inside the batch, and leaves merged nodes and archived ones", async () => {
    const [survivor, merged, archived] = [await seedClaim("survivor"), await seedClaim("merged"), await seedClaim("archived")];
    await rawQuery(`UPDATE claims SET merged_into = $2 WHERE id = $1`, [merged, survivor]);
    await rawQuery(`UPDATE claims SET state = 'archived' WHERE id = $1`, [archived]);
    await seedClaim("one-more");
    const labels: string[] = [];
    embed.mockImplementation(async () => {
      labels.push(currentLabel());
      return new Array(1536).fill(0.01);
    });
    expect(await pass(1)).toMatchObject({ pending: 1, embedded: 1 });
    expect(await pass()).toMatchObject({ pending: 1, embedded: 1 });
    expect(labels).toEqual(["public", "public"]);
    expect(await hasVector("claims", merged)).toBe(false);
    expect(await hasVector("claims", archived)).toBe(false);
  });

  it("stops at a platform fault, and does not write a vector over words that changed meanwhile", async () => {
    const claim = await seedClaim("a");
    await seedClaim("b");
    embed.mockRejectedValueOnce(outOfCredits());
    expect(await pass()).toEqual({ pending: 2, embedded: 0, failed: 1 });
    expect(embed).toHaveBeenCalledTimes(1);

    embed.mockImplementation(async () => {
      await rawQuery(`UPDATE claims SET text = text || ' (reworded)' WHERE id = $1 AND text NOT LIKE '%(reworded)'`, [claim]);
      return new Array(1536).fill(0.01);
    });
    await pass();
    expect(await hasVector("claims", claim)).toBe(false);
    await pass();
    expect(await hasVector("claims", claim)).toBe(true);
  });
});

describe("a search while the embedder is down", () => {
  it("finds a sentence by any of its words, every word first, and says what it is", async () => {
    const [x, y, z] = ["x", "y", "z"].map((l) => `${l}${randomUUID().replace(/-/g, "")}`) as [string, string, string];
    const insert = async (text: string) =>
      (await rawQuery<{ id: string }>(`INSERT INTO claims (text) VALUES ($1) RETURNING id`, [text]))[0]!.id;
    const both = await insert(`The ${x} outlasts the self-improving ${y}.`);
    const one = await insert(`The ${x} ${x} ${x} is rare.`);
    embed.mockRejectedValue(outOfCredits());
    try {
      const { results, note } = await hybridSearch(`the ${x} and the self-improving ${y}`, { limit: 5 });
      expect(results[0]!.id).toBe(both);
      expect(results.map((r) => r.id)).toContain(one);
      expect(note).toContain("do not show that the graph lacks one");
      expect((await hybridSearch(z)).results).toEqual([]);
      expect((await hybridSearch("the and of")).results).toEqual([]);

      const read = JSON.parse((await executeGraphReadTool("search_claims", { query: z }))!);
      expect(read).toMatchObject({ count: 0, note });
    } finally {
      embed.mockImplementation(async () => new Array(1536).fill(0.01));
    }
  });
});
