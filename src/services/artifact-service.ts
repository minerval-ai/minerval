/**
 * Artifacts (constitution §II.6, #845): nodes made from other nodes, judged
 * for fidelity rather than truth. Lists, here; safety cases are in
 * safety-case-service.ts.
 *
 * A list is a claims row of kind 'artifact' with:
 *   - its specification in artifact_specs: its words (what the list is for
 *     and what it covers), and the parts its
 *     Steward writes out from them (what it is for, what qualifies an
 *     entry, what is excluded, how entries are ordered). The specification
 *     is the list's identity: a list with other criteria is another list.
 *     A list is proposed like any node, through review and the Matcher
 *     (intake-service.ts), and minted by artifact-mint.ts.
 *   - its entries as claim_relationships edges with relation_type
 *     'draws_on', the list the parent and each entry the child, the edge's
 *     reasoning saying why the entry qualifies. Propagation already follows
 *     every edge upward, so a list hears when an entry changes, and
 *     judgment_inputs already records every edge under a node, so a list's
 *     judgment knows what it was made against. Nothing reads a 'draws_on'
 *     edge as support for or against either end: the list presents what it
 *     draws on (§II.6), and a finding it makes visible is recorded on the node
 *     it bears on.
 *   - its judgment in artifact_assessments: the fidelity, the order its
 *     entries are shown in, and the nodes considered and left out with why.
 *
 * Staleness is not a fidelity the Steward records: it is read, here, from
 * what changed under the judgment since it was made.
 */
import { sameLabelOnly, writtenAtOwnLabel } from "../db/clearance.js";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { currentLabel, getUsageContext } from "../llm/usage-context.js";
import {
  ARTIFACT_FIDELITIES,
  DRAWS_ON,
  leftOutSchema,
  listSpecSchema,
  type ArtifactFidelity,
  type LeftOut,
  type ListSpecInput,
  type NodeKind,
} from "../schemas/kinds.js";
import {
  movedSinceJudged,
  presentedNodes,
  type ArtifactAssessmentView,
  type PresentedNodeView,
} from "./artifact-document-service.js";
import { recordJudgmentInputs } from "./judgment-inputs-service.js";
import { recordMadeBeside } from "./judgment-version-service.js";
import { layered, lowerRowSql, oneForKeySql, refuseWhereHeldBelow } from "./layer-service.js";
import { publicGraphJudges, publicJudgmentMessage } from "./mirrored-node-service.js";
import { KindError, lockNodeKind, requireKind } from "./node-kind.js";
import { pageEmbeds } from "./page-service.js";

/** One specification for an artifact, for a read of artifact_specs aliased `alias`: the nearest layer's. */
export function oneSpecForArtifactSql(alias: string): string {
  return oneForKeySql("artifact_specs", alias, ["claim_id"]);
}

const refuseWhereALayerBelowHoldsIt = (tx: TxQuery, table: string, key: Record<string, unknown>, what: string) =>
  refuseWhereHeldBelow(tx.query.bind(tx), table, key, what, (message) => new KindError(message));

/** Parse a list's specification, with the refusal written for whoever sent it. */
export function parseListSpec(raw: unknown): ListSpecInput {
  const parsed = listSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KindError(
      "A list's specification needs purpose and inclusion, each a sentence or more: " +
        parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")
    );
  }
  return parsed.data;
}

/**
 * The words an artifact's identity is matched on (§II.6): its title, its
 * specification's words, and whatever parts of its structure are written.
 * The Matcher reads these beside each candidate's; the embedding of them is
 * what its search retrieves by.
 */
export function artifactIdentityText(title: string, statement: string, parts: string[] = []): string {
  return [title, statement, ...parts].map((t) => t.trim()).filter(Boolean).join("\n");
}

/** A list's parts, as lines for its identity text. */
export function listSpecLines(spec: Partial<ListSpecInput> | null | undefined): string[] {
  if (!spec) return [];
  return [
    spec.purpose ? `For: ${spec.purpose}` : "",
    spec.inclusion ? `Includes: ${spec.inclusion}` : "",
    spec.exclusion ? `Excludes: ${spec.exclusion}` : "",
    spec.entry_description ? `Entries: ${spec.entry_description}` : "",
  ].filter(Boolean);
}

/**
 * Write a list's specification: its words, and its parts where they are
 * written. A list proposed without its parts has its words alone until its
 * Steward writes the parts out (restateListSpec).
 */
