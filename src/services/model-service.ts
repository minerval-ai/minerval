/**
 * Models (constitution §II.6, #488): the third artifact kind with a suggested
 * structure, after lists and safety cases.
 *
 * A model is an explicit account of how something works, or how it is
 * understood to work: it names the moving parts, says how they interact, and
 * explains or predicts something as a result. It is a claims row of kind
 * 'artifact' with:
 *   - its specification in artifact_specs (subtype 'model'): its words, and
 *     the phenomenon it accounts for with whether it describes or prescribes
 *     (which come together), who holds it, and what it does not claim to
 *     account for. Two descriptions are one model when they posit the same
 *     gears; the Matcher decides.
 *   - its neutral description in artifact_documents, the document its
 *     Steward keeps (artifact-document-service.ts).
 *   - its components in model_components: the nodes its gears are, each with
 *     its role (mechanism, assumption, prediction, scope condition) and what
 *     the model needs of it. Each node keeps its own Steward and assessment.
 *   - its relations to other models in model_relations: rival, refines,
 *     special case of, variant of.
 *   - a 'draws_on' edge to each component and each node the description
 *     embeds, kept beside them (syncDocumentDrawsOn).
 *   - its judgment in artifact_assessments: the fidelity every artifact has,
 *     which for a model says whether its description is faithful to the model
 *     as held (neither strawman nor sanewash); its coherence; its adequacy in
 *     each regime it is used for; how it stands among its rivals; and a
 *     headline only where one is honest.
 *
 * Nothing here is computed over the graph. A model's components are claims
 * with statuses; whether the model is adequate in a regime is its Steward's
 * judgment, made with those statuses in view and not summed from them.
 */
import { sameLabelOnly, writtenAtOwnLabel } from "../db/clearance.js";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { currentLabel } from "../llm/usage-context.js";
import {
  ARTIFACT_FIDELITIES,
  MODEL_COHERENCES,
  MODEL_COMPONENT_ROLES,
  MODEL_HEADLINES,
  MODEL_RELATIONS,
  modelRegimesSchema,
  modelSpecSchema,
  type ArtifactFidelity,
  type ModelAdequacy,
  type ModelCoherence,
  type ModelComponentRole,
  type ModelHeadline,
  type ModelOrientation,
  type ModelRegime,
  type ModelRelation,
  type ModelSpecInput,
  type NodeKind,
} from "../schemas/kinds.js";
import { oneSpecForArtifactSql } from "./artifact-service.js";
import {
  getDocument,
  insertArtifactAssessment,
  oneDocumentSql,
  movedSinceJudged,
  presentedNodes,
  syncDocumentDrawsOn,
  type ArtifactAssessmentView,
  type DocumentView,
  type PresentedNodeView,
} from "./artifact-document-service.js";
import { refuseWhereHeldBelow } from "./layer-service.js";
import { publicGraphJudges, publicJudgmentMessage } from "./mirrored-node-service.js";
import { KindError, requireKind } from "./node-kind.js";

/** Parse a model's specification parts, with the refusal written for whoever sent it. */
export function parseModelSpec(raw: unknown): ModelSpecInput {
  const parsed = modelSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new KindError(
      "A model's specification names the phenomenon it accounts for and whether it describes or prescribes (descriptive or prescriptive): " +
        parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")
    );
  }
  return parsed.data;
}

/** A model's parts, as lines for its identity text (artifactIdentityText). */
export function modelSpecLines(spec: Partial<ModelSpecInput> | null | undefined): string[] {
  if (!spec) return [];
  return [
    spec.phenomenon ? `Accounts for: ${spec.phenomenon}` : "",
    spec.orientation ? `Orientation: ${spec.orientation}` : "",
    spec.held_by ? `Held by: ${spec.held_by}` : "",
    spec.not_covered ? `Does not cover: ${spec.not_covered}` : "",
  ].filter(Boolean);
}

/** Write a model's specification: its words, and its parts where they are written. */
export async function writeModelSpec(
  tx: TxQuery,
  claimId: string,
  statement: string,
  spec: ModelSpecInput | null,
  createdBy: string
): Promise<void> {
  writtenAtOwnLabel(
    await tx.query<{ claim_id: string }>(
      `INSERT INTO artifact_specs (claim_id, subtype, statement, phenomenon, orientation, held_by, not_covered, created_by, sensitivity_label)
       VALUES ($1, 'model', $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (claim_id, sensitivity_label, origin) DO UPDATE
         SET statement = EXCLUDED.statement, phenomenon = EXCLUDED.phenomenon, orientation = EXCLUDED.orientation,
             held_by = EXCLUDED.held_by, not_covered = EXCLUDED.not_covered, updated_at = now()
       ${sameLabelOnly("artifact_specs")}
       RETURNING claim_id`,
      [claimId, statement, spec?.phenomenon ?? null, spec?.orientation ?? null, spec?.held_by ?? null, spec?.not_covered ?? null, createdBy, currentLabel()]
    ),
    "this model's specification"
  );
}

