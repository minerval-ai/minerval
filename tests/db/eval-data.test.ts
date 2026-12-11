/**
 * An eval session's copy of Minerval starts from the deployment's graph
 * (src/services/eval-data.ts, eval-session/copy-data.mjs): the rows read
 * here, a fresh database built from the deployment's migrations, the rows
 * loaded into it as the runner loads them, and what arrives is the graph,
 * with people's accounts as stubs and nothing left out.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { COPIED, deploymentMigrations, exportGraphData } from "../../src/services/eval-data.js";
import { loadSql, migrateScript } from "../../eval-session/copy-data.mjs";
import { TEST_DATABASE_ADMIN_URL, TEST_DATABASE_URL } from "./urls.js";

const REPO = join(__dirname, "../..");

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: TEST_DATABASE_ADMIN_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

describe("the deployment's graph, carried into a session's copy", () => {
  it("arrives whole at the deployment's schema, with people's accounts as stubs", async () => {
    const marker = randomUUID();
    const [person] = await rawQuery<{ id: string }>(
      `INSERT INTO contributors (display_name, external_id, email) VALUES ($1, $2, $3) RETURNING id`,
      [`Ada ${marker}`, `google:${marker}`, `ada-${marker}@example.org`]
    );
    const vector = `[${Array.from({ length: 1536 }, (_, i) => (i % 7) / 7).join(",")}]`;
    const [claim] = await rawQuery<{ id: string; embedding: string }>(
      `INSERT INTO claims (text, embedding) VALUES ($1, $2::vector) RETURNING id, embedding::text AS embedding`,
      [`A claim to carry ${marker}\nacross "two" lines`, vector]
    );

    const [judged] = await rawQuery<{ id: string }>(
      `INSERT INTO assessments (claim_id, status, confidence, claim_credence, reasoning_trace, is_current, assessed_at)
       VALUES ($1, 'supported', 0.8, 0.8, 'db test', true, now()) RETURNING id`,
      [claim!.id]
    );

    // What the gateway serves: the rows as JSON lines.
    const rows = new Map<string, string[]>();
    let ended = false;
    const counts = await exportGraphData(
      async (chunk) => {
        for (const line of chunk.split("\n").filter(Boolean)) {
          const { t, r } = JSON.parse(line) as { t: string; r: unknown };
          if (!rows.has(t)) rows.set(t, []);
          rows.get(t)!.push(JSON.stringify(r));
        }
      },
      { runLogs: false }
    );
    ended = true;
    expect(ended).toBe(true);
    expect(Object.keys(counts).sort()).toEqual([...COPIED].sort());
    expect(counts.claims).toBeGreaterThan(0);
    expect(rows.has("api_keys")).toBe(false);
    expect(rows.has("agent_steps")).toBe(false);

    // A deployment with more than one label holds a current judgment of one
    // node at each: the same claim's, at a second label, as such a graph has it.
    const second = `eval-dbtest-${marker.slice(0, 8)}`;
    const publicLabel = rows.get("labels")!.map((l) => JSON.parse(l)).find((l) => l.name === "public");
    rows.get("labels")!.push(JSON.stringify({ ...publicLabel, name: second }));
    const first = rows.get("assessments")!.map((a) => JSON.parse(a)).find((a) => a.id === judged!.id);
    rows.get("assessments")!.push(JSON.stringify({ ...first, id: randomUUID(), sensitivity_label: second }));

    // What the runner does: a database of the copy's own, at the deployment's schema, loaded.
    const target = `eval_copy_${marker.slice(0, 8)}`;
    const targetUrl = new URL(TEST_DATABASE_URL);
    targetUrl.pathname = `/${target}`;
    const dir = mkdtempSync(join(tmpdir(), "eval-data-"));
    const migrations = join(dir, "migrations");
    const script = join(REPO, "node_modules", ".eval-migrate-test.mjs");
    await admin((c) => c.query(`CREATE DATABASE ${target}`));
    try {
      execFileSync("psql", ["-q", "-d", targetUrl.toString(), "-c", "CREATE EXTENSION IF NOT EXISTS vector"]);
      for (const [path, text] of Object.entries(deploymentMigrations())) {
        mkdirSync(dirname(join(migrations, path)), { recursive: true });
        writeFileSync(join(migrations, path), text);
      }
      writeFileSync(script, migrateScript());
      execFileSync("node", [script, migrations], { env: { ...process.env, DATABASE_URL: targetUrl.toString() } });
      for (const [table, lines] of rows) writeFileSync(join(dir, `${table}.jsonl`), lines.join("\n") + "\n");
      writeFileSync(join(dir, "load.sql"), loadSql([...rows.keys()], dir));
      execFileSync("psql", ["-q", "-d", targetUrl.toString(), "-f", join(dir, "load.sql")], { stdio: "pipe" });

      const copy = new pg.Client({ connectionString: targetUrl.toString() });
      await copy.connect();
      try {
        const claims = await copy.query(`SELECT text, embedding::text AS embedding FROM claims WHERE id = $1`, [claim!.id]);
        expect(claims.rows[0]).toEqual({ text: `A claim to carry ${marker}\nacross "two" lines`, embedding: claim!.embedding });
        const current = await copy.query(
          `SELECT sensitivity_label FROM assessments WHERE claim_id = $1 AND is_current ORDER BY sensitivity_label`,
          [claim!.id]
        );
        expect(current.rows.map((r) => r.sensitivity_label)).toEqual([second, "public"].sort());
        const indexes = await copy.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'assessments' AND indexname LIKE 'idx_assessments_current%'`);
        expect(indexes.rows.map((r) => r.indexname)).toEqual(["idx_assessments_current_at_label"]);
        const accounts = await copy.query(`SELECT display_name, external_id, email, kind FROM contributors WHERE id = $1`, [person!.id]);
        expect(accounts.rows[0]).toEqual({
          display_name: `Person ${person!.id.slice(0, 8)}`,
          external_id: `eval:${person!.id}`,
          email: null,
          kind: "person",
        });
        const [{ n }] = (await copy.query(`SELECT count(*)::int AS n FROM claims`)).rows as [{ n: number }];
        expect(n).toBe(counts.claims);
        // A row inserted after loading takes an id past every loaded one.
        await copy.query(`INSERT INTO owl_ledger (user_id, amount_micro_usd, reason) VALUES ($1, 1, 'purchase')`, [person!.id]);
      } finally {
        await copy.end();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(script, { force: true });
      await admin((c) => c.query(`DROP DATABASE IF EXISTS ${target} WITH (FORCE)`));
    }
  });
});