export async function writeListSpec(
  tx: TxQuery,
  claimId: string,
  statement: string,
  spec: ListSpecInput | null,
  createdBy: string
): Promise<void> {
  writtenAtOwnLabel(
    await tx.query<{ claim_id: string }>(
      `INSERT INTO artifact_specs
         (claim_id, subtype, statement, purpose, inclusion, exclusion, ordering, entry_description, entry_fields, created_by, sensitivity_label)
       VALUES ($1, 'list', $2, $3, $4, $5, $6, $7, $8::text[], $9, $10)
       ON CONFLICT (claim_id, sensitivity_label, origin) DO UPDATE
         SET statement = EXCLUDED.statement, purpose = EXCLUDED.purpose, inclusion = EXCLUDED.inclusion,
             exclusion = EXCLUDED.exclusion, ordering = EXCLUDED.ordering,
             entry_description = EXCLUDED.entry_description, entry_fields = EXCLUDED.entry_fields,
             updated_at = now()
       ${sameLabelOnly("artifact_specs")}
       RETURNING claim_id`,
      [
        claimId,
        statement,
        spec?.purpose ?? null,
        spec?.inclusion ?? null,
        spec?.exclusion ?? null,
        spec?.ordering ?? null,
        spec?.entry_description ?? null,
        [...new Set((spec?.entry_fields ?? []).map((f) => f.trim()))],
        createdBy,
        currentLabel(),
      ]
    ),
    "this list's specification"
  );
}

/**
 * Restate a list's specification under the same identity: its parts
 * written out from its words, or clearer words for the same criteria, and
 * its words restated where `statement` is given. A change to what qualifies
 * makes another list (§II.6), which the Steward says in its reasoning and the
 * Curator splits.
 */
