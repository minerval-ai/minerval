/**
 * A private graph as a file, and a file loaded as a deployment's own rows
 * (docs/private-graphs.md, "Taking a graph elsewhere").
 *
 * An export is the graph's own rows in the mirror's row format
 * (mirror-manifest.ts): the same tables, the same replicated columns, the
 * same ids. A private deployment that mirrors the public graph holds every
 * public row under the id the public graph gave it, so a row of the graph
 * that points to a public node, edge or source points to the same row
 * there, and the file carries the graph's own rows and nothing public.
 *
 * The file is lines of JSON, so that neither side ever holds a graph in
 * memory (a mirror snapshot built whole once took the API down;
 * docs/mirror.md, "What a cut costs"):
 *
 *   line 1      the header: whose graph, its labels by the names its people
 *               use, the table shape and embedding model the rows were
 *               written in, and the key the file is signed with
 *   then        { "table": ..., "rows": [...] }, tables parents first, each
 *               row its replicated columns and `sensitivity_label`, which
 *               holds the label's local name
 *   last line   { "end": true, "rows": { table: count }, "hash", "signature" }
 *
 * `hash` is sha256 over "minerval-graph-export/1\n" and every line before
 * the last, each followed by a newline, as written. `signature` is Ed25519
 * over the hash's bytes under the mirror feed's signing key, where this
 * deployment has one; a deployment that follows the feed already trusts
 * that key. The domain line differs from a batch's, so a signature on one
 * is never a signature on the other.
 *
 * What an export holds is read in one snapshot, at the labels of the graph
 * the person exporting reads. The filter is stated in each query; it does
 * not rest on the connection's clearance alone.
 *
 * Loading is the operator's act (scripts/graph-export.ts). Every row is
 * written as the deployment's own (`origin = 'local'`) at the label the
 * operator names for each label of the file, in one transaction: a file
 * that fails any check, or holds a row whose id is already here, or points
 * to a row this deployment does not hold, writes nothing.
 */
import { createReadStream } from "node:fs";
import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { migrationHead } from "../db/migration-head.js";
import { loadConfig } from "../config.js";
import { isOpenLabel } from "../labels.js";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "./embedding-model.js";
import { keyIdOf, parseSigningKey, publicKeyString } from "./mirror-batch.js";
import { keyAmong, keyText, rowJson } from "./mirror-feed-service.js";
import { replicatedShape, replicatedTable, replicatedTables, type ReplicatedTable } from "./mirror-manifest.js";
import { getGraph, requireGraph } from "./private-graph-service.js";

export const GRAPH_EXPORT_FORMAT = "minerval-graph-export/1";

/** Rows read from a cursor, and written in one statement, at a time. A claim's row carries its vector, about 20 kB as JSON. */
const CHUNK_ROWS = 100;

/**
 * Replicated tables an export leaves out. These three are the publisher's
 * own copy of the public record of contributions and requests, filled
 * before each cut from rows at the public label (docs/mirror.md, "What
 * travels"); a graph has no rows in them.
 */
const NOT_A_GRAPHS = new Set(["feed_contributions", "feed_requests", "feed_request_targets"]);

