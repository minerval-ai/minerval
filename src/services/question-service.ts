/**
 * Questions (constitution §II.5, §IV.2). A question's candidate answers are
 * claims or quantities joined to it by 'answers' edges, its subquestions by
 * 'part_of' edges, and its presuppositions by the ordinary 'assumes' and
 * 'requires' edges. How two answers bear on each other is recorded pair by
 * pair in answer_relations, and how well answered the question is lives in
 * question_assessments as a standing.
 */
import { sameLabelOnly, writtenAtOwnLabel } from "../db/clearance.js";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { markedUnreviewedSql } from "./instance-review-service.js";
import { currentLabel, getUsageContext } from "../llm/usage-context.js";
import {
  ANSWER_BASES,
  ANSWER_RELATIONS,
  QUESTION_STANDINGS,
  type AnswerBasis,
  type AnswerRelationKind,
  type NodeKind,
  type QuantityEstimate,
  type QuantityUnit,
  type QuestionStanding,
} from "../schemas/kinds.js";
import { recordJudgmentInputs } from "./judgment-inputs-service.js";
import { markSeveralInForce, recordMadeBeside } from "./judgment-version-service.js";
import { layered, lowerRowSql, oneDefinitionForQuantitySql, oneForKeySql, refuseWhereHeldBelow } from "./layer-service.js";
import { overlaid, withSetAside } from "./overlay-service.js";
import { publicGraphJudges, publicJudgmentMessage } from "./mirrored-node-service.js";
import { convertKind, KindError, lockNodeKind, requireKind } from "./node-kind.js";
import { orderPair } from "./claim-link-service.js";

/** Make a fresh claim a question. */
export async function markQuestion(claimId: string): Promise<void> {
  await withTransaction((tx) => convertKind(tx, claimId, "question"));
}

function requireQuestion(tx: TxQuery, claimId: string): Promise<void> {
  return requireKind(tx, claimId, "question");
}

async function answerIds(tx: TxQuery, questionId: string): Promise<Set<string>> {
  const rows = await tx.query<{ child_claim_id: string }>(
    `SELECT child_claim_id FROM claim_relationships
      WHERE parent_claim_id = $1 AND relation_type = 'answers'`,
    [questionId]
  );
  return new Set(rows.map((r) => r.child_claim_id));
}

/** Run `fn` in the caller's transaction when there is one, else in a new one. */
function inTransaction<T>(outer: TxQuery | undefined, fn: (tx: TxQuery) => Promise<T>): Promise<T> {
  return outer ? fn(outer) : withTransaction(fn);
}

/**
 * Add a candidate answer to a question, or change why it is in the set.
 * Pass `outer` to write inside the caller's transaction, as add_parent_claim
 * does when it mints a question and attaches its first answer together.
 */
export async function addAnswer(
  input: {
    questionId: string;
    answerId: string;
    basis: AnswerBasis;
    reasoning: string;
    createdBy: string;
  },
  outer?: TxQuery
): Promise<{ id: string }> {
  if (!(ANSWER_BASES as readonly string[]).includes(input.basis)) {
    throw new KindError(`Unknown answer basis "${input.basis}"`);
  }
  return inTransaction(outer, async (tx) => {
    await requireQuestion(tx, input.questionId);
    const kind = await lockNodeKind(tx, input.answerId);
    if (kind === "question") throw new KindError("A question answers no question; add it as a subquestion");
    await refuseWhereALayerBelowHoldsIt(
      tx,
      "claim_relationships",
      { parent_claim_id: input.questionId, child_claim_id: input.answerId, relation_type: "answers" },
      "the edge between this question and this answer"
    );
    // A new edge takes this run's label; one already there is revised and
    // keeps the label it has (src/labels.ts).
    const [row] = writtenAtOwnLabel(
      await tx.query<{ id: string }>(
      `INSERT INTO claim_relationships
         (parent_claim_id, child_claim_id, relation_type, answer_basis, reasoning, created_by, sensitivity_label)
       VALUES ($1, $2, 'answers', $3, $4, $5, $6)
       ON CONFLICT (parent_claim_id, child_claim_id, relation_type, sensitivity_label, origin) DO UPDATE
         SET answer_basis = EXCLUDED.answer_basis, reasoning = EXCLUDED.reasoning
       ${sameLabelOnly("claim_relationships")}
       RETURNING id`,
      [input.questionId, input.answerId, input.basis, input.reasoning, input.createdBy, currentLabel()]
    ),
      "the edge between this question and this answer"
    );
    return { id: row!.id };
  });
}

