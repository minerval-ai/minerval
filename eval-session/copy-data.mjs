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
 *   - every sequence set past the largest value it gave out.
 */
export function loadSql(tables, dir) {
  const lines = [
    `\\set ON_ERROR_STOP 1`,
    `SET client_min_messages = warning;`,
    `SET session_replication_role = replica;`,
    `CREATE TEMP TABLE eval_rows (j jsonb);`,
  ];
  if (tables.length > 0) lines.push(`TRUNCATE ${tables.map(ident).join(", ")} CASCADE;`);
  // A deployment with more than one label keeps a current judgment for each
  // node at each label, and its enforcement step has put each one-per-node
  // index (idx_*_current) in its per-label form (idx_*_current_at_label;
  // minerval_enforcement_sync). The migrations alone leave the one-per-node
  // form, which such a graph does not fit: it is put in the per-label form
  // here, as that step does. Where the graph has one label after all, the
  // enforcement step in prepare-database puts the one-per-node form back.
  lines.push(`DO $$ DECLARE i record; BEGIN
  FOR i IN SELECT ic.relname AS idx, c.relname AS tbl, a.attname AS col
             FROM pg_index x
             JOIN pg_class ic ON ic.oid = x.indexrelid
             JOIN pg_class c ON c.oid = x.indrelid
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = x.indkey[0]
            WHERE c.relnamespace = 'public'::regnamespace AND x.indisunique AND x.indnatts = 1
              AND ic.relname LIKE 'idx\\_%\\_current'
              AND EXISTS (SELECT 1 FROM pg_attribute l WHERE l.attrelid = c.oid AND l.attname = 'sensitivity_label' AND NOT l.attisdropped)
  LOOP
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I USING btree (%I, sensitivity_label) WHERE is_current = true',
                   i.idx || '_at_label', i.tbl, i.col);
    EXECUTE format('DROP INDEX public.%I', i.idx);
  END LOOP;
END $$;`);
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
  if (!loaded.ok) return `Copying the deployment's graph into it failed, and the copy holds what was loaded before the failure: ${loaded.message}`;
  const total = Object.values(loaded.counts).reduce((a, b) => a + b, 0);
  const top = Object.entries(loaded.counts)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([t, n]) => `${t} ${n}`)
    .join(", ");
  return (
    `The copy's database starts from the deployment's own graph, read at label "${data.label}": ` +
    `${total} rows (${top}, and the rest). It was built at the deployment's schema and then upgraded by this ` +
    `checkout's migrations, as the deployment would be. Left out: credentials and keys, people's names, email ` +
    `addresses, sign-ins and their own conversations with the Assistant and support, payments, event deliveries` +
    (data.run_logs ? `` : `, and the run log's steps`) +
    ` (src/services/eval-data.ts lists every table). Accounts are there as stubs, with their balances and roles.`
  );
}
