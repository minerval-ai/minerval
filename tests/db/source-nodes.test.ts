/**
 * What the graph holds from one document (get_source_nodes,
 * GET /sources/:source_id/nodes): the nodes it states, most-stated first and
 * paged, each with its judgment and passages and how each passage was read;
 * and the nodes drawn from it without its stating them.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";

import { rawQuery } from "../../src/db/client.js";
import { getOrCreateSource } from "../../src/services/source-service.js";
import { getSourceNodes, sourceIdForUrl } from "../../src/services/source-nodes-service.js";
import { executeSourceReadTool } from "../../src/llm/tools/source-read-tools.js";

async function claim(text: string, status?: string) {
  const [c] = await rawQuery<{ id: string }>(`INSERT INTO claims (text) VALUES ($1) RETURNING id`, [
    `${text} (${randomUUID().slice(0, 6)})`,
  ]);
  if (status) {
    await rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace) VALUES ($1, $2, 0.8, 'dbtest')`,
      [c!.id, status]
    );
  }
  return c!.id;
}

async function instance(claimId: string, sourceId: string, text: string) {
  const [i] = await rawQuery<{ id: string }>(
    `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance) VALUES ($1, $2, $3, 'affirms') RETURNING id`,
    [claimId, sourceId, text]
  );
  return i!.id;
}

describe("getSourceNodes", () => {
  it("lists the stated nodes most-stated first, with judgments, passages and readings, and pages them", async () => {
    const url = `https://example.org/${randomUUID()}`;
    const source = await getOrCreateSource({ url, title: "A report" });
    const often = await claim("Wages rose faster than prices in 2025", "supported");
    const once = await claim("Rents doubled in the capital");
    const first = await instance(often, source.id, "wages outpaced inflation");
    await instance(often, source.id, "pay rose faster than prices");
    await instance(once, source.id, "rents have doubled");
    await rawQuery(
      `INSERT INTO claim_instance_readings (instance_id, support, note) VALUES ($1, 'supports', 'the table on page 3')`,
      [first]
    );

    const all = await getSourceNodes(source.id, {});
    expect(all!.source.id).toBe(source.id);
    expect(all!.stated.total).toBe(2);
    expect(all!.stated.nodes.map((n) => n.id)).toEqual([often, once]);
    const top = all!.stated.nodes[0]!;
    expect(top.judgment.status).toBe("supported");
    expect(top.page_url).toContain(`/claims/${often}`);
    expect(top.passages).toHaveLength(2);
    expect(top.passages.find((p) => p.instance_id === first)!.reading).toMatchObject({
      support: "supports",
      note: "the table on page 3",
    });
    expect(all!.stated.nodes[1]!.judgment.status).toBeNull();

    const second = await getSourceNodes(source.id, { limit: 1, offset: 1 });
    expect(second!.stated).toMatchObject({ total: 2, offset: 1, limit: 1 });
    expect(second!.stated.nodes.map((n) => n.id)).toEqual([once]);
    const past = await getSourceNodes(source.id, { limit: 1, offset: 5 });
    expect(past!.stated).toMatchObject({ total: 2, nodes: [] });
  });

  it("lists a node drawn from the document without its stating it, and finds the source by url", async () => {
    const url = `https://example.org/${randomUUID()}`;
    const source = await getOrCreateSource({ url, title: "The original study" });
    const other = await getOrCreateSource({ url: `https://example.org/${randomUUID()}`, title: "A news story" });
    const drawn = await claim("Night shifts raise heart disease risk", "doubtful");
    const citing = await instance(drawn, other.id, "a study found night shifts harm the heart");
    await rawQuery(
      `INSERT INTO claim_provenance_edges (from_instance_id, to_source_id, relation_type, evidence, reasoning)
       VALUES ($1, $2, 'cites', 'per the study', 'names it')`,
      [citing, source.id]
    );

    expect(await sourceIdForUrl(url)).toBe(source.id);
    const held = await getSourceNodes(source.id, {});
    expect(held!.stated.total).toBe(0);
    expect(held!.drawn_on.nodes.map((n) => n.id)).toEqual([drawn]);
    expect(held!.drawn_on.nodes[0]!.judgment.status).toBe("doubtful");

    const viaTool = JSON.parse((await executeSourceReadTool("get_source_nodes", { url }))!);
    expect(viaTool.drawn_on.total).toBe(1);
  });

  it("returns null for an unknown source, and the tool refuses it", async () => {
    expect(await getSourceNodes(randomUUID(), {})).toBeNull();
    expect(await getSourceNodes("not-a-uuid", {})).toBeNull();
    const out = JSON.parse((await executeSourceReadTool("get_source_nodes", { source_id: randomUUID() }))!);
    expect(out.success).toBe(false);
    expect(await executeSourceReadTool("get_claim", {})).toBeNull();
  });
});