/**
 * These writes revise a row that is already there. Where a layer below
 * holds that row (the public graph, or a label this work reads) it is not
 * this work's to revise, and recording a second one beside it would say
 * the same thing twice: refused, with the reason (layer-service.ts).
 * Nothing is asked on a graph with one layer.
 */
const refuseWhereALayerBelowHoldsIt = (tx: TxQuery, table: string, key: Record<string, unknown>, what: string) =>
  refuseWhereHeldBelow(tx.query.bind(tx), table, key, what, (message) => new KindError(message));

/** Add a subquestion: a question whose answer is part of this one's. `outer` as for addAnswer. */
export async function addSubquestion(
  input: {
    questionId: string;
    subquestionId: string;
    reasoning: string;
    createdBy: string;
  },
  outer?: TxQuery
): Promise<{ id: string }> {
  return inTransaction(outer, async (tx) => {
    await requireQuestion(tx, input.questionId);
    await requireQuestion(tx, input.subquestionId);
    await refuseWhereALayerBelowHoldsIt(
      tx,
      "claim_relationships",
      { parent_claim_id: input.questionId, child_claim_id: input.subquestionId, relation_type: "part_of" },
      "the edge between this question and its subquestion"
    );
    const [row] = writtenAtOwnLabel(
      await tx.query<{ id: string }>(
      `INSERT INTO claim_relationships
         (parent_claim_id, child_claim_id, relation_type, reasoning, created_by, sensitivity_label)
       VALUES ($1, $2, 'part_of', $3, $4, $5)
       ON CONFLICT (parent_claim_id, child_claim_id, relation_type, sensitivity_label, origin) DO UPDATE
         SET reasoning = EXCLUDED.reasoning
       ${sameLabelOnly("claim_relationships")}
       RETURNING id`,
      [input.questionId, input.subquestionId, input.reasoning, input.createdBy, currentLabel()]
    ),
      "the edge between this question and its subquestion"
    );
    return { id: row!.id };
  });
}

/** Record whether two of a question's answers exclude each other or can both hold. */
export async function setAnswerRelation(input: {
  questionId: string;
  answerA: string;
  answerB: string;
  relation: AnswerRelationKind;
  reasoning?: string | null;
  createdBy: string;
}): Promise<{ id: string }> {
  if (!(ANSWER_RELATIONS as readonly string[]).includes(input.relation)) {
    throw new KindError(`Unknown answer relation "${input.relation}"`);
  }
  if (input.answerA === input.answerB) throw new KindError("An answer stands in no relation to itself");
  const [a, b] = orderPair(input.answerA, input.answerB);
  return withTransaction(async (tx) => {
    await requireQuestion(tx, input.questionId);
    const answers = await answerIds(tx, input.questionId);
    for (const id of [a, b]) {
      if (!answers.has(id)) throw new KindError(`Node ${id} is not an answer to ${input.questionId}`);
    }
    await refuseWhereALayerBelowHoldsIt(
      tx,
      "answer_relations",
      { question_id: input.questionId, claim_a_id: a, claim_b_id: b },
      "the relation between these two answers"
    );
    const [row] = writtenAtOwnLabel(
      await tx.query<{ id: string }>(
      `INSERT INTO answer_relations (question_id, claim_a_id, claim_b_id, relation, reasoning, created_by, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (question_id, claim_a_id, claim_b_id, sensitivity_label, origin) DO UPDATE
         SET relation = EXCLUDED.relation, reasoning = EXCLUDED.reasoning
       ${sameLabelOnly("answer_relations")}
       RETURNING id`,
      [input.questionId, a, b, input.relation, input.reasoning ?? null, input.createdBy, currentLabel()]
    ),
      "the relation between these two answers"
    );
    return { id: row!.id };
  });
}

/**
 * Record how well answered a question is, retiring the previous assessment
 * to history. An answered question favors exactly one answer, a leaning one
 * at least one; an open, ill-posed or unknown question favors none.
 */