interface ModelSpecRow {
  statement: string;
  phenomenon: string | null;
  orientation: ModelOrientation | null;
  held_by: string | null;
  not_covered: string | null;
}

async function requireModel(tx: TxQuery, modelId: string): Promise<ModelSpecRow> {
  await requireKind(tx, modelId, "artifact");
  const [spec] = await tx.query<ModelSpecRow & { subtype: string }>(
    `SELECT subtype, statement, phenomenon, orientation, held_by, not_covered
       FROM artifact_specs s WHERE claim_id = $1${oneSpecForArtifactSql("s")}`,
    [modelId]
  );
  if (!spec || spec.subtype !== "model") throw new KindError(`Node ${modelId} is not a model.`);
  const { subtype: _s, ...row } = spec;
  return row;
}

/**
 * Restate a model's specification under the same identity: its parts
 * written out from its words, or clearer words for the same gears. Another
 * phenomenon, or another set of gears, is another model (§II.6), which the
 * Steward says and the Curator splits.
 */
export async function restateModelSpec(input: {
  claimId: string;
  spec: ModelSpecInput;
  statement?: string | null;
  createdBy: string;
}): Promise<void> {
  const spec = parseModelSpec(input.spec);
  await withTransaction(async (tx) => {
    const current = await requireModel(tx, input.claimId);
    await refuseWhereHeldBelow(tx.query.bind(tx), "artifact_specs", { claim_id: input.claimId }, "this model's specification", (m) => new KindError(m));
    if (current.orientation && current.orientation !== spec.orientation) {
      throw new KindError(
        `This model is ${current.orientation}. A model of how something was designed to work and one of how it works are two models: say so with escalate_to_curator.`
      );
    }
    await writeModelSpec(tx, input.claimId, input.statement?.trim() || current.statement, spec, input.createdBy);
  });
}

// ---------------------------------------------------------------------------
// Components and relations
// ---------------------------------------------------------------------------

/**
 * Add a node to a model as one of its gears, or change the part it plays.
 * The node keeps its own Steward and assessment; what this records is the
 * model's own: the role, and what the model needs of the node.
 */
export async function writeModelComponent(input: {
  modelId: string;
  nodeId: string;
  role: ModelComponentRole;
  statement: string;
  position?: number | null;
  createdBy: string;
}): Promise<{ id: string }> {
  if (!(MODEL_COMPONENT_ROLES as readonly string[]).includes(input.role)) {
    throw new KindError(`Unknown role "${input.role}"; one of ${MODEL_COMPONENT_ROLES.join(", ")}.`);
  }
  const statement = input.statement.trim();
  if (!statement) throw new KindError("Say what the model needs of this node: the part it plays here, in a sentence.");
  if (input.nodeId === input.modelId) throw new KindError("A model is not a component of itself.");
  return withTransaction(async (tx) => {
    await requireModel(tx, input.modelId);
    const [node] = await tx.query<{ kind: NodeKind; state: string }>(`SELECT kind, state FROM claims WHERE id::text = $1`, [input.nodeId]);
    if (!node || node.state !== "active") throw new KindError(`No active node ${input.nodeId}.`);
    if (node.kind !== "claim" && node.kind !== "quantity") {
      throw new KindError(
        `Node ${input.nodeId} is a ${node.kind}. A model's gears are claims, and quantities where a gear is a value; a question it answers is part of its phenomenon.`
      );
    }
    const label = currentLabel();
    const [own] = await tx.query<{ id: string }>(
      `SELECT id FROM model_components WHERE model_id = $1 AND node_id = $2 AND sensitivity_label = $3 AND origin = 'local'`,
      [input.modelId, input.nodeId, label]
    );
    let id: string;
    if (own) {
      await tx.query(
        `UPDATE model_components SET role = $2, statement = $3, position = COALESCE($4, position), updated_at = now() WHERE id = $1`,
        [own.id, input.role, statement, input.position ?? null]
      );
      id = own.id;
    } else {
      const [below] = await tx.query(
        `SELECT 1 FROM model_components WHERE model_id = $1 AND node_id = $2 AND (sensitivity_label <> $3 OR origin <> 'local')`,
        [input.modelId, input.nodeId, label]
      );
      if (below) {
        throw new KindError(
          "Another label, or the public graph, already holds this node as a component of the model. Work at one label does not change what another wrote."
        );
      }
      const [created] = await tx.query<{ id: string }>(
        `INSERT INTO model_components (model_id, node_id, role, statement, position, created_by, sensitivity_label)
         VALUES ($1, $2, $3, $4, COALESCE($5, (SELECT COALESCE(max(position), 0) + 1 FROM model_components WHERE model_id = $1)), $6, $7)
         RETURNING id`,
        [input.modelId, input.nodeId, input.role, statement, input.position ?? null, input.createdBy, label]
      );
      id = created!.id;
    }
    await syncDocumentDrawsOn(tx, input.modelId, input.createdBy);
    return { id };
  });
}

