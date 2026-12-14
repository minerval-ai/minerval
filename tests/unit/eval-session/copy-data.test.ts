/**
 * Loading the deployment's graph into a session's copy (eval-session/copy-data.mjs):
 * the lines the runner splits, the SQL it loads them with, and what the
 * brief says of them. tests/db/eval-data.test.ts runs the whole round trip.
 */
import { describe, expect, it } from "vitest";
import { dataSentence, loadSql, splitDataLine } from "../../../eval-session/copy-data.mjs";

describe("a line of the graph's stream", () => {
  it("keeps a row as the JSON text it arrived as", () => {
    const row = { id: 1, text: `a "quoted" } brace`, v: [0.5] };
    expect(splitDataLine(JSON.stringify({ t: "claims", r: row }))).toEqual({ table: "claims", row: JSON.stringify(row) });
  });

  it("reads the end line's counts", () => {
    expect(splitDataLine(`{"end":true,"counts":{"claims":3}}`)).toEqual({ end: true, counts: { claims: 3 } });
  });

  it("refuses a line it does not know", () => {
    expect(() => splitDataLine(`{"x":1}`)).toThrow(/unexpected line/);
  });
});

describe("the SQL that loads the rows", () => {
  it("empties the tables, loads each from its file, and moves the sequences on", () => {
    const sql = loadSql(["claims", "owl_ledger"], "/work/data");
    expect(sql).toContain(`TRUNCATE "claims", "owl_ledger" CASCADE;`);
    expect(sql).toContain(`FROM '/work/data/owl_ledger.jsonl'`);
    expect(sql).toContain(`jsonb_populate_record(NULL::"claims", eval_rows.j)`);
    expect(sql).toContain("setval");
  });

  it("loads the labels first and runs the enforcement step before the judgments go in", () => {
    const sql = loadSql(["argument_evaluations", "assessments", "labels"], "/work/data");
    const labels = sql.indexOf(`INSERT INTO "labels"`);
    const step = sql.indexOf(`PERFORM public.minerval_enforcement_sync()`);
    expect(labels).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(labels);
    expect(sql.indexOf(`INSERT INTO "argument_evaluations"`)).toBeGreaterThan(step);
    expect(sql.indexOf(`INSERT INTO "assessments"`)).toBeGreaterThan(step);
  });

  it("refuses a name that is not a table's", () => {
    expect(() => loadSql([`claims"; DROP TABLE x; --`], "/work/data")).toThrow(/not a table's name/);
  });
});

describe("what the brief says of the copy's data", () => {
  const data = { mode: "graph", run_logs: false, label: "members" };

  it("names the label and what was loaded", () => {
    const text = dataSentence(data, { ok: true, counts: { claims: 40, sources: 10, api_keys: 0 } });
    expect(text).toMatch(/label "members"/);
    expect(text).toMatch(/50 rows \(claims 40, sources 10, and the rest; \/work\/data\/counts.json/);
    expect(text).toMatch(/the run log's steps/);
    expect(text).toMatch(/x-acting-user: eval:<its id>/);
    expect(dataSentence({ ...data, commissioner: "c0ffee" }, { ok: true, counts: { claims: 1 } })).toMatch(/commissioned you is eval:c0ffee/);
  });

  it("says what failed", () => {
    expect(dataSentence(data, { ok: false, message: "psql said no" })).toMatch(/failed.*holds none of it.*psql said no/);
    expect(dataSentence(data, { ok: false, message: "psql said no", counts: { claims: 7 } })).toMatch(/7 rows \(claims 7, and the rest; counts.json/);
    expect(dataSentence(data, null)).toMatch(/not copied/);
  });

  it("says the copy starts empty when the commission asked for the fixtures", () => {
    expect(dataSentence({ mode: "fixtures" }, null)).toMatch(/starts empty/);
  });
});