export async function recordQuestionAssessment(input: {
  claimId: string;
  standing: QuestionStanding;
  favoredClaimIds?: string[];
  summary?: string | null;
  reasoningTrace: string;
  incomplete?: string | null;
  /** How sure the Steward is of the standing, 0..1, and its exit judgment (#755); null when not stated. */
  confidence?: number | null;
  marginalYield?: number | null;
  model?: string | null;
  fundedByJobId?: string | null;
  trigger?: string | null;
  triggerContext?: string | null;
}): Promise<{ id: string }> {
  if (!(QUESTION_STANDINGS as readonly string[]).includes(input.standing)) {
    throw new KindError(`Unknown standing "${input.standing}"`);
  }
  if (!input.reasoningTrace.trim()) throw new KindError("An assessment records its reasoning");
  const favored = [...new Set(input.favoredClaimIds ?? [])];
  if (input.standing === "answered" && favored.length !== 1) {
    throw new KindError("An answered question favors exactly one answer");
  }
  if (input.standing === "leaning" && favored.length === 0) {
    throw new KindError("A leaning question favors at least one answer");
  }
  if (!["answered", "leaning"].includes(input.standing) && favored.length > 0) {
    throw new KindError(`A question that is ${input.standing} favors no answer`);
  }
  // A mirrored question's assessment at its own label is the public graph's
  // (mirrored-node-service.ts).
  if (await publicGraphJudges(input.claimId)) throw new KindError(publicJudgmentMessage("An assessment of it"));
  return withTransaction(async (tx) => {
    await requireQuestion(tx, input.claimId);
    const answers = await answerIds(tx, input.claimId);
    for (const id of favored) {
      if (!answers.has(id)) throw new KindError(`Node ${id} is not an answer to ${input.claimId}`);
    }
    // This label's current assessment is retired, and no other label's
    // (db/schema.ts, "a version at each label").
    await tx.query(
      `UPDATE question_assessments SET is_current = false
        WHERE claim_id = $1 AND is_current = true AND sensitivity_label = $2`,
      [input.claimId, currentLabel()]
    );
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO question_assessments
         (claim_id, standing, favored_claim_ids, summary, reasoning_trace, incomplete,
          model, funded_by_job_id, trigger, trigger_context, confidence, marginal_yield,
          run_id, sensitivity_label)
       VALUES ($1, $2, $3::uuid[], $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [
        input.claimId,
        input.standing,
        favored,
        input.summary ?? null,
        input.reasoningTrace,
        input.incomplete ?? null,
        input.model ?? null,
        input.fundedByJobId ?? null,
        input.trigger ?? null,
        input.triggerContext ?? null,
        input.confidence ?? null,
        input.marginalYield ?? null,
        // The run that wrote it, and the label it writes at
        // (src/labels.ts), both stamped from the usage context.
        getUsageContext().runId ?? null,
        currentLabel(),
      ]
    );
    // What the assessment was made against, in the same transaction (#566).
    await recordJudgmentInputs(tx.query, "question_assessment", row!.id, input.claimId);
    await recordMadeBeside(tx.query, "question_assessments", "question_assessment", row!.id, input.claimId);
    return { id: row!.id };
  });
}

/** Record whether a source asks the question or answers it, and which answer its answer matches. */
export async function setQuestionInstance(input: {
  instanceId: string;
  role: "asks" | "answers";
  answerClaimId?: string | null;
}): Promise<void> {
  if (input.role === "asks" && input.answerClaimId) {
    throw new KindError("A source that asks the question matches no answer");
  }
  await withTransaction(async (tx) => {
    const [inst] = await tx.query<{ claim_id: string }>(
      `SELECT claim_id FROM claim_instances WHERE id = $1 FOR UPDATE`,
      [input.instanceId]
    );
    if (!inst) throw new KindError(`Instance ${input.instanceId} not found`);
    await requireQuestion(tx, inst.claim_id);
    if (input.answerClaimId && !(await answerIds(tx, inst.claim_id)).has(input.answerClaimId)) {
      throw new KindError(`Node ${input.answerClaimId} is not an answer to ${inst.claim_id}`);
    }
    await tx.query(
      `UPDATE claim_instances SET stance = $2, answer_claim_id = $3 WHERE id = $1`,
      [input.instanceId, input.role, input.answerClaimId ?? null]
    );
  });
}

// ---------------------------------------------------------------------------
// Reads, in the shapes the API serves (web/lib/types.ts QuestionDetail).
// ---------------------------------------------------------------------------

