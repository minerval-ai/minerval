/**
 * A private graph as a file, and the file loaded as rows at another label
 * (docs/private-graphs.md, "Taking a graph elsewhere"), against the real app
 * started with PRIVATE_GRAPHS on, the real tables and the database's own
 * enforcement.
 *
 *  - An administrator of a graph downloads its own rows: the mirror's row
 *    format, signed with the feed's key, with nothing of the public graph
 *    and nothing of anyone else's graph in it. Nobody else can.
 *  - The loader writes the rows at the label named for each label of the
 *    file, as the deployment's own, with the ids they had, their pointers to
 *    public rows and to each other intact.
 *  - A file that was altered, is signed with a key nobody here trusts,
 *    names an open label, or holds a row that is already here writes
 *    nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVICE_KEY = "private-graphs-export-web-tier-key";

vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { generateKeyPairSync } = require("node:crypto") as typeof import("node:crypto");
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_open_export`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "private-graphs-export-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  process.env.MIRROR_SIGNING_KEY = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  delete process.env.MIRROR_PUBLISH;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { GraphExportError, fileLines, loadGraphExport, type GraphExportEnd, type GraphExportHeader } from "../../src/services/graph-export-service.js";
import { parsePublicKey } from "../../src/services/mirror-batch.js";
import { EMBEDDING_DIMENSIONS } from "../../src/services/embedding-model.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string): Promise<Person> {
  const externalId = `oidc:${name}-${randomUUID()}`;
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

function as(person: Person, request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

const vec = (axis: number) => `[${Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === axis ? 1 : 0)).join(",")}]`;
const tag = randomUUID().slice(0, 8);

async function* linesOf(text: string): AsyncGenerator<string> {
  for (const line of text.split("\n")) yield line;
}

async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (err) {
    if (err instanceof GraphExportError) return err.code;
    throw err;
  }
  return "loaded";
}

let alice: Person;
let bob: Person;
let aliceGraph: string;
let aliceBase: string;
let bobBase: string;
const id = { everyone: "", kept: "", merged: "", edge: "", source: "", instance: "", assessment: "", bobs: "" };
let file = "";

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  alice = await signIn("export-alice");
  bob = await signIn("export-bob");
  const hers = await as(alice, { method: "POST", url: "/private-graphs", payload: {} });
  expect(hers.statusCode, hers.body).toBe(201);
  aliceGraph = hers.json().graph.id;
  aliceBase = hers.json().graph.base_label;
  const his = await as(bob, { method: "POST", url: "/private-graphs", payload: {} });
  expect(his.statusCode, his.body).toBe(201);
  bobBase = his.json().graph.base_label;

  await system(async () => {
    const claim = async (words: string, label: string, axis: number | null) =>
      (
        await rawQuery<{ id: string }>(
          `INSERT INTO claims (text, steward_state, decomposition_status, tagged_at, embedding, sensitivity_label)
           VALUES ($1, 'done', 'complete', now(), $2, $3) RETURNING id`,
          [`${words} (${tag})`, axis === null ? null : vec(axis), label]
        )
      )[0]!.id;
    id.everyone = await claim("Ferries on the northern route run late in winter", "public", 1);
    id.kept = await claim("Our depot's ferries ran late on nine days in January", aliceBase, 2);
    id.merged = await claim("The depot's ferries were late nine times in January", aliceBase, null);
    id.bobs = await claim("Something of Bob's own", bobBase, 3);
    await rawQuery(`UPDATE claims SET merged_into = $2 WHERE id = $1`, [id.merged, id.kept]);
    id.edge = (
      await rawQuery<{ id: string }>(
        `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, reasoning, sensitivity_label) VALUES ($1, $2, 'db test', $3) RETURNING id`,
        [id.everyone, id.kept, aliceBase]
      )
    )[0]!.id;
    id.source = (
      await rawQuery<{ id: string }>(
        `INSERT INTO sources (url, title, sensitivity_label) VALUES ($1, 'The depot log', $2) RETURNING id`,
        [`https://intranet.example/${tag}/depot-log`, aliceBase]
      )
    )[0]!.id;
    id.instance = (
      await rawQuery<{ id: string }>(
        `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance, sensitivity_label)
         VALUES ($1, $2, 'Late: nine days.', 'affirms', $3) RETURNING id`,
        [id.kept, id.source, aliceBase]
      )
    )[0]!.id;
    id.assessment = (
      await rawQuery<{ id: string }>(
        `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current, sensitivity_label)
         VALUES ($1, 'supported', 0.9, 'The log says so.', true, $2) RETURNING id`,
        [id.kept, aliceBase]
      )
    )[0]!.id;
  });
});

async function removeGraphRows(labels: string[]): Promise<void> {
  await system(async () => {
    for (const table of ["judgment_inputs", "assessments", "claim_instances", "claim_relationships", "sources"]) {
      await rawQuery(`DELETE FROM ${table} WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    }
    await rawQuery(`UPDATE claims SET merged_into = NULL WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM claims WHERE sensitivity_label = ANY($1::text[])`, [labels]);
  });
}

afterAll(async () => {
  await app?.close();
  const labels = (await system(() => rawQuery<{ name: string }>(`SELECT name FROM labels WHERE graph_id IS NOT NULL`))).map((l) => l.name);
  await removeGraphRows(labels);
  await system(async () => {
    await rawQuery(`DELETE FROM claims WHERE id = $1`, [id.everyone]);
    await rawQuery(`DELETE FROM administrative_events WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM provider_clearances WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM label_reads WHERE label = ANY($1::text[])`, [labels]);
    await rawQuery(`UPDATE private_graphs SET base_label = NULL`);
    await rawQuery(`DELETE FROM gate_settings WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM gates WHERE sensitivity_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM redaction_policies WHERE from_label = ANY($1::text[])`, [labels]);
    await rawQuery(`DELETE FROM labels WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM parties WHERE graph_id IS NOT NULL`);
    await rawQuery(`DELETE FROM private_graphs`);
  });
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("a private graph as a file", () => {
  let header: GraphExportHeader;
  let end: GraphExportEnd;
  let rows: Map<string, Array<Record<string, unknown>>>;

  it("is downloaded by the graph's administrator, and by nobody else", async () => {
    expect((await as(bob, { url: `/private-graphs/${aliceGraph}/export` })).statusCode).toBe(404);
    const res = await as(alice, { url: `/private-graphs/${aliceGraph}/export` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["content-type"]).toContain("application/x-ndjson");
    expect(res.headers["content-disposition"]).toContain("attachment");
    file = res.body;
    const lines = file.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    header = lines[0] as unknown as GraphExportHeader;
    end = lines.at(-1) as unknown as GraphExportEnd;
    rows = new Map();
    for (const line of lines.slice(1, -1)) {
      const list = rows.get(line.table as string) ?? [];
      list.push(...(line.rows as Array<Record<string, unknown>>));
      rows.set(line.table as string, list);
    }
  });

  it("names its labels as the graph's people do, and says what it was written in", () => {
    expect(header.format).toBe("minerval-graph-export/1");
    expect(header.graph.owner).toMatchObject({ kind: "person", display_name: "export-alice" });
    expect(header.labels.map((l) => l.name)).toEqual(["base"]);
    expect(header.labels_not_included).toEqual([]);
    expect(header.embedding.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(header.key_id).toBeTruthy();
    expect(end.signature).toBeTruthy();
  });

  it("holds the graph's own rows and nothing of the public graph or of another graph", () => {
    const ids = (table: string) => (rows.get(table) ?? []).map((r) => r.id);
    expect(new Set(ids("claims"))).toEqual(new Set([id.kept, id.merged]));
    expect(ids("claim_relationships")).toEqual([id.edge]);
    expect(ids("sources")).toEqual([id.source]);
    expect(ids("claim_instances")).toEqual([id.instance]);
    expect(ids("assessments")).toEqual([id.assessment]);
    expect(end.rows).toMatchObject({ claims: 2, claim_relationships: 1, sources: 1, claim_instances: 1, assessments: 1 });
    expect(file).not.toContain(id.bobs);
    expect(file).not.toContain("northern route");
    expect(file).not.toContain(aliceBase);
    for (const row of [...rows.values()].flat()) expect(row.sensitivity_label).toBe("base");
    // The edge still names the public node it hangs from, by the id the public graph gave it.
    expect(rows.get("claim_relationships")![0]!.parent_claim_id).toBe(id.everyone);
  });
});

describe("the file loaded at another label", () => {
  const load = (text: string, options: Partial<Parameters<typeof loadGraphExport>[1]> = {}) => {
    const header = JSON.parse(text.split("\n")[0]!) as GraphExportHeader;
    return loadGraphExport(linesOf(text), { labels: { base: bobBase }, trusted: [parsePublicKey(header.public_key!)], ...options });
  };
  const here = async () =>
    system(() =>
      rawQuery<{ id: string; label: string; origin: string; merged_into: string | null; steward_state: string; embedded: boolean }>(
        `SELECT id, sensitivity_label AS label, origin, merged_into, steward_state, embedding IS NOT NULL AS embedded
           FROM claims WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[id.kept, id.merged]]
      )
    );

  it("is refused while its rows are still here, and writes nothing", async () => {
    expect(await refusal(load(file))).toBe("ROW_HERE_ALREADY");
    expect((await here()).map((r) => r.label)).toEqual([aliceBase, aliceBase]);
  });

  it("is refused where a label is not named, is open, or is unknown", async () => {
    await removeGraphRows([aliceBase]);
    expect(await refusal(load(file, { labels: {} }))).toBe("LABEL_NOT_NAMED");
    expect(await refusal(load(file, { labels: { base: "public" } }))).toBe("OPEN_LABEL");
    expect(await refusal(load(file, { labels: { base: `no-such-${tag}` } }))).toBe("UNKNOWN_LABEL");
    expect(await here()).toEqual([]);
  });

  it("is refused where it was altered, cut short, or signed with a key nobody here trusts", async () => {
    expect(await refusal(load(file.replace("nine days in January", "two days in January")))).toBe("DAMAGED");
    expect(await refusal(load(file.trimEnd().split("\n").slice(0, -1).join("\n")))).toBe("DAMAGED");
    expect(await refusal(load(file, { trusted: [] }))).toBe("UNKNOWN_KEY");
    expect(await here()).toEqual([]);
  });

  it("checks everything and writes nothing on a dry run", async () => {
    const result = await load(file, { dryRun: true });
    expect(result).toMatchObject({ written: false, signed: true, rows: { claims: 2, assessments: 1 } });
    expect(await here()).toEqual([]);
  });

  it("is written as rows of that label, with their ids and what they point to", async () => {
    const result = await load(file);
    expect(result).toMatchObject({ written: true, signed: true });
    const claims = await here();
    expect(claims).toHaveLength(2);
    for (const claim of claims) expect(claim).toMatchObject({ label: bobBase, origin: "local", steward_state: "deferred" });
    expect(claims.find((c) => c.id === id.merged)!.merged_into).toBe(id.kept);
    expect(claims.find((c) => c.id === id.kept)!.embedded).toBe(true);
    const [edge] = await system(() =>
      rawQuery<{ parent_claim_id: string; label: string }>(`SELECT parent_claim_id, sensitivity_label AS label FROM claim_relationships WHERE id = $1`, [id.edge])
    );
    expect(edge).toEqual({ parent_claim_id: id.everyone, label: bobBase });
    const [judged] = await system(() =>
      rawQuery<{ status: string; label: string; is_current: boolean }>(`SELECT status, sensitivity_label AS label, is_current FROM assessments WHERE id = $1`, [id.assessment])
    );
    expect(judged).toEqual({ status: "supported", label: bobBase, is_current: true });
    // The person whose label it now is reads the node; the person it came from does not.
    expect((await as(bob, { url: `/claims/${id.kept}` })).statusCode).toBe(200);
    expect((await as(alice, { url: `/claims/${id.kept}` })).statusCode).toBe(404);
  });

  it("is refused a second time", async () => {
    expect(await refusal(load(file))).toBe("ROW_HERE_ALREADY");
  });

  it("loads without its signature only when told to", async () => {
    await removeGraphRows([bobBase]);
    const lines = file.trimEnd().split("\n");
    const unsigned = [...lines.slice(0, -1), JSON.stringify({ ...(JSON.parse(lines.at(-1)!) as GraphExportEnd), signature: null })].join("\n");
    expect(await refusal(load(unsigned))).toBe("NOT_SIGNED");
    expect((await load(unsigned, { unsigned: true })).signed).toBe(false);
    expect(await here()).toHaveLength(2);
  });

  it("loads from a file on disk, read a line at a time", async () => {
    await removeGraphRows([bobBase]);
    const dir = mkdtempSync(join(tmpdir(), "graph-export-"));
    try {
      const path = join(dir, "graph.ndjson");
      writeFileSync(path, file);
      const header = JSON.parse(file.split("\n")[0]!) as GraphExportHeader;
      // The reader is made, and other work awaited, before the first line is asked for.
      const lines = fileLines(path);
      await new Promise((r) => setTimeout(r, 50));
      const result = await loadGraphExport(lines, { labels: { base: bobBase }, trusted: [parsePublicKey(header.public_key!)] });
      expect(result).toMatchObject({ written: true, signed: true, rows: { claims: 2 } });
      expect(await here()).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