export async function restateListSpec(input: {
  claimId: string;
  spec: ListSpecInput;
  statement?: string | null;
  createdBy: string;
}): Promise<void> {
  const spec = parseListSpec(input.spec);
  await withTransaction(async (tx) => {
    await requireKind(tx, input.claimId, "artifact");
    await refuseWhereALayerBelowHoldsIt(tx, "artifact_specs", { claim_id: input.claimId }, "this list's specification");
    const [current] = await tx.query<{ statement: string }>(
      `SELECT statement FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
      [input.claimId]
    );
    const statement = input.statement?.trim() || current?.statement;
    if (!statement) throw new KindError(`Node ${input.claimId} has no specification to restate.`);
    await writeListSpec(tx, input.claimId, statement, spec, input.createdBy);
  });
}

async function entryFieldsOf(tx: TxQuery, claimId: string): Promise<string[] | null> {
  const [row] = await tx.query<{ entry_fields: string[] }>(
    `SELECT entry_fields FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
    [claimId]
  );
  return row ? row.entry_fields : null;
}

/** A value of one of an entry's fields. */
export type ListFieldValue = string | number | boolean | null;

/** Check what an entry's body embeds: each a node the graph holds as active, and not the list. */
async function checkEntryEmbeds(tx: TxQuery, listId: string, body: string): Promise<void> {
  const ids = pageEmbeds(body).ids;
  if (ids.length === 0) return;
  const rows = await tx.query<{ id: string; state: string }>(
    `SELECT id, state FROM claims WHERE id = ANY($1::uuid[])`,
    [ids]
  );
  const byId = new Map(rows.map((r) => [r.id.toLowerCase(), r]));
  const missing = ids.filter((id) => byId.get(id)?.state !== "active");
  if (missing.length > 0) {
    throw new KindError(
      `The entry embeds nodes the graph does not hold as active: ${missing.join(", ")}. Find or propose each with match_claim, or take it out.`
    );
  }
  if (ids.includes(listId.toLowerCase())) throw new KindError("An entry of a list does not embed the list itself.");
}

/**
 * Keep a list's 'draws_on' edges beside its entries: one for each node an
 * entry is, with the entry's note as its reasoning, and one for each node an
 * entry's body embeds. Only this label's own edges are written or removed.
 */
async function syncListDrawsOn(tx: TxQuery, listId: string, createdBy: string): Promise<void> {
  const label = currentLabel();
  const entries = await tx.query<{ node_id: string | null; name: string | null; body: string | null; note: string }>(
    `SELECT node_id, name, body, note FROM list_entries WHERE list_id = $1 ORDER BY created_at, id`,
    [listId]
  );
  const why = new Map<string, string>();
  for (const e of entries) {
    if (e.node_id) why.set(e.node_id.toLowerCase(), e.note);
  }
  for (const e of entries) {
    for (const id of e.body ? pageEmbeds(e.body).ids : []) {
      if (id === listId.toLowerCase() || why.has(id)) continue;
      why.set(id, `Presented in the entry ${e.name ? `"${e.name}"` : "of a node"}.`);
    }
  }
  for (const [id, reasoning] of why) {
    await tx.query(
      `UPDATE claim_relationships SET reasoning = $3
        WHERE parent_claim_id = $1 AND child_claim_id = $2 AND relation_type = '${DRAWS_ON}'
          AND sensitivity_label = $4 AND origin = 'local' AND reasoning <> $3`,
      [listId, id, reasoning, label]
    );
    // sameLabelOnly: the key holds the label, so an edge this conflicts with is this label's own.
    await tx.query(
      `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, relation_type, reasoning, created_by, sensitivity_label)
       SELECT $1, $2, '${DRAWS_ON}', $3, $4, $5
        WHERE NOT EXISTS (SELECT 1 FROM claim_relationships r
                           WHERE r.parent_claim_id = $1 AND r.child_claim_id = $2 AND r.relation_type = '${DRAWS_ON}')
       ON CONFLICT (parent_claim_id, child_claim_id, relation_type, sensitivity_label, origin) DO NOTHING`,
      [listId, id, reasoning, createdBy, label]
    );
  }
  await tx.query(
    `DELETE FROM claim_relationships r
      WHERE r.parent_claim_id = $1 AND r.relation_type = '${DRAWS_ON}' AND r.sensitivity_label = $2 AND r.origin = 'local'
        AND NOT (lower(r.child_claim_id::text) = ANY($3::text[]))`,
    [listId, label, [...why.keys()]]
  );
}

/**
 * Put an entry on a list, or change one (§II.6). An entry is a node of the
 * graph (nodeId), or a thing the graph holds no node for, named (name) and
 * described in a body of markdown that may embed nodes; either may carry
 * the list's fields. The note says, against the criteria, why the entry
 * qualifies. Given entryId, what is given replaces what the entry had and
 * the rest is kept.
 */
export async function writeListEntry(input: {
  artifactId: string;
  entryId?: string | null;
  nodeId?: string | null;
  name?: string | null;
  body?: string | null;
  fields?: Record<string, ListFieldValue> | null;
  note?: string | null;
  createdBy: string;
}): Promise<{ id: string }> {
  return withTransaction(async (tx) => {
    await requireKind(tx, input.artifactId, "artifact");
    const label = currentLabel();
    type EntryRow = { node_id: string | null; name: string | null; body: string | null; fields: Record<string, ListFieldValue>; note: string };
    let prior: EntryRow | null = null;
    if (input.entryId) {
      const [row] = await tx.query<EntryRow & { sensitivity_label: string; origin: string }>(
        `SELECT node_id, name, body, fields, note, sensitivity_label, origin FROM list_entries WHERE id = $1 AND list_id = $2`,
        [input.entryId, input.artifactId]
      );
      if (!row) throw new KindError(`Entry ${input.entryId} is not an entry of this list.`);
      if (row.origin !== "local" || row.sensitivity_label !== label) {
        throw new KindError(`Entry ${input.entryId} is held ${row.origin !== "local" ? "by the public graph" : `at ${row.sensitivity_label}`}; this work can change only its own entries.`);
      }
      prior = row;
    }
    // Given replaces what the entry had (null or "" clears it); omitted keeps it.
    const text = (given: string | null | undefined, had: string | null | undefined) =>
      given === undefined ? (had ?? null) : given?.trim() || null;
    const nodeId = text(input.nodeId, prior?.node_id);
    const name = text(input.name, prior?.name);
    const body = text(input.body, prior?.body);
    const fields = (input.fields === undefined ? prior?.fields : input.fields) ?? {};
    const note = (input.note ?? prior?.note ?? "").trim();
    if (!note) throw new KindError("Say why the entry meets the list's criteria, in note.");
    if (!nodeId && !name) throw new KindError("An entry is a node (node_id) or a thing named (name).");
    if (nodeId) {
      if (nodeId === input.artifactId) throw new KindError("A list is not an entry of itself.");
      await lockNodeKind(tx, nodeId);
      if (nodeId !== prior?.node_id) {
        await refuseWhereALayerBelowHoldsIt(tx, "list_entries", { list_id: input.artifactId, node_id: nodeId }, "this entry of the list");
      }
    }
    if (body) await checkEntryEmbeds(tx, input.artifactId, body);
    const named = await entryFieldsOf(tx, input.artifactId);
    const unknown = Object.keys(fields).filter((k) => !(named ?? []).includes(k));
    if (unknown.length > 0) {
      throw new KindError(
        `This list's entries carry ${named?.length ? `the fields ${named.join(", ")}` : "no fields"}; ${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not among them. ` +
          "A field the list needs is added to its specification first, with restate_list_spec."
      );
    }
    let id: string;
    if (input.entryId) {
      await tx.query(
        `UPDATE list_entries SET node_id = $2, name = $3, body = $4, fields = $5::jsonb, note = $6, updated_at = now()
          WHERE id = $1`,
        [input.entryId, nodeId, name, body, JSON.stringify(fields), note]
      );
      id = input.entryId;
    } else {
      const [row] = writtenAtOwnLabel(
        await tx.query<{ id: string }>(
          `INSERT INTO list_entries (list_id, node_id, name, body, fields, note, created_by, sensitivity_label)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
           ON CONFLICT (list_id, node_id, sensitivity_label, origin) WHERE node_id IS NOT NULL DO UPDATE
             SET name = EXCLUDED.name, body = EXCLUDED.body, fields = EXCLUDED.fields, note = EXCLUDED.note, updated_at = now()
           ${sameLabelOnly("list_entries")}
           RETURNING id`,
          [input.artifactId, nodeId, name, body, JSON.stringify(fields), note, input.createdBy, label]
        ),
        "this entry of the list"
      );
      id = row!.id;
    }
    await syncListDrawsOn(tx, input.artifactId, input.createdBy);
    return { id };
  });
}

/** Take an entry off a list. Whoever does says why, in the judgment's left_out or the decision log. */
export async function removeListEntry(input: { artifactId: string; entryId: string; createdBy?: string }): Promise<boolean> {
  return withTransaction(async (tx) => {
    await requireKind(tx, input.artifactId, "artifact");
    const [row] = await tx.query<{ sensitivity_label: string; origin: string }>(
      `SELECT sensitivity_label, origin FROM list_entries WHERE id = $1 AND list_id = $2`,
      [input.entryId, input.artifactId]
    );
    if (!row) return false;
    if (row.origin !== "local" || row.sensitivity_label !== currentLabel()) {
      throw new KindError(`Entry ${input.entryId} is held ${row.origin !== "local" ? "by the public graph" : `at ${row.sensitivity_label}`}; this work can take off only its own entries.`);
    }
    await tx.query(`DELETE FROM list_entries WHERE id = $1`, [input.entryId]);
    await syncListDrawsOn(tx, input.artifactId, input.createdBy ?? "artifact_steward");
    return true;
  });
}

async function entriesOf(tx: TxQuery, artifactId: string): Promise<Array<{ id: string; node_id: string | null }>> {
  return tx.query<{ id: string; node_id: string | null }>(
    `SELECT id, node_id FROM list_entries WHERE list_id = $1`,
    [artifactId]
  );
}

/**
 * Record a list's judgment: its fidelity to what it draws on under its
 * specification, the order its entries are shown in, and what was
 * considered and left out (§II.6).
 */
export async function recordListAssessment(input: {
  claimId: string;
  fidelity: ArtifactFidelity;
  summary?: string | null;
  reasoningTrace: string;
  gaps?: string | null;
  entryOrder?: string[];
  leftOut?: LeftOut;
  confidence?: number | null;
  marginalYield?: number | null;
  model?: string | null;
  fundedByJobId?: string | null;
  trigger?: string | null;
  triggerContext?: string | null;
}): Promise<{ id: string }> {
  if (!(ARTIFACT_FIDELITIES as readonly string[]).includes(input.fidelity)) {
    throw new KindError(`Unknown fidelity "${input.fidelity}"; one of ${ARTIFACT_FIDELITIES.join(", ")}.`);
  }
  if (!input.reasoningTrace.trim()) throw new KindError("An assessment records its reasoning");
  if (input.fidelity === "incomplete" && !input.gaps?.trim()) {
    throw new KindError("An incomplete list says what it is missing, in gaps.");
  }
  const leftOut = leftOutSchema.safeParse(input.leftOut ?? []);
  if (!leftOut.success) throw new KindError("left_out is a list of { node_id or name, reason }, each with a reason.");
  const order = [...new Set(input.entryOrder ?? [])];
  if (await publicGraphJudges(input.claimId)) throw new KindError(publicJudgmentMessage("An assessment of it"));
  return withTransaction(async (tx) => {
    await requireKind(tx, input.claimId, "artifact");
    const entries = await entriesOf(tx, input.claimId);
    const ids = new Set(entries.map((e) => e.id));
    const stray = order.filter((id) => !ids.has(id));
    if (stray.length > 0) {
      throw new KindError(`entry_order names ids that are not entries of this list: ${stray.join(", ")}. Each is an entry_id that write_list_entry returned.`);
    }
    const onList = new Set(entries.map((e) => e.node_id).filter((n): n is string => !!n));
    const both = leftOut.data.filter((l) => l.node_id && onList.has(l.node_id)).map((l) => l.node_id);
    if (both.length > 0) {
      throw new KindError(`A node is either on the list or left out of it, not both: ${both.join(", ")}.`);
    }
    await tx.query(
      `UPDATE artifact_assessments SET is_current = false
        WHERE claim_id = $1 AND is_current = true AND sensitivity_label = $2`,
      [input.claimId, currentLabel()]
    );
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO artifact_assessments
         (claim_id, fidelity, summary, reasoning_trace, gaps, entry_order, left_out, confidence, marginal_yield,
          model, funded_by_job_id, trigger, trigger_context, run_id, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [
        input.claimId,
        input.fidelity,
        input.summary ?? null,
        input.reasoningTrace,
        input.gaps ?? null,
        order,
        JSON.stringify(leftOut.data),
        input.confidence ?? null,
        input.marginalYield ?? null,
        input.model ?? null,
        input.fundedByJobId ?? null,
        input.trigger ?? null,
        input.triggerContext ?? null,
        getUsageContext().runId ?? null,
        currentLabel(),
      ]
    );
    await recordJudgmentInputs(tx.query, "artifact_assessment", row!.id, input.claimId);
    await recordMadeBeside(tx.query, "artifact_assessments", "artifact_assessment", row!.id, input.claimId);
    return { id: row!.id };
  });
}

// ---------------------------------------------------------------------------
// Reads, in the shape the API serves (web/lib/types.ts ListDetail).
// ---------------------------------------------------------------------------

export interface ListSpecView {
  subtype: "list";
  /** The specification in words: what the list is for and what it covers. */
  statement: string;
  /** The parts below are null until they are written out from the words. */
  purpose: string | null;
  inclusion: string | null;
  exclusion: string | null;
  ordering: string | null;
  /** What an entry is, in words. */
  entry_description: string | null;
  /** The fields each entry carries, in the order the list shows them. */
  entry_fields: string[];
}

export interface ListEntryView {
  /** The entry's own id, which entry_order names. */
  id: string;
  /** The node the entry is, whose card is in the detail's `nodes`; null for a thing the graph holds no node for. */
  node_id: string | null;
  name: string | null;
  /** Markdown with the embeds a saved page uses. */
  body: string | null;
  fields: Record<string, ListFieldValue>;
  /** Why it qualifies, in the Steward's words. */
  note: string;
  /** The entry, or a node it is or embeds, changed after the list was last judged, or it joined since: the list has not looked at it as it is. */
  changed_since: boolean;
  label?: string;
}

export interface ListLeftOutView {
  /** The node left out, or null where what was left out is named. */
  id: string | null;
  name: string | null;
  text: string | null;
  kind: NodeKind | null;
  reason: string;
}

export type ListAssessmentView = ArtifactAssessmentView;

export interface ListDetailView {
  spec: ListSpecView | null;
  fidelity: ArtifactFidelity | null;
  assessment: ListAssessmentView | null;
  entries: ListEntryView[];
  /** Every node the list draws on (entries that are nodes, and what entries embed), with the graph's judgment of each. */
  nodes: PresentedNodeView[];
  left_out: ListLeftOutView[];
  /**
   * Whether what the list draws on has moved since it was judged: an entry
   * changed, added or taken off, or a node it presents whose verdict moved.
   * Null when it has not been judged, or its judgment has no record to compare.
   */
  stale: boolean | null;
  /** How many entries moved, joined or left since the judgment. */
  changed_entries: number;
}

export async function getListSpec(claimId: string): Promise<ListSpecView | null> {
  const [row] = await rawQuery<ListSpecView>(
    `SELECT subtype, statement, purpose, inclusion, exclusion, ordering, entry_description, entry_fields
       FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
    [claimId]
  );
  return row ?? null;
}

export async function getListDetail(claimId: string): Promise<ListDetailView> {
  const [spec, current, entries] = await Promise.all([
    getListSpec(claimId),
    rawQuery<Omit<ListAssessmentView, "assessed_at"> & { assessed_at: Date; entry_order: string[]; left_out: LeftOut }>(
      `SELECT id, fidelity, summary, reasoning_trace, gaps, confidence, model, run_id, assessed_at,
              entry_order::text[] AS entry_order, left_out
         FROM artifact_assessments_in_force WHERE claim_id = $1`,
      [claimId]
    ),
    rawQuery<Omit<ListEntryView, "changed_since"> & { created_at: Date; updated_at: Date }>(
      // An entry of a node held at two layers is listed once, by the lowest layer's row (layer-service.ts).
      `SELECT e.id, e.node_id, e.name, e.body, e.fields, e.note, e.created_at, e.updated_at${
        layered() ? ", e.sensitivity_label AS label" : ""
      }
         FROM list_entries e
         LEFT JOIN claims c ON c.id = e.node_id
        WHERE e.list_id = $1 AND (e.node_id IS NULL OR c.state = 'active')${
          layered() ? ` AND (e.node_id IS NULL OR ${lowerRowSql("list_entries", "e", ["list_id", "node_id"])} IS NULL)` : ""
        }
        ORDER BY e.created_at, e.id`,
      [claimId]
    ),
  ]);
  const cur = current[0] ?? null;
  const { moved, removed, recorded } = await movedSinceJudged(claimId, !!cur);
  const assessedAt = cur ? new Date(cur.assessed_at).getTime() : null;
  const rank = new Map((cur?.entry_order ?? []).map((id, i) => [id, i]));
  const shown: ListEntryView[] = entries
    .map(({ created_at: _c, updated_at, ...e }) => {
      const drawn = [...(e.node_id ? [e.node_id] : []), ...(e.body ? pageEmbeds(e.body).ids : [])];
      const changed =
        drawn.some((id) => moved.has(id.toLowerCase()) || moved.has(id)) ||
        (assessedAt !== null && new Date(updated_at).getTime() > assessedAt);
      return { ...e, fields: e.fields ?? {}, changed_since: changed };
    })
    // The Steward's order first; an entry it has not placed (added since) after, in the order it joined.
    .sort((x, y) => (rank.get(x.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(y.id) ?? Number.MAX_SAFE_INTEGER));
  // An entry the judgment ordered that is no longer on the list left since.
  const present = new Set(entries.map((e) => e.id));
  const gone = (cur?.entry_order ?? []).filter((id) => !present.has(id)).length;
  const leftOutRaw = cur?.left_out ?? [];
  const leftOutIds = leftOutRaw.map((l) => l.node_id).filter((n): n is string => !!n);
  const leftOutNodes = leftOutIds.length
    ? await rawQuery<{ id: string; text: string; kind: NodeKind }>(
        `SELECT id, text, kind FROM claims WHERE id = ANY($1::uuid[])`,
        [leftOutIds]
      )
    : [];
  const byId = new Map(leftOutNodes.map((n) => [n.id, n]));
  const changed = shown.filter((e) => e.changed_since).length + Math.max(removed, gone);
  return {
    spec,
    fidelity: cur?.fidelity ?? null,
    assessment: cur
      ? {
          id: cur.id,
          fidelity: cur.fidelity,
          summary: cur.summary,
          reasoning_trace: cur.reasoning_trace,
          gaps: cur.gaps,
          confidence: cur.confidence,
          model: cur.model,
          run_id: cur.run_id ?? null,
          assessed_at: new Date(cur.assessed_at).toISOString(),
        }
      : null,
    entries: shown,
    nodes: await presentedNodes(claimId, moved),
    left_out: leftOutRaw.map((l) => ({
      id: l.node_id ?? null,
      name: l.name ?? null,
      text: l.node_id ? (byId.get(l.node_id)?.text ?? null) : null,
      kind: l.node_id ? (byId.get(l.node_id)?.kind ?? null) : null,
      reason: l.reason,
    })),
    stale: cur && recorded ? changed > 0 : null,
    changed_entries: changed,
  };
}