export interface QuestionNodeRefView {
  id: string;
  text: string;
  kind: NodeKind;
  status: string | null;
  standing: QuestionStanding | null;
  /** Present only where more than one judgment of the node is in force for the asker (judgment-version-service.ts). */
  judgments_in_force?: number;
  judgments_in_force_note?: string;
  /** A subquestion or presupposition whose edge a label the reader reads has set aside (overlay-service.ts). */
  set_aside?: { at: string; reason: string | null; since: string };
}

export interface QuestionAnswerView {
  id: string;
  text: string;
  kind: NodeKind;
  status: string | null;
  /** Present only where more than one judgment of the answer is in force for the asker. */
  judgments_in_force?: number;
  judgments_in_force_note?: string;
  credence: number | null;
  estimate: QuantityEstimate | null;
  unit: QuantityUnit | null;
  favored: boolean;
  basis: AnswerBasis | null;
}

export interface QuestionAssessmentView {
  /** The row's own id: what a finding cites as a question_assessment ref. */
  id: string;
  standing: QuestionStanding;
  summary: string | null;
  reasoning_trace: string;
  model: string | null;
  /** The run that wrote it (get_run). */
  run_id: string | null;
  assessed_at: Date;
  favored_ids: string[];
}

export interface QuestionInstanceView {
  id: string;
  role: "asks" | "answers";
  verbatim_text: string | null;
  source_title: string;
  source_url: string | null;
  source_type: string | null;
  answer_id: string | null;
  /** Who recorded it, and whether the question's Steward has reviewed it (§VII.4). */
  recorded_by: string;
  reviewed: boolean;
  /** Whether the page marks it as not yet reviewed: unreviewed, on a question that is assessed. */
  marked_unreviewed: boolean;
}

export interface QuestionDetailView {
  standing: QuestionStanding | null;
  assessment: QuestionAssessmentView | null;
  incomplete: string | null;
  presuppositions: QuestionNodeRefView[];
  subquestions: QuestionNodeRefView[];
  answers: QuestionAnswerView[];
  relations: { a: string; b: string; relation: AnswerRelationKind }[];
  depended_on_by: QuestionNodeRefView[];
  instances: QuestionInstanceView[];
}

// A node's standing as a reference: a proposition's status, a question's standing.
const NODE_REF_COLUMNS = `c.id, c.text, c.kind, a.status, qa.standing`;
const NODE_REF_JOINS = `
  LEFT JOIN assessments_in_force a ON a.claim_id = c.id
  LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id`;

export async function getCurrentStanding(claimId: string): Promise<QuestionStanding | null> {
  const [row] = await rawQuery<{ standing: QuestionStanding }>(
    `SELECT standing FROM question_assessments_in_force WHERE claim_id = $1`,
    [claimId]
  );
  return row?.standing ?? null;
}

