/**
 * The document an artifact's Steward keeps (constitution §II.6, #488,
 * #1324): a model's neutral description of its gears, or the whole of an
 * artifact of no recurring kind.
 *
 * A document is markdown with the embeds a saved page uses (page-service.ts):
 * `[claim:<uuid>]` inline, `{{node <uuid>}}`, `{{nodes <uuid> ...}}` and
 * `{{decomposition <uuid>}}` on lines of their own. Whoever reads it sees each
 * embedded node as the graph holds it then (§II.6: "where an artifact presents
 * a node, it presents the node's judgment as the graph holds it"). Every node
 * it embeds is a 'draws_on' edge from the artifact, kept here beside it, so
 * propagation tells the artifact's Steward when one changes and
 * judgment_inputs records what a judgment was made against. A model's edges
 * are its components' and its document's together (model-service.ts calls
 * syncDocumentDrawsOn after either changes).
 *
 * One row for each artifact in each layer. A write replaces the body whole
 * and keeps the one it replaced in `history`. A draft given with a proposal
 * is written at revision 0 by the proposer and shown as the proposer's draft
 * until the Steward revises it.
 *
 * An artifact of no kind's specification is its words alone (with what it
 * does not cover, where it says), written here too. Its judgment is the
 * fidelity every artifact has.
 */
import { sameLabelOnly, writtenAtOwnLabel } from "../db/clearance.js";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { currentLabel, getUsageContext } from "../llm/usage-context.js";
import {
  ARTIFACT_DRAFT_MAX_CHARS,
  ARTIFACT_FIDELITIES,
  ARTIFACT_NOUNS,
  DOCUMENT_SUBTYPES,
  DRAWS_ON,
  type ArtifactFidelity,
  type ArtifactSubtype,
  type NodeKind,
} from "../schemas/kinds.js";
import { oneSpecForArtifactSql } from "./artifact-service.js";
import { getJudgmentInputs, recordJudgmentInputs } from "./judgment-inputs-service.js";
import { markSeveralInForce, recordMadeBeside } from "./judgment-version-service.js";
import { oneDefinitionForQuantitySql, oneForKeySql, refuseWhereHeldBelow } from "./layer-service.js";
import { publicGraphJudges, publicJudgmentMessage } from "./mirrored-node-service.js";
import { KindError, requireKind } from "./node-kind.js";
import { PAGE_MAX_BODY_CHARS, PAGE_MAX_DECOMPOSITIONS, PAGE_MAX_NODES, pageEmbeds } from "./page-service.js";

/** Bodies a document keeps of what it said before, newest first: as many as a saved page keeps. */
export const DOCUMENT_HISTORY_KEPT = 20;

/** Who wrote a document's current body. */
export type DocumentAuthor = "artifact_steward" | "proposer";

export interface DocumentHistoryEntry {
  revision: number;
  body: string;
  written_by: string;
  at: string;
}

/** One document for an artifact, for a read of artifact_documents aliased `alias`: the nearest layer's. */
export function oneDocumentSql(alias: string): string {
  return oneForKeySql("artifact_documents", alias, ["claim_id"]);
}

