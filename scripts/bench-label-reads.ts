/**
 * What holding reads to a clearance costs a read (docs/private-graphs.md,
 * "On an open graph").
 *
 *   BENCH_DATABASE_URL=postgresql://... npx tsx scripts/bench-label-reads.ts
 *
 * It needs a scratch database that has been migrated and has NO label
 * besides `public`: it adds nodes, makes private graphs' labels and turns
 * enforcement on, and it refuses a database that already holds another
 * label. Never point it at a deployment's database.
 *
 * It times three reads through the application's own database client:
 * one node by id, the newest twenty nodes, and a count of every node.
 *
 *  1. Before any label besides `public`: the owner's connection, no policy.
 *  2. After the first graph's label: a reader with nothing in context, on a
 *     connection held to `public`.
 *  3. The owner of one graph, reading `public` and their own label.
 *  4. Thirty people in turn, each with a graph of their own: every request
 *     has a different clearance, so the client's pool for it is opened
 *     when the request comes (src/db/client.ts, "one pool per session").
 *
 * The figures are this machine's. They say how the four compare, not what
 * a deployment's database will answer in.
 */
import { randomBytes, randomUUID } from "node:crypto";

const url = process.env.BENCH_DATABASE_URL;
if (!url) {
  console.error("Set BENCH_DATABASE_URL to a scratch database.");
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.LOG_LEVEL = "fatal";

const NODES = Number(process.env.BENCH_NODES ?? 50_000);
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 1_000);
const PEOPLE = 30;

const { rawQuery, closeDb } = await import("../src/db/client.js");
const { withSystemClearance } = await import("../src/db/clearance.js");
const { armEnforcement, setEnforcementSettleMs } = await import("../src/db/enforcement.js");
const { runWithUsageContext } = await import("../src/llm/usage-context.js");

const system = <T>(fn: () => Promise<T>) => withSystemClearance("The benchmark seeds nodes and labels.", fn);

const others = await system(() => rawQuery(`SELECT name FROM labels WHERE name <> 'public'`));
if (others.length > 0) {
  console.error("This database already defines a label besides public. Use a scratch database.");
  await closeDb();
  process.exit(1);
}

const tag = randomUUID().slice(0, 8);
await system(() =>
  rawQuery(
    `INSERT INTO claims (text, sensitivity_label)
     SELECT 'bench ${tag} node ' || n, 'public' FROM generate_series(1, $1::int) n`,
    [NODES]
  )
);
await system(() => rawQuery(`ANALYZE claims`));
const ids = (await system(() => rawQuery<{ id: string }>(`SELECT id FROM claims WHERE text LIKE $1 LIMIT 500`, [`bench ${tag}%`]))).map(
  (r) => r.id
);

interface Timing {
  p50: number;
  p95: number;
  mean: number;
}

async function time(rounds: number, fn: (i: number) => Promise<unknown>): Promise<Timing> {
  for (let i = 0; i < Math.min(50, rounds); i++) await fn(i);
  const took: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const start = process.hrtime.bigint();
    await fn(i);
    took.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  took.sort((a, b) => a - b);
  return {
    p50: took[Math.floor(took.length * 0.5)]!,
    p95: took[Math.floor(took.length * 0.95)]!,
    mean: took.reduce((a, b) => a + b, 0) / took.length,
  };
}

const READS: Array<[string, number, (i: number) => Promise<unknown>]> = [
  ["one node by id", ROUNDS, (i) => rawQuery(`SELECT id, text, state FROM claims WHERE id = $1`, [ids[i % ids.length]])],
  ["newest twenty", ROUNDS, () => rawQuery(`SELECT id, text FROM claims ORDER BY created_at DESC LIMIT 20`)],
  ["count of all", Math.max(20, Math.floor(ROUNDS / 20)), () => rawQuery(`SELECT count(*) FROM claims`)],
];

const table: Record<string, Record<string, string>> = {};
async function measure(column: string, within: <T>(i: number, fn: () => Promise<T>) => Promise<T>): Promise<void> {
  for (const [name, rounds, read] of READS) {
    const t = await time(rounds, (i) => within(i, () => read(i)));
    (table[name] ??= {})[column] = `${t.p50.toFixed(2)} / ${t.p95.toFixed(2)}`;
  }
}

await measure("1 no label", (_i, fn) => fn());

// The labels of PEOPLE graphs, as the service makes them, without the accounts.
setEnforcementSettleMs(0);
await armEnforcement();
const labels: string[] = [];
await system(async () => {
  for (let n = 0; n < PEOPLE; n++) {
    const [owner] = await rawQuery<{ id: string }>(
      `INSERT INTO contributors (display_name, kind) VALUES ($1, 'person') RETURNING id`,
      [`bench ${tag} person ${n}`]
    );
    const key = `g${randomBytes(5).toString("hex")}`;
    const [graph] = await rawQuery<{ id: string }>(
      `INSERT INTO private_graphs (owner_id, key, created_by) VALUES ($1, $2, $1) RETURNING id`,
      [owner!.id, key]
    );
    const label = `${key}-0`;
    await rawQuery(`INSERT INTO labels (name, description, graph_id, local_name) VALUES ($1, 'bench', $2, 'base')`, [label, graph!.id]);
    await rawQuery(`UPDATE private_graphs SET base_label = $1 WHERE id = $2`, [label, graph!.id]);
    await rawQuery(`INSERT INTO claims (text, sensitivity_label) SELECT 'bench ${tag} private ' || n, $1 FROM generate_series(1, 200) n`, [label]);
    labels.push(label);
  }
  await rawQuery(`ANALYZE claims`);
});

await measure("2 held, public reader", (_i, fn) => fn());
await measure("3 held, one owner", (_i, fn) => runWithUsageContext({ clearance: ["public", labels[0]!] }, fn));
await measure("4 held, 30 owners in turn", (i, fn) => runWithUsageContext({ clearance: ["public", labels[i % PEOPLE]!] }, fn));

console.log(`\n${NODES} public nodes, ${PEOPLE} graphs of 200 nodes each. Milliseconds, p50 / p95, one read at a time.\n`);
console.table(table);
await closeDb();