/** Take a node out of a model's components. Only this label's own rows. */
export async function removeModelComponent(input: { modelId: string; nodeId: string; createdBy: string }): Promise<boolean> {
  return withTransaction(async (tx) => {
    await requireModel(tx, input.modelId);
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM model_components WHERE model_id = $1 AND node_id::text = $2 AND sensitivity_label = $3 AND origin = 'local' RETURNING id`,
      [input.modelId, input.nodeId, currentLabel()]
    );
    if (rows.length === 0) throw new KindError(`This model has no component ${input.nodeId} written at this work's label.`);
    await syncDocumentDrawsOn(tx, input.modelId, input.createdBy);
    return true;
  });
}

/**
 * Record how this model stands to another: rival, refines, special case
 * of, variant of. A rival is one relation read from both sides, so one
 * recorded from the other side is not recorded again.
 */
export async function setModelRelation(input: {
  modelId: string;
  otherModelId: string;
  relation: ModelRelation;
  note: string;
  createdBy: string;
}): Promise<{ id: string }> {
  if (!(MODEL_RELATIONS as readonly string[]).includes(input.relation)) {
    throw new KindError(`Unknown relation "${input.relation}"; one of ${MODEL_RELATIONS.join(", ")}.`);
  }
  if (!input.note.trim()) throw new KindError("Say how the two differ in their gears: what one posits that the other does not.");
  if (input.modelId === input.otherModelId) throw new KindError("A model does not stand in a relation to itself.");
  return withTransaction(async (tx) => {
    await requireModel(tx, input.modelId);
    const [other] = await tx.query<{ subtype: string }>(
      `SELECT s.subtype FROM claims c JOIN artifact_specs s ON s.claim_id = c.id
        WHERE c.id::text = $1 AND c.state = 'active'${oneSpecForArtifactSql("s")}`,
      [input.otherModelId]
    );
    if (!other || other.subtype !== "model") {
      throw new KindError(`Node ${input.otherModelId} is not a model the graph holds. Find it with search_claims, or propose it (propose_artifact).`);
    }
    if (input.relation === "rival") {
      const [reverse] = await tx.query<{ id: string }>(
        `SELECT id FROM model_relations WHERE model_id::text = $1 AND other_model_id = $2 AND relation = 'rival'`,
        [input.otherModelId, input.modelId]
      );
      if (reverse) return { id: reverse.id };
    }
    const [row] = writtenAtOwnLabel(
      await tx.query<{ id: string }>(
        `INSERT INTO model_relations (model_id, other_model_id, relation, note, created_by, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (model_id, other_model_id, sensitivity_label, origin) DO UPDATE
           SET relation = EXCLUDED.relation, note = EXCLUDED.note
         ${sameLabelOnly("model_relations")}
         RETURNING id`,
        [input.modelId, input.otherModelId, input.relation, input.note.trim(), input.createdBy, currentLabel()]
      ),
      "this relation between models"
    );
    return { id: row!.id };
  });
}

