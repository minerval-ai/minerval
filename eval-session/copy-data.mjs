/**
 * Loading the deployment's graph into the copy of Minerval a session runs
 * (docs/eval-sessions.md, "Its data"; src/services/eval-data.ts). Pure, so
 * it is tested apart from the runner.
 *
 * The copy's database is first built at the deployment's own schema, from
 * the deployment's migrations (migrateScript), so the rows fit the tables
 * they came from. They are loaded (loadSql), and then the checkout's newer
 * migrations run over them in scripts/prepare-database.ts, as they would on
 * the deployment upgraded to that commit.
 */

/**
 * A script that runs one folder of migrations with drizzle's migrator, as
 * the API's start does. Written into the checkout, so that it finds the
 * checkout's own drizzle and pg.
 */
export function migrateScript() {
  return [
    `import pg from "pg";`,
    `import { drizzle } from "drizzle-orm/node-postgres";`,
    `import { migrate } from "drizzle-orm/node-postgres/migrator";`,
    `const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });`,
    `await migrate(drizzle(pool), { migrationsFolder: process.argv[2] });`,
    `await pool.end();`,
    ``,
  ].join("\n");
}

const ident = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not a table's name.`);
  return `"${name}"`;
};

/**
 * The SQL that loads each table's rows from `<dir>/<table>.jsonl`, one row's
 * JSON a line, run by psql as the database's owner:
 *
 *   - foreign keys and triggers held while rows go in, since the tables are
 *     loaded one at a time in no particular order;
 *   - what the migrations put in the copied tables taken out first, so the
 *     deployment's own rows are the ones there;
 *   - each row read into its table's own type and inserted, generated
 *     columns left to the database;
 *   - `labels` loaded first, and the enforcement step run over them, so a
 *     deployment with more than one label has its indexes of one current
 *     judgment per node and label before the judgments go in. The schema
 *     the migrations build has no labels yet, so it holds one current
 *     judgment per node, which a node judged at two labels breaks;
 *   - every sequence set past the largest value it gave out.
 */
export function loadSql(tables, dir) {
  tables = [...tables].sort((a, b) => (a === "labels" ? -1 : b === "labels" ? 1 : 0));
  const lines = [
    `\\set ON_ERROR_STOP 1`,
    `SET client_min_messages = warning;`,
    `SET session_replication_role = replica;`,
    `CREATE TEMP TABLE eval_rows (j jsonb);`,
  ];
  if (tables.length > 0) lines.push(`TRUNCATE ${tables.map(ident).join(", ")} CASCADE;`);
  for (const table of tables) {
    const t = ident(table);
    const lit = table.replace(/'/g, "''");
    lines.push(
      // psql reads the file and sends it (\\copy), so the server need not see
      // it or be run by a superuser. One line: \\copy ends at the line's end.
      `\\copy eval_rows (j) FROM '${dir.replace(/'/g, "''")}/${table}.jsonl' WITH (FORMAT csv, QUOTE E'\\x01', DELIMITER E'\\x02')`,
      `SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS cols, ` +
        `string_agg('r.' || quote_ident(column_name), ', ' ORDER BY ordinal_position) AS rcols ` +
        `FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${lit}' AND is_generated = 'NEVER' \\gset`,
      `INSERT INTO ${t} (:cols) OVERRIDING SYSTEM VALUE SELECT :rcols FROM eval_rows, jsonb_populate_record(NULL::${t}, eval_rows.j) r;`,
      `TRUNCATE eval_rows;`
    );
    // The step the trigger on `labels` would run, held with the triggers
    // (src/db/enforcement.ts); a schema older than the step has none.
    if (table === "labels") {
      lines.push(
        `DO $$ BEGIN IF to_regprocedure('public.minerval_enforcement_sync(boolean)') IS NOT NULL THEN ` +
          `PERFORM public.minerval_enforcement_sync(); END IF; END $$;`
      );
    }
  }
  lines.push(
    `SET session_replication_role = origin;`,
    `DO $$ DECLARE s record; BEGIN
  FOR s IN SELECT seq.relname AS seq, tbl.relname AS tbl, col.attname AS col
           FROM pg_class seq
           JOIN pg_depend d ON d.objid = seq.oid AND d.deptype IN ('a', 'i')
           JOIN pg_class tbl ON tbl.oid = d.refobjid
           JOIN pg_attribute col ON col.attrelid = tbl.oid AND col.attnum = d.refobjsubid
           JOIN pg_namespace n ON n.oid = seq.relnamespace
           WHERE seq.relkind = 'S' AND n.nspname = 'public'
  LOOP
    EXECUTE format('SELECT setval(%L, COALESCE((SELECT max(%I) FROM %I), 0) + 1, false)', s.seq, s.col, s.tbl);
  END LOOP;
END $$;`
  );
  return lines.join("\n") + "\n";
}

/**
 * One line of the gateway's /session/data stream: a table's row, kept as
 * the JSON text it arrived as (`{"t":"<table>","r":<row>}`, as
 * exportGraphData writes it), or the end line with each table's count.
 */
export function splitDataLine(line) {
  if (!line) return null;
  const head = /^\{"t":"([a-z_][a-z0-9_]*)","r":/.exec(line);
  if (head && line.endsWith("}")) return { table: head[1], row: line.slice(head[0].length, -1) };
  const parsed = JSON.parse(line);
  if (parsed?.end === true) return { end: true, counts: parsed.counts ?? {} };
  throw new Error(`An unexpected line in the deployment's graph: ${line.slice(0, 80)}`);
}

/** The brief's sentence on what the copy's database holds. */
export function dataSentence(data, loaded) {
  if (!data || data.mode !== "graph") {
    return `The copy's database holds no graph: it starts empty, and the committed corpus clusters under corpus/ are there to load, as the commission asked.`;
  }
  if (!loaded) return `The commission asked for the deployment's graph in it, but it was not copied, since installing the copy's dependencies failed first.`;
  const total = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
  const top = (counts) =>
    Object.entries(counts)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([t, n]) => `${t} ${n}`)
      .join(", ");
  if (!loaded.ok) {
    return (
      `Copying the deployment's graph into it failed, and the copy holds none of it (the load is one transaction): ${loaded.message}` +
      (loaded.counts
        ? ` What the deployment sent, read at label "${data.label}", is in /work/data, one file of JSON lines a table, ` +
          `${total(loaded.counts)} rows (${top(loaded.counts)}, and the rest; counts.json has every table's); load.sql there is what loads it.`
        : ``)
    );
  }
  return (
    `The copy's database starts from the deployment's own graph, read at label "${data.label}": ` +
    `${total(loaded.counts)} rows (${top(loaded.counts)}, and the rest; /work/data/counts.json has every table's). It was built at the deployment's schema and then upgraded by this ` +
    `checkout's migrations, as the deployment would be. Left out: credentials and keys, people's names, email ` +
    `addresses, sign-ins and their own conversations with the Assistant and support, payments, event deliveries` +
    (data.run_logs ? `` : `, and the run log's steps`) +
    ` (src/services/eval-data.ts lists every table). Accounts are there as stubs, with their balances and roles; ` +
    `each that signs in has the identity eval:<its id> in place of its own, and the copy's API acts as it with the ` +
    `header x-acting-user: eval:<its id> beside the key in API_KEYS` +
    (data.commissioner
      ? `. The person who commissioned you is eval:${data.commissioner}: act as them unless your eval is about another account.`
      : `.`)
  );
}
