/**
 * Views (constitution §II.6, #1807): an artifact made for another program
 * to read, such as a site that shows it. A claims row of kind 'artifact'
 * with its specification in artifact_specs (subtype 'view'), and in
 * view_versions a JSON Schema with content that matches it.
 *
 * What holds here:
 *
 *  - Content that does not match the schema is never stored
 *    (src/schemas/view-schema.ts).
 *  - Both are the Steward's. A proposer normally gives the schema, and the
 *    Steward may replace it, which makes a new version with its reason. The
 *    version replaced keeps the last content that matched it, and the
 *    judgments of its nodes as they stood, so that a program reading that
 *    form is not broken and is told it reads a superseded one.
 *  - A node in the content is held by its id alone and filled in when the
 *    view is read (§II.6: "where an artifact presents a node, it presents
 *    the node's judgment as the graph holds it"). Each is a 'draws_on' edge,
 *    so a change in one reaches the Steward as it does for a document.
 */
import { sameLabelOnly, writtenAtOwnLabel } from "../db/clearance.js";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import { currentLabel } from "../llm/usage-context.js";
import type { ArtifactFidelity, ArtifactSubtype } from "../schemas/kinds.js";
import {
  applyContentEdits,
  checkContent,
  mapNodes,
  nodesIn,
  parseViewSchema,
  schemaOutline,
  servedSchema,
  type ContentEdit,
  type FilledNode,
  type Json,
  type JsonObject,
  type ViewNode,
} from "../schemas/view-schema.js";
import {
  insertArtifactAssessment,
  keepDrawsOn,
  movedSinceJudged,
  presentedNodes,
  requireAssessable,
  type ArtifactAssessmentView,
  type PresentedNodeView,
} from "./artifact-document-service.js";
import { oneSpecForArtifactSql } from "./artifact-service.js";
import { resolveClaimId } from "./claim-alias-service.js";
import { oneDefinitionForQuantitySql, oneForKeySql, refuseWhereHeldBelow } from "./layer-service.js";
import { KindError, requireKind } from "./node-kind.js";

type Query = <R>(text: string, params?: unknown[]) => Promise<R[]>;

/** A view's versions for a read of view_versions aliased `alias`: the nearest layer's. */
function oneLayerSql(alias: string): string {
  return oneForKeySql("view_versions", alias, ["claim_id"]);
}

const nodeUrl = (id: string): string => `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/claims/${id}`;

interface VersionRow {
  version: number;
  json_schema: JsonObject;
  reason: string | null;
  content: Json;
  revision: number;
  content_at: Date | null;
  superseded_at: Date | null;
  superseded_nodes: Record<string, ViewNode> | null;
  created_at: Date;
}

const VERSION_COLUMNS =
  "v.version, v.json_schema, v.reason, v.content, v.revision, v.content_at, v.superseded_at, v.superseded_nodes, v.created_at";

/** One version of a view, the current one where none is named. */
async function versionOf(query: Query, claimId: string, version?: number): Promise<VersionRow | null> {
  const [row] = await query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM view_versions v
      WHERE v.claim_id = $1 AND ($2::int IS NULL OR v.version = $2)${oneLayerSql("v")}
      ORDER BY v.version DESC LIMIT 1`,
    [claimId, version ?? null]
  );
  return row ?? null;
}

async function subtypeOf(query: Query, claimId: string): Promise<ArtifactSubtype | null> {
  const [row] = await query<{ subtype: ArtifactSubtype }>(
    `SELECT subtype FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
    [claimId]
  );
  return row?.subtype ?? null;
}

/** Whether a node the reader reads is a view. */
export async function isView(claimId: string): Promise<boolean> {
  return (await subtypeOf(rawQuery, claimId)) === "view";
}

async function requireView(tx: TxQuery, claimId: string): Promise<void> {
  await requireKind(tx, claimId, "artifact");
  if ((await subtypeOf(tx.query, claimId)) !== "view") throw new KindError(`Node ${claimId} is not a view.`);
}

/**
 * The nodes named, by the id each was named with, as the graph holds them
 * now. A node merged since is the one it was merged into, and says so.
 */
