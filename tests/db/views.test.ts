/**
 * Views (constitution §II.6, #1807) against a real database: minted with a
 * specification and the schema their proposer gave, written and kept by their
 * Steward's tools, and read by a program at the version it was built for.
 * The Matcher is the only thing faked.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import Ajv2020Module from "ajv/dist/2020.js";

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";
import { getArtifactDetail } from "../../src/services/safety-case-service.js";
import { getViewContent, getViewSchema, viewOutlines } from "../../src/services/view-service.js";
import { executeViewTool } from "../../src/llm/tools/view-tools.js";
import { proposedArtifactSchema } from "../../src/schemas/kinds.js";
import type { Json } from "../../src/schemas/view-schema.js";

const Ajv2020 = (Ajv2020Module as unknown as { default: typeof Ajv2020Module }).default ?? Ajv2020Module;
const matches = (schema: unknown, data: unknown) => new Ajv2020({ strict: false }).validate(schema as object, data);

const SCHEMA = {
  type: "object",
  additionalProperties: {
    type: "object",
    required: ["status", "finding"],
    additionalProperties: false,
    properties: {
      status: { enum: ["filed", "enacted", "none"] },
      finding: { anyOf: [{ "x-minerval-node": "claim" }, { type: "null" }] },
    },
  },
};

async function claimSaying(text: string): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(`INSERT INTO claims (text) VALUES ($1) RETURNING id`, [text]);
  return row!.id;
}

async function mintView(schema: unknown = SCHEMA): Promise<string> {
  const { id } = await mintArtifact({
    title: "Rent control bills by state",
    statement: "For a site's map: where each state's rent control bill stands",
    proposed: proposedArtifactSchema.parse({ subtype: "view", ...(schema ? { parts: { json_schema: schema } } : {}) }),
    createdBy: "test",
    pipelineEpoch: "test",
  });
  return id;
}
const write = async (claimId: string, input: Record<string, unknown>) =>
  JSON.parse((await executeViewTool("write_view", { reasoning: "as the evidence has it", ...input }, { claimId }))!) as {
    success: boolean; message: string; schema_version?: number; revision?: number;
  };
const drawsOn = async (id: string) =>
  (
    await rawQuery<{ child: string }>(
      `SELECT child_claim_id::text AS child FROM claim_relationships WHERE parent_claim_id = $1 AND relation_type = 'draws_on' ORDER BY 1`,
      [id]
    )
  ).map((r) => r.child);
const judge = (id: string, status: string, credence: number) =>
  rawQuery(
    `INSERT INTO assessments (claim_id, status, confidence, claim_credence, reasoning_trace, is_current) VALUES ($1, $2, 0.9, $3, 'r', true)`,
    [id, status, credence]
  );

describe("a view", () => {
  it("starts with the schema it was proposed with and no content", async () => {
    const id = await mintView();
    const { view, list } = await getArtifactDetail(id);
    expect(list).toBeNull();
    expect(view).toMatchObject({ schema_version: 1, schema: SCHEMA, data: null, revision: 0, fidelity: null, stale: null });
    expect(view!.spec!.statement).toMatch(/For a site's map/);
    expect(await getViewContent(id)).toMatchObject({ schema_version: 1, data: null, revision: 0, superseded: null });
    // Nothing yet to judge but the specification.
    const early = JSON.parse((await executeViewTool("update_artifact_assessment", { fidelity: "faithful", assessment: "a", reasoning_trace: "r" }, { claimId: id }))!);
    expect(early).toMatchObject({ success: false });
  });

  it("holds only content that matches, and serves each node with its judgment as it then stands", async () => {
    const id = await mintView();
    const claim = await claimSaying("California enacted a statewide rent cap");
    await judge(claim, "supported", 0.8);
    const refused = await write(id, { content: { CA: { status: "pending", finding: { $node: claim } }, OR: { status: "none" } } });
    expect(refused.success).toBe(false);
    expect(refused.message).toMatch(/\/CA\/status: is not one of/);
    expect(refused.message).toMatch(/\/OR: lacks "finding"/);
    expect((await getViewContent(id))!.revision).toBe(0);

    expect(await write(id, { content: { CA: { status: "enacted", finding: { $node: claim } } } })).toMatchObject({ success: true, schema_version: 1, revision: 1 });
    expect(await drawsOn(id)).toEqual([claim]);
    const read = (await getViewContent(id))!;
    expect(read.data).toMatchObject({
      CA: { status: "enacted", finding: { id: claim, kind: "claim", text: "California enacted a statewide rent cap", status: "supported", credence: 0.8, state: "active", resolved_from: null } },
    });
    expect(matches(await getViewSchema(id), read.data)).toBe(true);

    // The judgment moves; the content is not written again, and says so.
    await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1`, [claim]);
    await judge(claim, "contradicted", 0.03);
    const later = (await getViewContent(id))!;
    expect((later.data as Record<string, { finding: { status: string } }>).CA!.finding.status).toBe("contradicted");
    expect(matches(await getViewSchema(id), later.data)).toBe(true);

    expect(await write(id, { edits: [{ path: "/OR", value: { status: "none", finding: null } }, { path: "/CA/finding", value: null }] })).toMatchObject({ success: true, revision: 2 });
    expect(await drawsOn(id)).toEqual([]);
  });

  it("refuses a node the graph does not hold as active, itself, and one where the schema marks no place", async () => {
    const id = await mintView({ type: "object", properties: { who: { "x-minerval-node": true }, note: {} } });
    const gone = await claimSaying("A retired claim");
    await rawQuery(`UPDATE claims SET state = 'deprecated' WHERE id = $1`, [gone]);
    expect((await write(id, { content: { who: { $node: gone } } })).message).toMatch(/does not hold as active/);
    expect((await write(id, { content: { who: { $node: "00000000-0000-4000-8000-000000000000" } } })).message).toMatch(/does not hold as active/);
    expect((await write(id, { content: { who: { $node: id } } })).message).toMatch(/does not present itself/);
    const claim = await claimSaying("A claim");
    expect((await write(id, { content: { note: { $node: claim } } })).message).toMatch(/marks no place/);
  });

  it("goes on serving a node that was merged, as the one it was merged into", async () => {
    const id = await mintView({ "x-minerval-node": true });
    const [absorbed, survivor] = [await claimSaying("X is so"), await claimSaying("X is not so")];
    await judge(survivor, "verified", 0.99);
    expect(await write(id, { content: { $node: absorbed } })).toMatchObject({ success: true });
    await rawQuery(`UPDATE claims SET state = 'merged', merged_into = $2 WHERE id = $1`, [absorbed, survivor]);
    const read = (await getViewContent(id))!;
    expect(read.data).toMatchObject({ id: survivor, text: "X is not so", status: "verified", resolved_from: { id: absorbed } });
    expect(matches(await getViewSchema(id), read.data)).toBe(true);
  });

  it("moves to a new schema without leaving a program built on the old one", async () => {
    const id = await mintView();
    const claim = await claimSaying("New York's bill is filed");
    await judge(claim, "supported", 0.7);
    await write(id, { content: { NY: { status: "filed", finding: { $node: claim } } } });

    const wider = structuredClone(SCHEMA);
    wider.additionalProperties.properties.status.enum.push("unclear");
    const required = structuredClone(wider);
    required.additionalProperties.required.push("since");
    (required.additionalProperties.properties as Record<string, unknown>).since = { type: "string", format: "date" };

    expect((await write(id, { json_schema: wider })).message).toMatch(/needs schema_reason/);
    // The content as it stands has to match, or other content has to come with it.
    const unmatched = await write(id, { json_schema: required, schema_reason: "a bill's date matters" });
    expect(unmatched).toMatchObject({ success: false });
    expect(unmatched.message).toMatch(/as it stands does not match/);
    expect((await getViewContent(id))!.schema_version).toBe(1);

    expect(await write(id, { json_schema: wider, schema_reason: "Two bills' standing cannot be told." })).toMatchObject({ success: true, schema_version: 2, revision: 1 });
    // The same schema again, its keys in another order, is no new version.
    const { type, additionalProperties } = wider;
    expect(await write(id, { json_schema: { additionalProperties, type }, content: { NY: { status: "unclear", finding: { $node: claim } } } })).toMatchObject({
      success: true, schema_version: 2, revision: 2,
    });
    await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1`, [claim]);
    await judge(claim, "doubtful", 0.2);

    const old = (await getViewContent(id, 1))!;
    expect(old).toMatchObject({
      schema_version: 1, fidelity: null,
      superseded: { by_version: 2, current_version: 2, reason: "Two bills' standing cannot be told." },
      // As it stood when it was replaced: both what it said and what the graph then held.
      data: { NY: { status: "filed", finding: { id: claim, status: "supported", credence: 0.7 } } },
    });
    expect(matches(await getViewSchema(id, 1), old.data)).toBe(true);
    const now = (await getViewContent(id))!;
    expect(now).toMatchObject({ schema_version: 2, superseded: null, data: { NY: { status: "unclear", finding: { status: "doubtful" } } } });
    expect(await getViewContent(id, 3)).toBeNull();
    const { view } = await getArtifactDetail(id);
    expect(view!.versions.map((v) => [v.version, v.superseded_at === null])).toEqual([[2, true], [1, false]]);
    expect((await viewOutlines([id])).get(id)).toMatch(/\*\.finding: claim/);
  });

  it("with no schema proposed takes its Steward's, and keeps its specification's words", async () => {
    const id = await mintView(null);
    expect(await getViewContent(id)).toBeNull();
    expect((await write(id, { content: [] })).message).toMatch(/no schema yet/);
    expect(await write(id, { json_schema: { type: "array", items: { type: "string" } }, content: ["a"] })).toMatchObject({ success: true, schema_version: 1, revision: 1 });
    const said = JSON.parse((await executeViewTool("restate_view_spec", { statement: "Clearer words", reasoning: "were vague" }, { claimId: id }))!);
    expect(said).toMatchObject({ success: true });
    expect((await getArtifactDetail(id)).view).toMatchObject({ spec: { statement: "Clearer words" }, data: ["a"] });
  });

  it("is judged for fidelity, which its readers are given", async () => {
    const id = await mintView({ type: "array" });
    await write(id, { content: [] });
    const judged = JSON.parse(
      (await executeViewTool("update_artifact_assessment", { fidelity: "faithful", assessment: "Complete.", reasoning_trace: "Read each." }, { claimId: id }))!
    );
    expect(judged).toMatchObject({ success: true });
    expect(await getViewContent(id)).toMatchObject({ fidelity: "faithful", stale: false });
  });
});

describe("over HTTP", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    const { buildApp } = await import("../../src/server/app.js");
    app = await buildApp();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it("serves the content and its schema alone, at a version, and 404s for any other node", async () => {
    const id = await mintView({ type: "array", items: { "x-minerval-node": true } });
    const claim = await claimSaying("A claim a site shows");
    await write(id, { content: [{ $node: claim }] });
    const view = await app.inject({ url: `/claims/${id}/view?version=1` });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ id, schema_version: 1, data: [{ id: claim, text: "A claim a site shows" }] });
    const schema = await app.inject({ url: `/claims/${id}/view/schema` });
    expect(schema.statusCode).toBe(200);
    expect(schema.headers["content-type"]).toMatch(/schema\+json/);
    expect(matches(schema.json(), view.json().data as Json)).toBe(true);
    expect((await app.inject({ url: `/claims/${id}/view?version=2` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/claims/${id}/view?version=0` })).statusCode).toBe(400);
    expect((await app.inject({ url: `/claims/${claim}/view` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/claims/${claim}/view/schema` })).statusCode).toBe(404);
    const node = await app.inject({ url: `/claims/${id}` });
    expect(node.json()).toMatchObject({ view: { schema_version: 1, data: [{ id: claim }] } });
  });
});