/** The subtype of an artifact's specification, read in a transaction. */
async function subtypeIn(tx: TxQuery, claimId: string): Promise<ArtifactSubtype | null> {
  const [row] = await tx.query<{ subtype: ArtifactSubtype }>(
    `SELECT subtype FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
    [claimId]
  );
  return row?.subtype ?? null;
}

/** An artifact whose Steward keeps a document: a model, or an artifact of no kind. */
async function requireDocumentArtifact(tx: TxQuery, claimId: string): Promise<ArtifactSubtype> {
  await requireKind(tx, claimId, "artifact");
  const subtype = await subtypeIn(tx, claimId);
  if (!subtype || !(DOCUMENT_SUBTYPES as readonly string[]).includes(subtype)) {
    throw new KindError(
      `Node ${claimId} is a ${subtype ? ARTIFACT_NOUNS[subtype] : "node with no specification"}; only a model and an artifact of no kind keep a document.`
    );
  }
  return subtype;
}

/**
 * Check what a document embeds: no more than a page may, and each an active
 * claim, quantity or question the graph holds. An artifact presents nodes
 * that hold judgments; it does not embed another artifact or itself.
 */
export async function checkDocumentEmbeds(
  tx: TxQuery,
  claimId: string,
  body: string
): Promise<string[]> {
  const embeds = pageEmbeds(body);
  if (embeds.ids.length > PAGE_MAX_NODES || embeds.decompositions.length > PAGE_MAX_DECOMPOSITIONS) {
    throw new KindError(
      `A document embeds at most ${PAGE_MAX_NODES} distinct nodes and ${PAGE_MAX_DECOMPOSITIONS} decompositions, as a page does; ` +
        `this one names ${embeds.ids.length} and ${embeds.decompositions.length}. State the rest as nodes of their own and link the ones that matter.`
    );
  }
  if (embeds.ids.includes(claimId.toLowerCase())) throw new KindError("A document does not embed its own artifact.");
  if (embeds.ids.length === 0) return [];
  const rows = await tx.query<{ id: string; kind: NodeKind; state: string }>(
    `SELECT id, kind, state FROM claims WHERE id = ANY($1::uuid[])`,
    [embeds.ids]
  );
  const byId = new Map(rows.map((r) => [r.id.toLowerCase(), r]));
  const missing = embeds.ids.filter((id) => byId.get(id)?.state !== "active");
  if (missing.length > 0) {
    throw new KindError(
      `The document embeds nodes the graph does not hold as active: ${missing.join(", ")}. Find or propose each with match_claim, or take it out.`
    );
  }
  const artifacts = embeds.ids.filter((id) => byId.get(id)?.kind === "artifact");
  if (artifacts.length > 0) {
    throw new KindError(
      `The document embeds other artifacts (${artifacts.join(", ")}). An artifact presents claims, quantities and questions; ` +
        `name another artifact in words, with its page, where the reader needs it.`
    );
  }
  return embeds.ids;
}

/** The nodes an artifact's current document embeds, at the run's label. */
async function documentEmbedsIn(tx: TxQuery, claimId: string): Promise<string[]> {
  const [doc] = await tx.query<{ body: string }>(
    `SELECT body FROM artifact_documents d WHERE claim_id = $1${oneDocumentSql("d")}`,
    [claimId]
  );
  return doc ? pageEmbeds(doc.body).ids : [];
}

/**
 * Keep a document artifact's 'draws_on' edges beside what it presents: the
 * nodes its document embeds and, for a model, its components. Only this
 * work's own edges are written or removed, as a case's are.
 */
export async function syncDocumentDrawsOn(tx: TxQuery, claimId: string, createdBy: string): Promise<void> {
  const label = currentLabel();
  const embedded = await documentEmbedsIn(tx, claimId);
  const components = await tx.query<{ node_id: string; statement: string }>(
    `SELECT DISTINCT ON (node_id) node_id, statement FROM model_components WHERE model_id = $1 ORDER BY node_id, created_at, id`,
    [claimId]
  );
  const why = new Map<string, string>();
  for (const id of embedded) why.set(id, "Presented in the artifact's document.");
  for (const c of components) why.set(c.node_id.toLowerCase(), c.statement);
  const wanted = [...why.keys()];
  for (const id of wanted) {
    // sameLabelOnly: the key holds the label, so an edge this conflicts with is this label's own.
    await tx.query(
      `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, relation_type, reasoning, created_by, sensitivity_label)
       SELECT $1, $2, '${DRAWS_ON}', $3, $4, $5
        WHERE NOT EXISTS (SELECT 1 FROM claim_relationships r
                           WHERE r.parent_claim_id = $1 AND r.child_claim_id = $2 AND r.relation_type = '${DRAWS_ON}')
       ON CONFLICT (parent_claim_id, child_claim_id, relation_type, sensitivity_label, origin) DO UPDATE
         SET reasoning = EXCLUDED.reasoning
       ${sameLabelOnly("claim_relationships")}`,
      [claimId, id, why.get(id)!, createdBy, label]
    );
  }
  await tx.query(
    `DELETE FROM claim_relationships r
      WHERE r.parent_claim_id = $1 AND r.relation_type = '${DRAWS_ON}' AND r.sensitivity_label = $2 AND r.origin = 'local'
        AND NOT (lower(r.child_claim_id::text) = ANY($3::text[]))`,
    [claimId, label, wanted]
  );
}

/**
 * Write a document artifact's body: a draft from a proposal (revision 0,
 * written once, when the artifact is minted) or its Steward's text. The
 * body it replaces is kept in its history.
 */
export async function writeDocumentIn(
  tx: TxQuery,
  input: { claimId: string; body: string; writtenBy: DocumentAuthor; fromPageId?: string | null; createdBy: string }
): Promise<{ revision: number }> {
  const body = input.body.trim();
  if (!body) throw new KindError("A document has a body.");
  const max = input.writtenBy === "proposer" ? ARTIFACT_DRAFT_MAX_CHARS : PAGE_MAX_BODY_CHARS;
  if (body.length > max) throw new KindError(`A document holds at most ${max} characters; this one is ${body.length}.`);
  await checkDocumentEmbeds(tx, input.claimId, body);
  await refuseWhereHeldBelow(
    tx.query.bind(tx),
    "artifact_documents",
    { claim_id: input.claimId },
    "this artifact's document",
    (message) => new KindError(message)
  );
  const label = currentLabel();
  const [prior] = await tx.query<{ body: string; revision: number; written_by: string; updated_at: Date; history: DocumentHistoryEntry[] }>(
    `SELECT body, revision, written_by, updated_at, history FROM artifact_documents
      WHERE claim_id = $1 AND sensitivity_label = $2 AND origin = 'local'`,
    [input.claimId, label]
  );
  const revision = input.writtenBy === "proposer" ? 0 : (prior?.revision ?? 0) + 1;
  const history: DocumentHistoryEntry[] = prior
    ? [
        { revision: prior.revision, body: prior.body, written_by: prior.written_by, at: new Date(prior.updated_at).toISOString() },
        ...(prior.history ?? []),
      ].slice(0, DOCUMENT_HISTORY_KEPT)
    : [];
  writtenAtOwnLabel(
    await tx.query<{ claim_id: string }>(
      `INSERT INTO artifact_documents (claim_id, body, revision, written_by, history, from_page_id, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       ON CONFLICT (claim_id, sensitivity_label, origin) DO UPDATE
         SET body = EXCLUDED.body, revision = EXCLUDED.revision, written_by = EXCLUDED.written_by,
             history = EXCLUDED.history, updated_at = now()
       ${sameLabelOnly("artifact_documents")}
       RETURNING claim_id`,
      [input.claimId, body, revision, input.writtenBy, JSON.stringify(history), input.fromPageId ?? null, label]
    ),
    "this artifact's document"
  );
  await syncDocumentDrawsOn(tx, input.claimId, input.createdBy);
  return { revision };
}

/** One replacement in a document: old_text found exactly once, replaced by new_text. */
export interface DocumentEdit {
  old_text: string;
  new_text: string;
}

/** Apply edits in order, each to the text as the one before left it. */
export function applyDocumentEdits(body: string, edits: DocumentEdit[]): string {
  let out = body;
  edits.forEach((e, i) => {
    if (!e.old_text) throw new KindError(`Edit ${i + 1} names no old_text to replace.`);
    const at = out.indexOf(e.old_text);
    if (at < 0) throw new KindError(`Edit ${i + 1}: old_text is not in the document as it stands. Read it again with get_claim.`);
    if (out.indexOf(e.old_text, at + 1) >= 0) {
      throw new KindError(`Edit ${i + 1}: old_text occurs more than once. Give enough of the text around it to name one place.`);
    }
    out = out.slice(0, at) + e.new_text + out.slice(at + e.old_text.length);
  });
  return out;
}

/**
 * The Steward writes its artifact's document: the whole body, or edits to
 * the body as it stands. Nothing is written if an edit cannot be applied.
 */
export async function writeArtifactDocument(input: {
  claimId: string;
  body?: string | null;
  edits?: DocumentEdit[] | null;
  createdBy: string;
}): Promise<{ revision: number; embeds: number }> {
  const hasBody = typeof input.body === "string" && input.body.trim() !== "";
  const hasEdits = Array.isArray(input.edits) && input.edits.length > 0;
  if (hasBody === hasEdits) throw new KindError("Give the whole body, or edits to the body as it stands: one of the two.");
  return withTransaction(async (tx) => {
    await requireDocumentArtifact(tx, input.claimId);
    let body = input.body ?? "";
    if (hasEdits) {
      const [current] = await tx.query<{ body: string }>(
        `SELECT body FROM artifact_documents d WHERE claim_id = $1${oneDocumentSql("d")}`,
        [input.claimId]
      );
      if (!current) throw new KindError("This artifact has no document yet: write its whole body first.");
      body = applyDocumentEdits(current.body, input.edits!);
    }
    const { revision } = await writeDocumentIn(tx, {
      claimId: input.claimId,
      body,
      writtenBy: "artifact_steward",
      createdBy: input.createdBy,
    });
    return { revision, embeds: pageEmbeds(body).ids.length };
  });
}

// ---------------------------------------------------------------------------
// An artifact of no recurring kind (#1324)
// ---------------------------------------------------------------------------

/** Write an artifact of no kind's specification: its words, and what it does not cover where it says. */
export async function writeOtherSpec(
  tx: TxQuery,
  claimId: string,
  statement: string,
  notCovered: string | null,
  createdBy: string
): Promise<void> {
  writtenAtOwnLabel(
    await tx.query<{ claim_id: string }>(
      `INSERT INTO artifact_specs (claim_id, subtype, statement, not_covered, created_by, sensitivity_label)
       VALUES ($1, 'other', $2, $3, $4, $5)
       ON CONFLICT (claim_id, sensitivity_label, origin) DO UPDATE
         SET statement = EXCLUDED.statement, not_covered = EXCLUDED.not_covered, updated_at = now()
       ${sameLabelOnly("artifact_specs")}
       RETURNING claim_id`,
      [claimId, statement, notCovered, createdBy, currentLabel()]
    ),
    "this artifact's specification"
  );
}

/**
 * Restate an artifact of no kind's specification under the same identity:
 * clearer words for what it is for and what it covers. Another purpose or
 * another scope is another artifact (§II.6), which the Steward says and the
 * Curator splits.
 */
export async function restateOtherSpec(input: {
  claimId: string;
  statement?: string | null;
  notCovered?: string | null;
  createdBy: string;
}): Promise<void> {
  await withTransaction(async (tx) => {
    await requireKind(tx, input.claimId, "artifact");
    const [current] = await tx.query<{ subtype: string; statement: string; not_covered: string | null }>(
      `SELECT subtype, statement, not_covered FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
      [input.claimId]
    );
    if (!current || current.subtype !== "other") throw new KindError(`Node ${input.claimId} is not an artifact of no recurring kind.`);
    await refuseWhereHeldBelow(tx.query.bind(tx), "artifact_specs", { claim_id: input.claimId }, "this artifact's specification", (m) => new KindError(m));
    const statement = input.statement?.trim() || current.statement;
    const notCovered = input.notCovered === undefined ? current.not_covered : input.notCovered?.trim() || null;
    await writeOtherSpec(tx, input.claimId, statement, notCovered, input.createdBy);
  });
}