export async function loadNodes(query: Query, ids: string[]): Promise<Map<string, ViewNode>> {
  if (ids.length === 0) return new Map();
  const { rows, survivors } = await readNodes(query, ids);
  const out = new Map<string, ViewNode>();
  for (const id of ids) {
    const survivor = survivors.get(id);
    const at = survivor?.id ?? id;
    const r = rows.get(at);
    out.set(id, {
      id: at,
      resolved_from: survivor ? { id, stance_relation: survivor.stance_relation } : null,
      kind: r?.kind ?? null,
      text: r?.text ?? null,
      state: r?.state ?? "unavailable",
      url: nodeUrl(at),
      status: r?.status ?? null,
      credence: r?.credence ?? null,
      estimate: r?.estimate ?? null,
      unit: r?.unit ?? null,
      standing: r?.standing ?? null,
      fidelity: r?.fidelity ?? null,
    });
  }
  return out;
}

type NodeRow = Omit<ViewNode, "resolved_from" | "url" | "state"> & { state: string; merged_into: string | null };

async function readNodes(
  query: Query,
  ids: string[]
): Promise<{ rows: Map<string, NodeRow>; survivors: Map<string, { id: string; stance_relation: string | null }> }> {
  const read = async (wanted: string[]): Promise<NodeRow[]> =>
    query<NodeRow>(
      `SELECT DISTINCT ON (c.id) c.id, c.text, c.kind, c.state, c.merged_into, a.status, a.claim_credence AS credence,
              qa.standing, qe.estimate, qd.unit, aa.fidelity
         FROM claims c
         LEFT JOIN assessments_in_force a ON a.claim_id = c.id
         LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id
         LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
         LEFT JOIN artifact_assessments_in_force aa ON aa.claim_id = c.id
         LEFT JOIN quantity_definitions qd ON qd.claim_id = c.id${oneDefinitionForQuantitySql("qd")}
        WHERE c.id = ANY($1::uuid[])
        ORDER BY c.id`,
      [wanted]
    );
  const rows = new Map((await read(ids)).map((r) => [r.id, r]));
  const survivors = new Map<string, { id: string; stance_relation: string | null }>();
  for (const r of [...rows.values()].filter((r) => r.merged_into)) {
    const to = await resolveClaimId(r.id);
    if (to?.resolvedFrom) survivors.set(r.id, { id: to.id, stance_relation: to.resolvedFrom.stance_relation });
  }
  const more = [...new Set([...survivors.values()].map((s) => s.id))].filter((id) => !rows.has(id));
  if (more.length > 0) for (const r of await read(more)) rows.set(r.id, r);
  return { rows, survivors };
}

