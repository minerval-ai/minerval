/**
 * What of the deployment's graph an eval session's copy starts from
 * (eval-data.ts; docs/eval-sessions.md, "Its data"): every table decided,
 * once, and nothing that names a person or holds a credential copied.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COPIED, LEFT_OUT, RUN_LOGS, SCRUBBED, rowExpression } from "../../../src/services/eval-data.js";

const schema = readFileSync(join(__dirname, "../../../src/db/schema.ts"), "utf8");
const tables = [...schema.matchAll(/pgTable\(\s*"([a-z_0-9]+)"/g)].map((m) => m[1]!);

/** The columns of a table, as the schema names them in the database. */
function columnsOf(table: string): string[] {
  const start = schema.search(new RegExp(`pgTable\\(\\s*"${table}"\\s*,\\s*\\{`));
  let i = schema.indexOf("{", start) + 1;
  for (let depth = 1; depth > 0; i++) depth += schema[i] === "{" ? 1 : schema[i] === "}" ? -1 : 0;
  const body = schema.slice(schema.indexOf("{", start), i);
  return [...body.matchAll(/\n\s+\w+:\s*[\w.]+\(\s*"([a-z_0-9]+)"/g)].map((m) => m[1]!);
}

/** Columns whose names look like a secret's and are not one, each with what it is. */
const NOT_SECRET: Record<string, string> = {
  email_domain: "a domain an organization grants to, not anyone's address",
  dedupe_key: "a key that keeps a report from being made twice",
  sealed_at: "when a run's log was sealed",
  storage_key: "where a stored file is kept",
  public_key: "a public key",
  input_tokens: "a count of tokens",
  output_tokens: "a count of tokens",
  cache_read_tokens: "a count of tokens",
  cache_creation_tokens: "a count of tokens",
  item_key: "a feed item's key",
  row_key: "a mirror row's key",
  idempotency_key: "a key that keeps a ledger entry from being made twice",
  signature: "a release entry's signature, which anyone may check",
  period_key: "the period a snapshot is of",
  version_key: "a released page's version",
  origin_key: "a row's key at the label it came through a gate from, a hash of ids",
  credential: "which kind of credential an act was made with, not the credential",
};

describe("the tables an eval session's copy is given", () => {
  it("decides every table in the schema exactly once", () => {
    const placed = [...COPIED, ...RUN_LOGS, ...Object.keys(LEFT_OUT)];
    const undecided = tables.filter((t) => !placed.includes(t));
    expect(undecided, "Add each new table to COPIED, RUN_LOGS or LEFT_OUT in src/services/eval-data.ts").toEqual([]);
    const twice = placed.filter((t, i) => placed.indexOf(t) !== i);
    expect(twice).toEqual([]);
    const gone = placed.filter((t) => !tables.includes(t));
    expect(gone, "These are no longer tables: take them off the lists").toEqual([]);
  });

  it("gives every table left out its reason", () => {
    for (const [table, reason] of Object.entries(LEFT_OUT)) expect(reason.length, table).toBeGreaterThan(10);
  });

  it("copies no column that holds an email address, a secret or a key", () => {
    const risky = /email|secret|password|token|private_key|key_hash|sealed|credential|address_hash|_key$|signature/;
    expect(columnsOf("contributors")).toContain("email");
    for (const table of COPIED) {
      for (const column of columnsOf(table)) {
        if (!risky.test(column) || NOT_SECRET[column]) continue;
        expect(SCRUBBED[table]?.[column], `${table}.${column} is copied as it is; scrub it or leave the table out`).toBeDefined();
      }
    }
  });

  it("copies a person's account as a stub, and the rest of a row as it is", () => {
    const accounts = rowExpression("contributors");
    expect(accounts).toMatch(/'email', NULL/);
    expect(accounts).toMatch(/'external_id', CASE WHEN t.external_id IS NULL THEN NULL ELSE 'eval:' \|\| t.id::text END/);
    expect(accounts).toMatch(/'display_name', CASE WHEN t.kind = 'person'/);
    expect(rowExpression("claims")).toBe("to_jsonb(t)");
    for (const [table, columns] of Object.entries(SCRUBBED)) {
      expect(COPIED).toContain(table);
      for (const column of Object.keys(columns)) expect(columnsOf(table), `${table}.${column}`).toContain(column);
    }
  });
});