function exportedTables(): ReplicatedTable[] {
  return replicatedTables().filter((t) => !NOT_A_GRAPHS.has(t.name));
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

export interface GraphExportLabel {
  /** What the graph's people call the label. A row's `sensitivity_label` holds this. */
  name: string;
  description: string;
  /** The labels of the graph a holder of this one also reads, by the same names. */
  reads: string[];
  is_base: boolean;
}

export interface GraphExportHeader {
  format: typeof GRAPH_EXPORT_FORMAT;
  exported_at: string;
  graph: { id: string; owner: { kind: "person" | "organization"; display_name: string } };
  /** The labels whose rows the file holds. */
  labels: GraphExportLabel[];
  /** Labels of the graph the person exporting does not read. Their rows are not in the file. */
  labels_not_included: string[];
  migration: { number: number; tag: string };
  shape: string;
  embedding: { model: string; dimensions: number };
  /** Where the rows' public neighbours are read: the graph this one was beside. */
  exported_from: { web_base_url: string };
  /** The key the last line's signature is under, or null where the file is not signed. */
  key_id: string | null;
  public_key: string | null;
}

export interface GraphExportEnd {
  end: true;
  rows: Record<string, number>;
  hash: string;
  signature: string | null;
}

/** An export or a load that was refused, with the sentence its reader is owed. */
export class GraphExportError extends Error {
  constructor(
    public code:
      | "NOT_AN_EXPORT"
      | "SHAPE_DIFFERS"
      | "EMBEDDING_DIFFERS"
      | "LABEL_NOT_NAMED"
      | "UNKNOWN_LABEL"
      | "OPEN_LABEL"
      | "DAMAGED"
      | "NOT_SIGNED"
      | "UNKNOWN_KEY"
      | "BAD_SIGNATURE"
      | "ROW_HERE_ALREADY"
      | "ROW_REFUSED",
    message: string
  ) {
    super(message);
  }
}

function runningHash() {
  return createHash("sha256").update(`${GRAPH_EXPORT_FORMAT}\n`, "utf8");
}

/** The mirror feed's signing key where this deployment has a usable one, else null: an export is then not signed. */
function signingKey(): KeyObject | null {
  const pem = loadConfig().mirrorSigningKey;
  if (!pem) return null;
  try {
    return parseSigningKey(pem);
  } catch {
    return null;
  }
}

export interface PreparedGraphExport {
  header: GraphExportHeader;
  /** The labels' names as rows carry them, each with its local name. */
  labelNames: Map<string, string>;
  /** A file name for the download. */
  fileName: string;
}

/**
 * Check that the account may export the graph and say what the file will
 * hold. Its administrators export a graph: the person, or an admin of the
 * organization. Throws PrivateGraphError where they may not.
 */
export async function prepareGraphExport(input: {
  graphId: string;
  accountId: string;
  clearance: readonly string[];
}): Promise<PreparedGraphExport> {
  await requireGraph(input.graphId, input.accountId, "administer");
  const graph = await getGraph(input.graphId, input.accountId, input.clearance);
  const read = new Set(input.clearance);
  const local = new Map(graph.labels.map((l) => [l.name, l.local_name]));
  const included = graph.labels.filter((l) => read.has(l.name));
  const key = signingKey();
  const publicKey = key ? publicKeyString(createPublicKey(key)) : null;
  const exportedAt = new Date().toISOString();
  return {
    header: {
      format: GRAPH_EXPORT_FORMAT,
      exported_at: exportedAt,
      graph: { id: graph.id, owner: { kind: graph.owner.kind, display_name: graph.owner.display_name } },
      labels: included.map((l) => ({
        name: l.local_name,
        description: l.description,
        reads: l.reads.map((r) => local.get(r)).filter((r): r is string => r !== undefined),
        is_base: l.is_base,
      })),
      labels_not_included: graph.labels.filter((l) => !read.has(l.name)).map((l) => l.local_name),
      migration: migrationHead(),
      shape: replicatedShape(),
      embedding: { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS },
      exported_from: { web_base_url: loadConfig().publicWebBaseUrl },
      key_id: publicKey ? keyIdOf(publicKey) : null,
      public_key: publicKey,
    },
    labelNames: new Map(included.map((l) => [l.name, l.local_name])),
    fileName: `minerval-graph-${exportedAt.slice(0, 10)}.ndjson`,
  };
}

/**
 * Write the export, a line at a time, to `write`, which may wait (a slow
 * download holds the snapshot open and nothing else). Returns the last
 * line as written.
 */
export async function writeGraphExport(prepared: PreparedGraphExport, write: (line: string) => Promise<void>): Promise<GraphExportEnd> {
  const hash = runningHash();
  const emit = async (value: unknown) => {
    const line = JSON.stringify(value);
    hash.update(`${line}\n`, "utf8");
    await write(`${line}\n`);
  };
  const names = [...prepared.labelNames.keys()];
  const counts: Record<string, number> = {};
  await withTransaction(async (tx) => {
    await tx.query(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    await emit(prepared.header);
    if (names.length === 0) return;
    for (const table of exportedTables()) {
      await tx.query(
        `DECLARE graph_export NO SCROLL CURSOR FOR
         SELECT x.sensitivity_label AS label, ${rowJson(table, "x")} AS row
           FROM ${q(table.name)} x
          WHERE x.sensitivity_label = ANY($1::text[]) AND x.origin = 'local'`,
        [names]
      );
      for (;;) {
        const chunk = await tx.query<{ label: string; row: Record<string, unknown> }>(`FETCH ${CHUNK_ROWS} FROM graph_export`);
        if (chunk.length === 0) break;
        counts[table.name] = (counts[table.name] ?? 0) + chunk.length;
        await emit({
          table: table.name,
          rows: chunk.map((r) => ({ ...r.row, sensitivity_label: prepared.labelNames.get(r.label)! })),
        });
      }
      await tx.query(`CLOSE graph_export`);
    }
  });
  const digest = hash.digest("hex");
  const key = signingKey();
  const end: GraphExportEnd = {
    end: true,
    rows: counts,
    hash: digest,
    signature: key ? cryptoSign(null, Buffer.from(digest, "hex"), key).toString("base64") : null,
  };
  await write(`${JSON.stringify(end)}\n`);
  return end;
}

// ---- loading ------------------------------------------------------------------------

const LOADER_REASON =
  "Loading an exported graph writes rows at labels the operator named, with ids and judgments no run here made, in one transaction that must see a row at any label with the same id. The operator runs it by hand (scripts/graph-export.ts).";

export interface LoadOptions {
  /** For each label of the file, by its local name, the label here its rows are written at. */
  labels: Record<string, string>;
  /** The keys the file's signature may verify under: the mirror feed's, as this deployment trusts them. */
  trusted: readonly KeyObject[];
  /** Load a file that is not signed, or is signed with a key this deployment does not trust. */
  unsigned?: boolean;
  /** Check everything and write nothing. */
  dryRun?: boolean;
}

export interface LoadResult {
  header: GraphExportHeader;
  rows: Record<string, number>;
  signed: boolean;
  written: boolean;
}

class DryRun extends Error {}

function parseLine(line: string, what: string): Record<string, unknown> {
  try {
    const value = JSON.parse(line) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the one refusal.
  }
  throw new GraphExportError("NOT_AN_EXPORT", `Nothing was loaded: ${what} of the file is not a line of an exported graph.`);
}

function readHeader(line: string): GraphExportHeader {
  const header = parseLine(line, "the first line") as unknown as GraphExportHeader;
  if (header.format !== GRAPH_EXPORT_FORMAT || !Array.isArray(header.labels) || typeof header.shape !== "string") {
    throw new GraphExportError(
      "NOT_AN_EXPORT",
      `Nothing was loaded: the file does not begin with the header of an exported graph (${GRAPH_EXPORT_FORMAT}).`
    );
  }
  return header;
}

function checkFits(header: GraphExportHeader): void {
  if (header.shape !== replicatedShape()) {
    const here = migrationHead();
    const newer = header.migration.number > here.number;
    throw new GraphExportError(
      "SHAPE_DIFFERS",
      `Nothing was loaded: the file was written at migration ${header.migration.number} (${header.migration.tag}), where the ` +
        `graph's tables had a different shape from this deployment's (migration ${here.number}). ` +
        (newer
          ? "Upgrade this deployment to a release that includes that migration, then load the file."
          : "Export the graph again from where it is now; that file will be in the newer shape.")
    );
  }
  if (header.embedding.model !== EMBEDDING_MODEL || header.embedding.dimensions !== EMBEDDING_DIMENSIONS) {
    throw new GraphExportError(
      "EMBEDDING_DIFFERS",
      `Nothing was loaded: the file's vectors come from ${header.embedding.model} (${header.embedding.dimensions}), and this ` +
        `deployment embeds with ${EMBEDDING_MODEL} (${EMBEDDING_DIMENSIONS}). Every vector in a graph is compared with every other, ` +
        "so they must come from one model."
    );
  }
}

async function checkLabels(header: GraphExportHeader, labels: Record<string, string>): Promise<void> {
  const unnamed = header.labels.map((l) => l.name).filter((name) => !labels[name]);
  if (unnamed.length > 0) {
    throw new GraphExportError(
      "LABEL_NOT_NAMED",
      `Nothing was loaded: the file holds rows at ${unnamed.map((n) => `"${n}"`).join(", ")}, and no label here was named for ` +
        `${unnamed.length === 1 ? "it" : "them"}. Name one for each label of the file: ${header.labels.map((l) => `--label=${l.name}=<label here>`).join(" ")}.`
    );
  }
  const targets = [...new Set(header.labels.map((l) => labels[l.name]!))];
  const open = targets.filter(isOpenLabel);
  if (open.length > 0) {
    throw new GraphExportError(
      "OPEN_LABEL",
      `Nothing was loaded: "${open[0]}" is a label anyone may read, and an exported graph is private rows. Name a label of this ` +
        "deployment's own; what is to be public leaves through the gate."
    );
  }
  const known = new Set((await rawQuery<{ name: string }>(`SELECT name FROM labels WHERE name = ANY($1::text[])`, [targets])).map((r) => r.name));
  const unknown = targets.filter((t) => !known.has(t));
  if (unknown.length > 0) {
    throw new GraphExportError(
      "UNKNOWN_LABEL",
      `Nothing was loaded: this deployment has no label "${unknown[0]}". Define it first, or name one it has.`
    );
  }
}

function checkEnd(end: GraphExportEnd, digest: string, header: GraphExportHeader, options: LoadOptions): boolean {
  if (end.hash !== digest) {
    throw new GraphExportError(
      "DAMAGED",
      "Nothing was loaded: the file's lines do not match the hash on its last line, so it was altered or damaged after it was written."
    );
  }
  if (!end.signature || !header.key_id) {
    if (options.unsigned) return false;
    throw new GraphExportError(
      "NOT_SIGNED",
      "Nothing was loaded: the file is not signed, so nothing shows where it came from. Pass --unsigned to load it on your own word."
    );
  }
  const byId = options.trusted.filter((key) => keyIdOf(publicKeyString(key)) === header.key_id);
  if (byId.length === 0) {
    if (options.unsigned) return false;
    throw new GraphExportError(
      "UNKNOWN_KEY",
      `Nothing was loaded: the file is signed with key ${header.key_id.slice(0, 16)}, which is not a key this deployment trusts for ` +
        "the mirror feed. Pass --unsigned to load it on your own word."
    );
  }
  const message = Buffer.from(end.hash, "hex");
  if (!byId.some((key) => cryptoVerify(null, message, key, Buffer.from(end.signature!, "base64")))) {
    throw new GraphExportError("BAD_SIGNATURE", "Nothing was loaded: the file's signature does not verify under the key it names.");
  }
  return true;
}

function insertSql(table: ReplicatedTable): string {
  const selfRefs = new Set(table.selfReferences);
  const insertColumns = [...table.columns, "origin", "sensitivity_label", ...Object.keys(table.onInsert)];
  const values = [
    // A row that points into its own table is written without the pointer,
    // which is set once every row of the table is here (setSelfReferences).
    ...table.columns.map((c) => (selfRefs.has(c) ? "NULL" : `r.${q(c)}`)),
    "'local'",
    "m.value",
    ...Object.values(table.onInsert),
  ];
  return `INSERT INTO ${q(table.name)} AS t (${insertColumns.map(q).join(", ")})
          SELECT ${values.join(", ")}
            FROM jsonb_populate_recordset(null::${q(table.name)}, $1::jsonb) r
            JOIN jsonb_each_text($2::jsonb) m ON m.key = r.sensitivity_label
          RETURNING 1 AS written`;
}

/** What the database said about a row it would not take, in words for the operator. */
function rowRefused(err: unknown, table: string, header: GraphExportHeader): GraphExportError | null {
  const pg = err as { code?: string; detail?: string; message?: string; constraint?: string };
  if (typeof pg?.code !== "string" || !/^23/.test(pg.code)) return null;
  const said = pg.detail ?? pg.message ?? "";
  if (pg.code === "23503") {
    return new GraphExportError(
      "ROW_REFUSED",
      `Nothing was loaded: a ${table} row points to a row this deployment does not hold (${said}). The graph's rows point to the ` +
        `public graph's by id, so this deployment has to mirror the public graph at least as of ${header.exported_at}, when the file ` +
        "was written. Bring the mirror up to date and load the file again."
    );
  }
  if (pg.code === "23505") {
    return new GraphExportError(
      "ROW_HERE_ALREADY",
      `Nothing was loaded: this deployment already holds what a ${table} row of the file would be (${said}). The file was ` +
        "probably loaded here before."
    );
  }
  return new GraphExportError("ROW_REFUSED", `Nothing was loaded: the database refused a ${table} row (${said}).`);
}

async function writeChunk(
  tx: TxQuery,
  table: ReplicatedTable,
  rows: Array<Record<string, unknown>>,
  options: LoadOptions,
  header: GraphExportHeader,
  pointers: Array<{ key: string; column: string; value: string }>
): Promise<void> {
  const known = new Set(header.labels.map((l) => l.name));
  for (const row of rows) {
    if (typeof row.sensitivity_label !== "string" || !known.has(row.sensitivity_label)) {
      throw new GraphExportError("NOT_AN_EXPORT", `Nothing was loaded: a ${table.name} row is at a label the file's header does not list.`);
    }
  }
  const keys = rows.map((row) => table.key.map((k) => String(row[k])).join("/"));
  if (!table.keyPerGraph) {
    const held = await tx.query<{ row_key: string }>(
      `SELECT ${keyText(table, "x")} AS row_key FROM ${q(table.name)} x WHERE ${keyAmong(table, "x", 1)} LIMIT 5`,
      [keys]
    );
    if (held.length > 0) {
      throw new GraphExportError(
        "ROW_HERE_ALREADY",
        `Nothing was loaded: this deployment already holds ${table.name} row ${held.map((h) => h.row_key).join(", ")}. A row is loaded ` +
          "under the id it has in the file, so the file was probably loaded here before."
      );
    }
  }
  for (const column of table.selfReferences) {
    rows.forEach((row, i) => {
      if (row[column] != null) pointers.push({ key: keys[i]!, column, value: String(row[column]) });
    });
  }
  try {
    // A savepoint, so that the refusal can be read and reported: without
    // one the transaction's next statement would fail in its place.
    await tx.query(`SAVEPOINT graph_load_chunk`);
    const written = await tx.query<{ written: number }>(insertSql(table), [JSON.stringify(rows), JSON.stringify(options.labels)]);
    await tx.query(`RELEASE SAVEPOINT graph_load_chunk`);
    if (written.length !== rows.length) {
      throw new GraphExportError("NOT_AN_EXPORT", `Nothing was loaded: ${rows.length - written.length} ${table.name} rows could not be placed at a label.`);
    }
  } catch (err) {
    throw rowRefused(err, table.name, header) ?? err;
  }
}

async function setSelfReferences(
  tx: TxQuery,
  table: ReplicatedTable,
  pointers: Array<{ key: string; column: string; value: string }>,
  header: GraphExportHeader
): Promise<void> {
  for (const column of table.selfReferences) {
    const mine = pointers.filter((p) => p.column === column);
    for (let i = 0; i < mine.length; i += 1000) {
      const part = mine.slice(i, i + 1000);
      try {
        await tx.query(
          `UPDATE ${q(table.name)} t SET ${q(column)} = v.value::uuid
             FROM jsonb_to_recordset($1::jsonb) AS v(key text, value text)
            WHERE ${keyText(table, "t")} = v.key AND t.origin = 'local'`,
          [JSON.stringify(part)]
        );
      } catch (err) {
        throw rowRefused(err, table.name, header) ?? err;
      }
    }
  }
}

/**
 * A file's lines, read as they are asked for. Not readline: its interface
 * starts reading when it is made, and a line that arrives before the first
 * one is asked for is lost.
 */
export async function* fileLines(path: string): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of createReadStream(path, "utf8")) {
    rest += chunk as string;
    for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
      yield rest.slice(0, at);
      rest = rest.slice(at + 1);
    }
  }
  if (rest.length > 0) yield rest;
}