export async function getQuestionDetail(claimId: string): Promise<QuestionDetailView> {
  const [current, children, relations, dependedOnBy, instances] = await Promise.all([
    rawQuery<QuestionAssessmentView & { incomplete: string | null }>(
      `SELECT id, standing, summary, reasoning_trace, model, run_id, assessed_at,
              favored_claim_ids::text[] AS favored_ids, incomplete
         FROM question_assessments_in_force WHERE claim_id = $1`,
      [claimId]
    ),
    rawQuery<
      QuestionNodeRefView & {
        relation_type: string;
        answer_basis: AnswerBasis | null;
        credence: number | null;
        estimate: QuantityEstimate | null;
        unit: QuantityUnit | null;
        label?: string;
        edge_id?: string;
      }
    >(
      // An edge held at two layers is listed once, by the lowest layer's
      // row (layer-service.ts); each row says which label it is at.
      `SELECT ${NODE_REF_COLUMNS}, r.relation_type, r.answer_basis,
              a.claim_credence AS credence, qe.estimate, qd.unit${overlaid() ? ", r.sensitivity_label AS label, r.id AS edge_id" : ""}
         FROM claim_relationships r
         JOIN claims c ON c.id = r.child_claim_id AND c.state = 'active'
         ${NODE_REF_JOINS}
         LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
         LEFT JOIN quantity_definitions qd ON qd.claim_id = c.id${oneDefinitionForQuantitySql("qd")}
        WHERE r.parent_claim_id = $1
          AND r.relation_type IN ('answers', 'part_of', 'assumes', 'requires')${
            layered() ? ` AND ${lowerRowSql("claim_relationships", "r", ["parent_claim_id", "child_claim_id", "relation_type"])} IS NULL` : ""
          }
        ORDER BY r.created_at, r.id`,
      [claimId]
    ),
    rawQuery<{ a: string; b: string; relation: AnswerRelationKind }>(
      // One relation for a pair of answers: the nearest layer's (layer-service.ts).
      `SELECT claim_a_id AS a, claim_b_id AS b, relation${overlaid() ? ", sensitivity_label AS label" : ""}
         FROM answer_relations ar WHERE question_id = $1${oneForKeySql("answer_relations", "ar", ["question_id", "claim_a_id", "claim_b_id"])}
        ORDER BY created_at, id`,
      [claimId]
    ),
    rawQuery<QuestionNodeRefView>(
      `SELECT DISTINCT ON (c.id) ${NODE_REF_COLUMNS}
         FROM claim_relationships r
         JOIN claims c ON c.id = r.parent_claim_id AND c.state = 'active'
         ${NODE_REF_JOINS}
        WHERE r.child_claim_id = $1 AND r.relation_type IN ('requires', 'assumes', 'supports', 'contradicts', 'specifies')
        ORDER BY c.id`,
      [claimId]
    ),
    rawQuery<QuestionInstanceView>(
      `SELECT ci.id, ci.stance AS role, NULLIF(ci.verbatim_text, '') AS verbatim_text,
              s.title AS source_title, s.url AS source_url, s.source_type,
              ci.answer_claim_id AS answer_id,
              ci.created_by AS recorded_by, ci.reviewed_at IS NOT NULL AS reviewed,
              ${markedUnreviewedSql("ci.reviewed_at", "ci.claim_id")} AS marked_unreviewed
         FROM claim_instances ci JOIN sources s ON s.id = ci.source_id
        WHERE ci.claim_id = $1 AND ci.stance IN ('asks', 'answers') AND ci.detached_at IS NULL
        ORDER BY ci.display_rank NULLS LAST, marked_unreviewed, ci.source_date NULLS LAST, ci.created_at`,
      [claimId]
    ),
  ]);
  const cur = current[0] ?? null;
  const favored = new Set(cur?.favored_ids ?? []);
  const ref = (r: QuestionNodeRefView & { label?: string }): QuestionNodeRefView => ({
    id: r.id,
    text: r.text,
    kind: r.kind,
    status: r.status,
    standing: r.standing,
    ...(r.label ? { label: r.label } : {}),
    ...(r.set_aside ? { set_aside: r.set_aside } : {}),
  });
  // A subquestion or presupposition edge set aside at a label the reader
  // reads is listed, marked. An answer cannot be set aside: it leaves the
  // set through remove_answer. Nothing is asked on a graph with one label.
  const structure = await withSetAside(
    "claim_relationships",
    children.filter((r) => r.relation_type !== "answers"),
    (r) => r.edge_id
  );
  const answers = children.filter((r) => r.relation_type === "answers");
  const answerSet = new Set(answers.map((r) => r.id));
  const detail: QuestionDetailView = {
    standing: cur?.standing ?? null,
    assessment: cur
      ? {
          id: cur.id,
          standing: cur.standing,
          summary: cur.summary,
          reasoning_trace: cur.reasoning_trace,
          model: cur.model,
          run_id: cur.run_id ?? null,
          assessed_at: cur.assessed_at,
          // An answer removed since the assessment no longer counts as favored.
          favored_ids: cur.favored_ids.filter((id) => answerSet.has(id)),
        }
      : null,
    incomplete: cur?.incomplete ?? null,
    presuppositions: structure
      .filter((r) => r.relation_type === "assumes" || r.relation_type === "requires")
      .map(ref),
    subquestions: structure.filter((r) => r.relation_type === "part_of").map(ref),
    answers: answers.map((r) => ({
      id: r.id,
      text: r.text,
      kind: r.kind,
      status: r.status,
      credence: r.credence,
      estimate: r.estimate,
      unit: r.unit,
      favored: favored.has(r.id),
      basis: r.answer_basis,
      ...(r.label ? { label: r.label } : {}),
    })),
    relations: relations.filter((r) => answerSet.has(r.a) && answerSet.has(r.b)),
    depended_on_by: dependedOnBy.map(ref),
    instances,
  };
  // Every node this page gives a status or a standing for: where more than
  // one judgment of one is in force for the asker, its entry says so.
  await markSeveralInForce(
    [...detail.presuppositions, ...detail.subquestions, ...detail.answers, ...detail.depended_on_by],
    (n) => n.id
  );
  return detail;
}