/** Content with each node filled in, and which of its values those are. */
function fill(content: Json, nodes: ReadonlyMap<string, ViewNode>): { data: Json; filled: Map<Json, FilledNode> } {
  const filled = new Map<Json, FilledNode>();
  const data = mapNodes(content, (id) => {
    const node = nodes.get(id);
    if (!node) throw new KindError(`The graph holds no node ${id}.`);
    // A value of its own for each place, so that each place is checked.
    const value = { ...node } as unknown as JsonObject;
    filled.set(value, { kind: node.kind });
    return value;
  });
  return { data, filled };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Write a newly minted view's specification, and its first schema where the proposer gave one. */
export async function writeViewSpec(
  tx: TxQuery,
  claimId: string,
  statement: string,
  schema: JsonObject | null,
  createdBy: string
): Promise<void> {
  writtenAtOwnLabel(
    await tx.query<{ claim_id: string }>(
      `INSERT INTO artifact_specs (claim_id, subtype, statement, created_by, sensitivity_label)
       VALUES ($1, 'view', $2, $3, $4)
       ON CONFLICT (claim_id, sensitivity_label, origin) DO UPDATE SET statement = EXCLUDED.statement, updated_at = now()
       ${sameLabelOnly("artifact_specs")}
       RETURNING claim_id`,
      [claimId, statement, createdBy, currentLabel()]
    ),
    "this view's specification"
  );
  if (schema) await insertVersion(tx, claimId, 1, parseViewSchema(schema), null, createdBy);
}

async function insertVersion(
  tx: TxQuery,
  claimId: string,
  version: number,
  schema: JsonObject,
  reason: string | null,
  createdBy: string
): Promise<void> {
  await tx.query(
    `INSERT INTO view_versions (claim_id, version, json_schema, reason, created_by, sensitivity_label)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
    [claimId, version, JSON.stringify(schema), reason, createdBy, currentLabel()]
  );
}

const refuseBelow = (tx: TxQuery, table: string, claimId: string, what: string) =>
  refuseWhereHeldBelow(tx.query.bind(tx), table, { claim_id: claimId }, what, (message) => new KindError(message));

/** Restate a view's specification in clearer words, under the same identity (§II.6). */
export async function restateViewSpec(input: { claimId: string; statement: string; createdBy: string }): Promise<void> {
  const statement = input.statement.trim();
  if (!statement) throw new KindError("Give the specification's words.");
  await withTransaction(async (tx) => {
    await requireView(tx, input.claimId);
    await refuseBelow(tx, "artifact_specs", input.claimId, "this view's specification");
    await writeViewSpec(tx, input.claimId, statement, null, input.createdBy);
  });
}

export interface WriteViewResult {
  version: number;
  revision: number;
  nodes: number;
  /** The version this write replaced, where it replaced one. */
  superseded: number | null;
}

/**
 * The Steward writes its view: a schema, content, edits to the content as it
 * stands, or a schema with either. Content is checked against the schema
 * that will hold it, and nothing is written unless it matches. A schema that
 * differs from the current one makes a new version, and the content as it
 * stands goes with it where none is given.
 */
export async function writeView(input: {
  claimId: string;
  schema?: unknown;
  /** Why the schema changes; needed when it replaces one. */
  schemaReason?: string | null;
  content?: Json;
  edits?: ContentEdit[] | null;
  createdBy: string;
}): Promise<WriteViewResult> {
  const hasContent = input.content !== undefined;
  const hasEdits = Array.isArray(input.edits) && input.edits.length > 0;
  if (hasContent && hasEdits) throw new KindError("Give the whole content, or edits to it as it stands, and not both.");
  const given = input.schema == null ? null : parseViewSchema(input.schema);
  if (!given && !hasContent && !hasEdits) throw new KindError("Give a schema, content, or edits to the content.");
  const written = await withTransaction(async (tx) => {
    await requireView(tx, input.claimId);
    await refuseBelow(tx, "view_versions", input.claimId, "this view's content");
    const label = currentLabel();
    const current = await versionOf(tx.query, input.claimId);
    if (!current && !given) throw new KindError("This view has no schema yet: give one, with the content or before it.");
    const [same] = current && given
      ? await tx.query<{ same: boolean }>(`SELECT $1::jsonb = $2::jsonb AS same`, [JSON.stringify(given), JSON.stringify(current.json_schema)])
      : [];
    const changes = given !== null && !same?.same;
    const reason = input.schemaReason?.trim() || null;
    if (changes && current && !reason) {
      throw new KindError("A schema that replaces another needs schema_reason: programs reading the earlier form are shown why it changed.");
    }
    const schema = changes ? given! : current!.json_schema;

    const standing = current && current.revision > 0 ? current.content : undefined;
    let content: Json | undefined = hasContent ? input.content : standing;
    if (hasEdits) {
      if (standing === undefined) throw new KindError("This view has no content yet: write the whole of it first.");
      content = applyContentEdits(standing, input.edits!);
    }

    let nodes = 0;
    if (content !== undefined) {
      const ids = nodesIn(content);
      nodes = ids.length;
      const held = await loadNodes(tx.query, ids);
      const gone = ids.filter((id) => held.get(id)?.state !== "active" || held.get(id)?.resolved_from);
      // A node that stood when it was written and has since been merged or
      // retired is refused too: the Steward is writing the view now.
      if (gone.length > 0) {
        throw new KindError(
          `The content names nodes the graph does not hold as active: ${gone
            .map((id) => (held.get(id)?.resolved_from ? `${id} (merged into ${held.get(id)!.id})` : id))
            .join(", ")}. Find each with match_claim or mint it with propose_node, or take it out.`
        );
      }
      if (ids.includes(input.claimId.toLowerCase())) throw new KindError("A view does not present itself.");
      const { data, filled } = fill(content, held);
      const failures = checkContent(schema, data, filled);
      if (failures.length > 0) {
        throw new KindError(
          `Nothing was written: the content${hasContent || hasEdits ? "" : " as it stands"} does not match the schema.\n- ${failures.join("\n- ")}`
        );
      }
    }

    const version = changes ? (current?.version ?? 0) + 1 : current!.version;
    if (changes) {
      if (current) {
        const frozen = current.revision > 0 ? await loadNodes(tx.query, nodesIn(current.content)) : new Map<string, ViewNode>();
        await tx.query(
          `UPDATE view_versions SET superseded_at = now(), superseded_nodes = $3::jsonb, updated_at = now()
            WHERE claim_id = $1 AND version = $2 AND sensitivity_label = $4 AND origin = 'local'`,
          [input.claimId, current.version, JSON.stringify(Object.fromEntries(frozen)), label]
        );
      }
      await insertVersion(tx, input.claimId, version, schema, current ? reason : null, input.createdBy);
    }
    let revision = changes ? 0 : current!.revision;
    if (content !== undefined && (changes || hasContent || hasEdits)) {
      revision += 1;
      await tx.query(
        `UPDATE view_versions SET content = $3::jsonb, revision = $4, content_at = now(), updated_at = now()
          WHERE claim_id = $1 AND version = $2 AND sensitivity_label = $5 AND origin = 'local'`,
        [input.claimId, version, JSON.stringify(content), revision, label]
      );
      await keepDrawsOn(tx, input.claimId, nodesIn(content), "Presented in the view's content.", input.createdBy);
    }
    return { version, revision, nodes, superseded: changes && current ? current.version : null };
  });
  await tellFollowers(input.claimId);
  return written;
}

/** Whoever follows the view by webhook has news (docs/events.md). */
async function tellFollowers(claimId: string): Promise<void> {
  const { wakeWebhooksOnView } = await import("./event-webhook-service.js");
  await wakeWebhooksOnView(claimId);
}

/** Record a view's judgment: the fidelity every artifact has, and the texts. */
export async function recordViewAssessment(input: Parameters<typeof insertArtifactAssessment>[1]): Promise<{ id: string }> {
  await requireAssessable(input);
  const recorded = await withTransaction(async (tx) => {
    await requireView(tx, input.claimId);
    const current = await versionOf(tx.query, input.claimId);
    if (!(current && current.revision > 0) && input.fidelity !== "ill_specified") {
      throw new KindError("The view has no content to judge. Write it first (write_view), or judge it ill_specified with why.");
    }
    return insertArtifactAssessment(tx, input, {});
  });
  await tellFollowers(input.claimId);
  return recorded;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** One schema a view has carried, without its content. */
export interface ViewVersionSummary {
  version: number;
  /** Why it replaced the version before it. */
  reason: string | null;
  created_at: string;
  superseded_at: string | null;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

async function versionsOf(claimId: string): Promise<ViewVersionSummary[]> {
  const rows = await rawQuery<Pick<VersionRow, "version" | "reason" | "created_at" | "superseded_at">>(
    `SELECT v.version, v.reason, v.created_at, v.superseded_at FROM view_versions v
      WHERE v.claim_id = $1${oneLayerSql("v")} ORDER BY v.version DESC`,
    [claimId]
  );
  return rows.map((r) => ({
    version: r.version,
    reason: r.reason,
    created_at: iso(r.created_at)!,
    superseded_at: iso(r.superseded_at),
  }));
}

/** A version's content as a reader is given it; null where its Steward has not written it. */
async function dataOf(v: VersionRow): Promise<Json> {
  if (v.revision === 0) return null;
  const nodes = v.superseded_nodes
    ? // Their addresses are this site's now, whatever they were then, or on the graph this was mirrored from.
      new Map(Object.entries(v.superseded_nodes).map(([id, n]) => [id, { ...n, url: nodeUrl(n.id) }]))
    : await loadNodes(rawQuery, nodesIn(v.content));
  return fill(v.content, nodes).data;
}

export interface ViewDetailView {
  spec: { statement: string } | null;
  /** The current schema as its Steward writes it, with the graph's keyword for a node's place. Null until one is written. */
  schema: JsonObject | null;
  schema_version: number | null;
  /** The content, each node filled in. */
  data: Json;
  revision: number;
  written_at: string | null;
  versions: ViewVersionSummary[];
  nodes: PresentedNodeView[];
  fidelity: ArtifactFidelity | null;
  assessment: ArtifactAssessmentView | null;
  stale: boolean | null;
  changed_nodes: number;
}

async function judgmentOf(claimId: string): Promise<{
  assessment: ArtifactAssessmentView | null;
  stale: boolean | null;
  changed: number;
  moved: Set<string>;
}> {
  const [cur] = await rawQuery<Omit<ArtifactAssessmentView, "assessed_at"> & { assessed_at: Date }>(
    `SELECT id, fidelity, summary, reasoning_trace, gaps, confidence, model, run_id, assessed_at
       FROM artifact_assessments_in_force WHERE claim_id = $1`,
    [claimId]
  );
  const { moved, changed, recorded } = await movedSinceJudged(claimId, !!cur);
  return {
    assessment: cur ? { ...cur, run_id: cur.run_id ?? null, assessed_at: iso(cur.assessed_at)! } : null,
    stale: cur && recorded ? changed > 0 : null,
    changed,
    moved,
  };
}

/** A view as a read of its node serves it. */
export async function getViewDetail(claimId: string): Promise<ViewDetailView> {
  const [[spec], current, versions, judgment] = await Promise.all([
    rawQuery<{ statement: string }>(
      `SELECT statement FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
      [claimId]
    ),
    versionOf(rawQuery, claimId),
    versionsOf(claimId),
    judgmentOf(claimId),
  ]);
  return {
    spec: spec ? { statement: spec.statement } : null,
    schema: current?.json_schema ?? null,
    schema_version: current?.version ?? null,
    data: current ? await dataOf(current) : null,
    revision: current?.revision ?? 0,
    written_at: iso(current?.content_at ?? null),
    versions,
    nodes: await presentedNodes(claimId, judgment.moved),
    fidelity: judgment.assessment?.fidelity ?? null,
    assessment: judgment.assessment,
    stale: judgment.stale,
    changed_nodes: judgment.changed,
  };
}