/** Take back a relation this model's Steward recorded at its label. */
export async function removeModelRelation(input: { modelId: string; otherModelId: string }): Promise<boolean> {
  return withTransaction(async (tx) => {
    await requireModel(tx, input.modelId);
    const rows = await tx.query(
      `DELETE FROM model_relations
        WHERE ((model_id = $1 AND other_model_id::text = $2) OR (model_id::text = $2 AND other_model_id = $1 AND relation = 'rival'))
          AND sensitivity_label = $3 AND origin = 'local' RETURNING id`,
      [input.modelId, input.otherModelId, currentLabel()]
    );
    if (rows.length === 0) throw new KindError(`No relation to ${input.otherModelId} was written at this work's label.`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// The judgment
// ---------------------------------------------------------------------------

/**
 * Record a model's judgment (§II.6). The fidelity says whether the
 * description is faithful to the model as its holders hold it. The rest says
 * how the model fares: whether its gears fit together, how well it does in
 * each regime it is used for, and how it stands among its rivals.
 *
 * What is refused is a record that contradicts itself or says nothing: a
 * coherence without its basis, a headline adequacy no regime carries, a
 * model with no description judged faithful.
 */
export async function recordModelAssessment(input: {
  claimId: string;
  fidelity: ArtifactFidelity;
  coherence: ModelCoherence;
  coherenceBasis: string;
  regimes: ModelRegime[];
  comparison?: string | null;
  headline?: ModelHeadline | null;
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
  if (!(MODEL_COHERENCES as readonly string[]).includes(input.coherence)) {
    throw new KindError(`Unknown coherence "${input.coherence}"; one of ${MODEL_COHERENCES.join(", ")}.`);
  }
  if (!input.coherenceBasis.trim()) throw new KindError("Say why the model's gears fit together as you judged, or where they do not.");
  const regimes = modelRegimesSchema.safeParse(input.regimes ?? []);
  if (!regimes.success) {
    throw new KindError(
      "regimes is a list of { regime, adequacy, basis }, each adequacy one of reliable, useful_approximation, contested, poor, untested: " +
        regimes.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")
    );
  }
  const headline = input.headline ?? null;
  if (headline && !(MODEL_HEADLINES as readonly string[]).includes(headline)) {
    throw new KindError(`Unknown headline "${headline}"; one of ${MODEL_HEADLINES.join(", ")}, or none.`);
  }
  if (headline && headline !== "superseded" && !regimes.data.some((r) => r.adequacy === (headline as ModelAdequacy))) {
    throw new KindError(
      `A headline of ${headline.replace(/_/g, " ")} is the adequacy of the regime that dominates how the model is used, and no regime here has it. ` +
        "Record that regime, or leave the headline out."
    );
  }
  if (headline === "superseded" && !input.comparison?.trim()) {
    throw new KindError("A superseded model says, in comparison, what superseded it and where.");
  }
  if (!input.reasoningTrace.trim()) throw new KindError("An assessment records its reasoning");
  if (input.fidelity === "incomplete" && !input.gaps?.trim()) {
    throw new KindError("An incomplete model says what it is missing, in gaps.");
  }
  if (await publicGraphJudges(input.claimId)) throw new KindError(publicJudgmentMessage("An assessment of it"));
  return withTransaction(async (tx) => {
    await requireModel(tx, input.claimId);
    if (input.fidelity === "faithful") {
      const [doc] = await tx.query<{ written_by: string }>(
        `SELECT written_by FROM artifact_documents d WHERE claim_id = $1${oneDocumentSql("d")}`,
        [input.claimId]
      );
      if (!doc) {
        throw new KindError(
          "A model with no description cannot be judged faithful to the model as held. Write the description (write_artifact_document) first."
        );
      }
      if (doc.written_by === "proposer") {
        throw new KindError(
          "The description is still the proposer's draft. Read it against the model as held and revise it (write_artifact_document), even where that changes little, before judging it faithful."
        );
      }
    }
    return insertArtifactAssessment(tx, input, {
      coherence: input.coherence,
      coherenceBasis: input.coherenceBasis.trim(),
      regimes: regimes.data,
      comparison: input.comparison?.trim() || null,
      headline,
    });
  });
}

// ---------------------------------------------------------------------------
// Reads (web/lib/types.ts ModelDetail)
// ---------------------------------------------------------------------------

export interface ModelSpecView {
  subtype: "model";
  statement: string;
  phenomenon: string | null;
  orientation: ModelOrientation | null;
  held_by: string | null;
  not_covered: string | null;
}

export interface ModelComponentView {
  id: string;
  role: ModelComponentRole;
  statement: string;
  position: number;
  node: PresentedNodeView | null;
  label?: string;
}

export interface ModelRelationView {
  id: string;
  /** Read from this model's side: "rival", "refines", "special_case_of", "variant_of", or the converse of the last three where the other model recorded it. */
  relation: ModelRelation | "refined_by" | "has_special_case" | "has_variant";
  other: { id: string; title: string; headline: ModelHeadline | null; fidelity: ArtifactFidelity | null; page_url: string };
  note: string;
}

export interface ModelAssessmentView extends ArtifactAssessmentView {
  coherence: ModelCoherence | null;
  coherence_basis: string | null;
  regimes: ModelRegime[];
  comparison: string | null;
  headline: ModelHeadline | null;
}

export interface ModelDetailView {
  spec: ModelSpecView | null;
  /** The neutral description of the model's gears. */
  document: DocumentView | null;
  components: ModelComponentView[];
  relations: ModelRelationView[];
  /** The nodes the description embeds beyond the components, with the graph's judgment of each. */
  nodes: PresentedNodeView[];
  fidelity: ArtifactFidelity | null;
  coherence: ModelCoherence | null;
  headline: ModelHeadline | null;
  assessment: ModelAssessmentView | null;
  stale: boolean | null;
  changed_nodes: number;
}

const CONVERSE: Record<ModelRelation, ModelRelationView["relation"]> = {
  rival: "rival",
  refines: "refined_by",
  special_case_of: "has_special_case",
  variant_of: "has_variant",
};

export async function getModelSpec(claimId: string): Promise<ModelSpecView | null> {
  const [row] = await rawQuery<ModelSpecView>(
    `SELECT subtype, statement, phenomenon, orientation, held_by, not_covered
       FROM artifact_specs s WHERE claim_id = $1 AND subtype = 'model'${oneSpecForArtifactSql("s")}`,
    [claimId]
  );
  return row ?? null;
}

export async function getModelDetail(claimId: string, opts: { pageUrl?: (id: string) => string } = {}): Promise<ModelDetailView> {
  const pageUrl = opts.pageUrl ?? ((id: string) => `/claims/${id}`);
  const [spec, [cur], document, componentRows, relationRows] = await Promise.all([
    getModelSpec(claimId),
    rawQuery<Omit<ModelAssessmentView, "assessed_at"> & { assessed_at: Date }>(
      `SELECT id, fidelity, summary, reasoning_trace, gaps, confidence, model, run_id, assessed_at,
              coherence, coherence_basis, regimes, comparison, headline
         FROM artifact_assessments_in_force WHERE claim_id = $1`,
      [claimId]
    ),
    getDocument(claimId),
    rawQuery<{ id: string; node_id: string; role: ModelComponentRole; statement: string; position: number; label: string }>(
      `SELECT id, node_id, role, statement, position, sensitivity_label AS label
         FROM model_components WHERE model_id = $1 ORDER BY position, created_at, id`,
      [claimId]
    ),
    rawQuery<{ id: string; model_id: string; other_model_id: string; relation: ModelRelation; note: string; other_title: string;
      other_headline: ModelHeadline | null; other_fidelity: ArtifactFidelity | null }>(
      `SELECT r.id, r.model_id, r.other_model_id, r.relation, r.note, o.text AS other_title,
              oa.headline AS other_headline, oa.fidelity AS other_fidelity
         FROM model_relations r
         JOIN claims o ON o.id = CASE WHEN r.model_id = $1 THEN r.other_model_id ELSE r.model_id END AND o.state = 'active'
         LEFT JOIN artifact_assessments_in_force oa ON oa.claim_id = o.id
        WHERE r.model_id = $1 OR r.other_model_id = $1
        ORDER BY r.created_at, r.id`,
      [claimId]
    ),
  ]);
  const { moved, changed, recorded } = await movedSinceJudged(claimId, !!cur);
  const presented = await presentedNodes(claimId, moved);
  const byId = new Map(presented.map((n) => [n.id, n]));
  const components: ModelComponentView[] = componentRows.map((c) => ({
    id: c.id,
    role: c.role,
    statement: c.statement,
    position: c.position,
    node: byId.get(c.node_id) ?? null,
    label: c.label,
  }));
  const componentIds = new Set(componentRows.map((c) => c.node_id));
  const relations: ModelRelationView[] = relationRows.map((r) => {
    const mine = r.model_id === claimId;
    const otherId = mine ? r.other_model_id : r.model_id;
    return {
      id: r.id,
      relation: mine ? r.relation : CONVERSE[r.relation],
      other: { id: otherId, title: r.other_title, headline: r.other_headline, fidelity: r.other_fidelity, page_url: pageUrl(otherId) },
      note: r.note,
    };
  });
  const detail: ModelDetailView = {
    spec,
    document,
    components,
    relations,
    nodes: presented.filter((n) => !componentIds.has(n.id)),
    fidelity: cur?.fidelity ?? null,
    coherence: cur?.coherence ?? null,
    headline: cur?.headline ?? null,
    assessment: cur
      ? { ...cur, regimes: cur.regimes ?? [], run_id: cur.run_id ?? null, assessed_at: new Date(cur.assessed_at).toISOString() }
      : null,
    stale: cur && recorded ? changed > 0 : null,
    changed_nodes: changed,
  };
  return detail;
}