/**
 * Record a document artifact's judgment as an artifact of no kind has it:
 * the fidelity every artifact has, and the texts. A model's judgment has
 * more (model-service.ts recordModelAssessment).
 */
export async function recordOtherAssessment(input: {
  claimId: string;
  fidelity: ArtifactFidelity;
  summary?: string | null;
  reasoningTrace: string;
  gaps?: string | null;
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
    throw new KindError("An incomplete artifact says what it is missing, in gaps.");
  }
  if (await publicGraphJudges(input.claimId)) throw new KindError(publicJudgmentMessage("An assessment of it"));
  return withTransaction(async (tx) => {
    const subtype = await requireDocumentArtifact(tx, input.claimId);
    if (subtype !== "other") throw new KindError("A model's judgment is recorded with update_model_assessment.");
    const [doc] = await tx.query(`SELECT 1 FROM artifact_documents d WHERE claim_id = $1${oneDocumentSql("d")}`, [input.claimId]);
    if (!doc && input.fidelity !== "ill_specified") throw new KindError("The artifact has no document to judge. Write it first (write_artifact_document), or judge it ill_specified with why.");
    return insertArtifactAssessment(tx, input, {});
  });
}

/** Insert an artifact's judgment, marking the one it replaces at this label as no longer current. */
export async function insertArtifactAssessment(
  tx: TxQuery,
  input: {
    claimId: string;
    fidelity: ArtifactFidelity;
    summary?: string | null;
    reasoningTrace: string;
    gaps?: string | null;
    confidence?: number | null;
    marginalYield?: number | null;
    model?: string | null;
    fundedByJobId?: string | null;
    trigger?: string | null;
    triggerContext?: string | null;
  },
  extra: {
    coherence?: string | null;
    coherenceBasis?: string | null;
    regimes?: unknown[];
    comparison?: string | null;
    headline?: string | null;
  }
): Promise<{ id: string }> {
  await tx.query(
    `UPDATE artifact_assessments SET is_current = false
      WHERE claim_id = $1 AND is_current = true AND sensitivity_label = $2`,
    [input.claimId, currentLabel()]
  );
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO artifact_assessments
       (claim_id, fidelity, summary, reasoning_trace, gaps, coherence, coherence_basis, regimes, comparison, headline,
        confidence, marginal_yield, model, funded_by_job_id, trigger, trigger_context, run_id, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
    [
      input.claimId,
      input.fidelity,
      input.summary ?? null,
      input.reasoningTrace,
      input.gaps ?? null,
      extra.coherence ?? null,
      extra.coherenceBasis ?? null,
      JSON.stringify(extra.regimes ?? []),
      extra.comparison ?? null,
      extra.headline ?? null,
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
}

// ---------------------------------------------------------------------------
// Reads (web/lib/types.ts DocumentView, OtherArtifactDetail)
// ---------------------------------------------------------------------------

export interface DocumentView {
  body: string;
  revision: number;
  /** "proposer" while the body is the draft that came with the proposal. */
  written_by: string;
  /** Whether the body is still the proposer's draft, which its Steward has not revised. */
  draft: boolean;
  updated_at: string;
  /** Earlier revisions, newest first: who wrote each and when, without their bodies. */
  history: Array<Omit<DocumentHistoryEntry, "body">>;
}

export async function getDocument(claimId: string): Promise<DocumentView | null> {
  const [row] = await rawQuery<{ body: string; revision: number; written_by: string; updated_at: Date; history: DocumentHistoryEntry[] }>(
    `SELECT body, revision, written_by, updated_at, history FROM artifact_documents d WHERE claim_id = $1${oneDocumentSql("d")}`,
    [claimId]
  );
  if (!row) return null;
  return {
    body: row.body,
    revision: row.revision,
    written_by: row.written_by,
    draft: row.written_by === "proposer",
    updated_at: new Date(row.updated_at).toISOString(),
    history: (row.history ?? []).map(({ revision, written_by, at }) => ({ revision, written_by, at })),
  };
}

/** A node an artifact presents, with the graph's own judgment of it. */
export interface PresentedNodeView {
  id: string;
  text: string;
  kind: NodeKind;
  status: string | null;
  credence: number | null;
  standing: string | null;
  estimate: unknown;
  /** A quantity's unit, with which its estimate is read. */
  unit: unknown;
  /** Its judgment moved after the artifact was last judged, or it joined the artifact since. */
  changed_since: boolean;
  judgments_in_force?: number;
}

export interface ArtifactAssessmentView {
  id: string;
  fidelity: ArtifactFidelity;
  summary: string | null;
  reasoning_trace: string;
  gaps: string | null;
  confidence: number | null;
  model: string | null;
  run_id: string | null;
  assessed_at: string;
}

/** What moved under an artifact's judgment since it was made, node by node (judgment-inputs-service.ts), as a list reads it. */
export async function movedSinceJudged(claimId: string, judged: boolean): Promise<{ moved: Set<string>; changed: number; recorded: boolean }> {
  const inputs = await getJudgmentInputs(claimId);
  const moved = new Set<string>();
  let removed = 0;
  if (judged && inputs?.recorded) {
    for (const p of inputs.premises) {
      if (p.relation !== DRAWS_ON) continue;
      if (p.state === "removed") removed += 1;
      else if (p.moved) moved.add(p.node_id);
    }
    for (const p of inputs.premises_added) if (p.relation === DRAWS_ON) moved.add(p.node_id);
  }
  return { moved, changed: moved.size + removed, recorded: !!inputs?.recorded };
}

/** The nodes an artifact draws on, with each one's judgment as the graph holds it. */
export async function presentedNodes(claimId: string, moved: Set<string>): Promise<PresentedNodeView[]> {
  const rows = await rawQuery<Omit<PresentedNodeView, "changed_since">>(
    `SELECT DISTINCT ON (c.id) c.id, c.text, c.kind, a.status, a.claim_credence AS credence, qa.standing, qe.estimate, qd.unit
       FROM claim_relationships r
       JOIN claims c ON c.id = r.child_claim_id AND c.state = 'active'
       LEFT JOIN assessments_in_force a ON a.claim_id = c.id
       LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id
       LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
       LEFT JOIN quantity_definitions qd ON qd.claim_id = c.id${oneDefinitionForQuantitySql("qd")}
      WHERE r.parent_claim_id = $1 AND r.relation_type = '${DRAWS_ON}'
      ORDER BY c.id`,
    [claimId]
  );
  const nodes = rows.map((r) => ({ ...r, changed_since: moved.has(r.id) }));
  await markSeveralInForce(nodes, (n) => n.id);
  return nodes;
}

export interface OtherSpecView {
  subtype: "other";
  /** The specification in words: what the artifact is for and what it covers. */
  statement: string;
  not_covered: string | null;
}

export interface OtherArtifactDetailView {
  spec: OtherSpecView | null;
  document: DocumentView | null;
  /** The nodes the document presents, with the graph's judgment of each. */
  nodes: PresentedNodeView[];
  fidelity: ArtifactFidelity | null;
  assessment: ArtifactAssessmentView | null;
  stale: boolean | null;
  changed_nodes: number;
}

export async function getOtherDetail(claimId: string): Promise<OtherArtifactDetailView> {
  const [[spec], [cur], document] = await Promise.all([
    rawQuery<OtherSpecView>(
      `SELECT subtype, statement, not_covered FROM artifact_specs s WHERE claim_id = $1 AND subtype = 'other'${oneSpecForArtifactSql("s")}`,
      [claimId]
    ),
    rawQuery<Omit<ArtifactAssessmentView, "assessed_at"> & { assessed_at: Date }>(
      `SELECT id, fidelity, summary, reasoning_trace, gaps, confidence, model, run_id, assessed_at
         FROM artifact_assessments_in_force WHERE claim_id = $1`,
      [claimId]
    ),
    getDocument(claimId),
  ]);
  const { moved, changed, recorded } = await movedSinceJudged(claimId, !!cur);
  return {
    spec: spec ?? null,
    document,
    nodes: await presentedNodes(claimId, moved),
    fidelity: cur?.fidelity ?? null,
    assessment: cur ? { ...cur, run_id: cur.run_id ?? null, assessed_at: new Date(cur.assessed_at).toISOString() } : null,
    stale: cur && recorded ? changed > 0 : null,
    changed_nodes: changed,
  };
}