/** What a program that reads a view is given (GET /claims/:claim_id/view). */
export interface ViewContent {
  id: string;
  title: string;
  page_url: string;
  schema_version: number;
  /** Set where a later version replaced this one, with why. `data` is then what it said when it was replaced. */
  superseded: { at: string; by_version: number; current_version: number; reason: string | null } | null;
  /** How many times this version's content has been written; 0 where its Steward has not written it. */
  revision: number;
  written_at: string | null;
  /** The view's current judgment. On a superseded version, null: the judgment is of the view as it stands. */
  fidelity: ArtifactFidelity | null;
  assessed_at: string | null;
  /** Whether a node the view draws on has moved since it was judged; null where that is not known. */
  stale: boolean | null;
  data: Json;
}

/** A view's content at a version, the current one where none is named. Null where there is no such view or version. */
export async function getViewContent(claimId: string, version?: number): Promise<ViewContent | null> {
  const [node] = await rawQuery<{ text: string }>(
    `SELECT c.text FROM claims c JOIN artifact_specs s ON s.claim_id = c.id
      WHERE c.id = $1 AND s.subtype = 'view'${oneSpecForArtifactSql("s")}`,
    [claimId]
  );
  if (!node) return null;
  const row = await versionOf(rawQuery, claimId, version);
  if (!row) return null;
  let superseded: ViewContent["superseded"] = null;
  if (row.superseded_at) {
    const versions = await versionsOf(claimId);
    superseded = {
      at: iso(row.superseded_at)!,
      by_version: row.version + 1,
      current_version: versions[0]?.version ?? row.version,
      reason: versions.find((v) => v.version === row.version + 1)?.reason ?? null,
    };
  }
  const judgment = superseded ? null : await judgmentOf(claimId);
  return {
    id: claimId,
    title: node.text,
    page_url: nodeUrl(claimId),
    schema_version: row.version,
    superseded,
    revision: row.revision,
    written_at: iso(row.content_at),
    fidelity: judgment?.assessment?.fidelity ?? null,
    assessed_at: judgment?.assessment?.assessed_at ?? null,
    stale: judgment?.stale ?? null,
    data: await dataOf(row),
  };
}