/**
 * Load an exported graph from its lines. Everything is checked before the
 * transaction commits, the hash and signature last, since they cover every
 * line: a file that fails writes nothing.
 */
export async function loadGraphExport(lines: AsyncIterable<string>, options: LoadOptions): Promise<LoadResult> {
  const hash = runningHash();
  const order = new Map(exportedTables().map((t, i) => [t.name, i]));
  let header: GraphExportHeader | null = null;
  let end: GraphExportEnd | null = null;
  let signed = false;
  const counts: Record<string, number> = {};

  const load = async (tx: TxQuery) => {
    let at = -1;
    let pointers: Array<{ key: string; column: string; value: string }> = [];
    let current: ReplicatedTable | null = null;
    const finishTable = async () => {
      if (current && pointers.length > 0) await setSelfReferences(tx, current, pointers, header!);
      pointers = [];
    };
    for await (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      if (line.length === 0) continue;
      if (end) throw new GraphExportError("NOT_AN_EXPORT", "Nothing was loaded: the file goes on after its last line.");
      if (!header) {
        header = readHeader(line);
        checkFits(header);
        await checkLabels(header, options.labels);
        hash.update(`${line}\n`, "utf8");
        continue;
      }
      const value = parseLine(line, "a line");
      if (value.end === true) {
        end = value as unknown as GraphExportEnd;
        continue;
      }
      hash.update(`${line}\n`, "utf8");
      const table = typeof value.table === "string" ? replicatedTable(value.table) : undefined;
      const index = table ? order.get(table.name) : undefined;
      if (!table || index === undefined || !Array.isArray(value.rows) || index < at) {
        throw new GraphExportError("NOT_AN_EXPORT", "Nothing was loaded: a line of the file names no table of a graph, or its tables are out of order.");
      }
      if (index !== at) {
        await finishTable();
        at = index;
        current = table;
      }
      const rows = value.rows as Array<Record<string, unknown>>;
      await writeChunk(tx, table, rows, options, header, pointers);
      counts[table.name] = (counts[table.name] ?? 0) + rows.length;
    }
    await finishTable();
    if (!header) throw new GraphExportError("NOT_AN_EXPORT", "Nothing was loaded: the file is empty.");
    if (!end) {
      throw new GraphExportError("DAMAGED", "Nothing was loaded: the file has no last line, so it was cut short.");
    }
    signed = checkEnd(end, hash.digest("hex"), header, options);
    if (options.dryRun) throw new DryRun();
  };

  try {
    await withSystemClearance(LOADER_REASON, () => withTransaction(load));
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return { header: header!, rows: counts, signed, written: !options.dryRun };
}