/** The current version as its Steward wrote it, its nodes by id: what a release of the view is made from. Null where there is none. */
export async function getViewSource(claimId: string): Promise<{ version: number; schema: JsonObject; reason: string | null; created_at: Date; content: Json; revision: number; written_at: Date | null } | null> {
  const row = (await isView(claimId)) ? await versionOf(rawQuery, claimId) : null;
  return row
    ? { version: row.version, schema: row.json_schema, reason: row.reason, created_at: row.created_at, content: row.content, revision: row.revision, written_at: row.revision > 0 ? row.content_at : null }
    : null;
}

/** The schema `data` matches at a version, as standard JSON Schema. Null where there is no such version. */
export async function getViewSchema(claimId: string, version?: number): Promise<JsonObject | null> {
  if (!(await isView(claimId))) return null;
  const row = await versionOf(rawQuery, claimId, version);
  return row ? servedSchema(row.json_schema) : null;
}

/** What each view named holds, in a line, for the Matcher: a form asked for is evidence of the use it serves (§II.6). */
export async function viewOutlines(claimIds: string[]): Promise<Map<string, string>> {
  if (claimIds.length === 0) return new Map();
  const rows = await rawQuery<{ claim_id: string; json_schema: JsonObject }>(
    `SELECT DISTINCT ON (v.claim_id) v.claim_id, v.json_schema FROM view_versions v
      WHERE v.claim_id = ANY($1::uuid[])${oneLayerSql("v")} ORDER BY v.claim_id, v.version DESC`,
    [claimIds]
  );
  return new Map(rows.map((r) => [r.claim_id, schemaOutline(r.json_schema)]));
}

