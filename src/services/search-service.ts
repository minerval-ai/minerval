import { rawQuery, searchableClaims } from "../db/client.js";
import { oneDefinitionForQuantitySql, oneForKeySql, taggedWithSql } from "./layer-service.js";
import { attachAssessmentWork } from "./assessment-work-service.js";
import { markSeveralInForce } from "./judgment-version-service.js";

/** Rows of a search, each saying how many judgments of its node are in force for the reader where that is more than one. */
async function markedRows<T extends { id: string }>(rows: T[]): Promise<T[]> {
  await markSeveralInForce(rows, (r) => r.id);
  return rows;
}
import { generateEmbedding } from "./embedding-service.js";
import { PLATFORM_FAULT_LABELS, platformFaultOf } from "./deployment-fault.js";
import type { NodeKind } from "../schemas/kinds.js";
import {
  checkedKindSql,
  liveBountySql,
} from "./formalization-service.js";
import { importanceSql } from "./overlay-service.js";

// All search paths below (browse search, matcher candidates, MCP, agent graph
// tools) serve ONLY state='active' claims — an allowlist on purpose: archived
// claims (retired pipeline-epoch cohorts) must leave the matcher's candidate
// pool, or new ingestion would link into retired structure and resurrect it.
// Archived/deprecated claims remain readable by direct id (getClaimById).

export interface SearchResult {
  id: string;
  // A claim about a proposition, a quantity, or a question (constitution §II.1,
  // §II.5): every kind lives in `claims`, so search reaches all three.
  kind: NodeKind;
  text: string;
  claim_type: string;
  state: string;
  // The label the node is filed at (src/labels.ts).
  label: string;
  similarity_score: number;
  importance: number;
  assessment_status: string | null;
  assessment_confidence: number | null;
  // Mathematics (docs/mathematics.md §8.3): the amount of a live bounty on
  // the claim, and whether a machine-checked proof or disproof of its
  // published statement exists. Null when there is none.
  prize_micro_usd?: number | null;
  checked?: "proof" | "disproof" | null;
  // What stands where a claim's status would: a question's current standing,
  // a quantity's current estimate and its unit. Present only on that kind.
  standing?: string | null;
  estimate?: unknown | null;
  unit?: unknown | null;
  // An artifact's fidelity (§II.6): never a verdict on what it draws on.
  fidelity?: string | null;
  // Which artifact: list, timeline, safety_case, view, model or other. Absent on every other kind.
  artifact_subtype?: string | null;
  // A safety case: whether the case establishes its conclusion to its standard. Not the conclusion's status.
  case_verdict?: string | null;
  // A model: its headline, where one is honest (MODEL_HEADLINES). Not a status of any claim it draws on.
  model_headline?: string | null;
}

// Filter on whether a node carries a current assessment. "unassessed" matches
// the rule the UI badges use: a NULL current status (no row, or a mid-pipeline
// row whose status hasn't landed yet) reads as unassessed, not as a verdict.
// A question's verdict is its standing and a quantity's its estimate; neither
// ever gets an `assessments` row, so each kind is judged by its own table.
export type AssessedFilter = "all" | "assessed" | "unassessed";

export interface SearchFilters {
  assessed?: AssessedFilter;
  minImportance?: number;
  /** Only claims with a live bounty (§8.3). */
  withPrizes?: boolean;
  /** Only claims of this claim_type (the Mathematics territory reads `mathematical`). */
  claimType?: string;
  /** Only claims carrying this tag (#272), by tag id — resolve a slug first. */
  tagId?: string;
  /** Only nodes of this kind: claims, quantities or questions. */
  kind?: NodeKind;
  /** Only nodes filed at this label. A label the reader does not read matches nothing. */
  atLabel?: string;
}

// The live bounty joined per claim (at most one, by the partial unique
// index) and the derived machine-checked kind. Shared by both search paths.
const PRIZE_JOIN_SQL = `LEFT JOIN bounties pb ON pb.claim_id = c.id AND ${liveBountySql("pb")}`;
const PRIZE_SELECT_SQL = `pb.amount_micro_usd AS prize_micro_usd, ${checkedKindSql("c.id")} AS checked`;

// The kinds' verdicts (constitution §II.1, §II.5), joined as the tree joins them:
// at most one current estimate and one current standing per node, by their
// partial unique indexes, and one definition per quantity.
// (Where two layers each hold a definition, the join takes one: layer-service.ts.)
const kindJoinSql = () => `LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
    LEFT JOIN quantity_definitions qd ON qd.claim_id = c.id${oneDefinitionForQuantitySql("qd")}
    LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id
    LEFT JOIN artifact_assessments_in_force aa ON aa.claim_id = c.id`;
// An artifact's subtype is the same at every layer that holds its specification, so any row of it answers.
const KIND_SELECT_SQL = `c.kind, qa.standing, qe.estimate, qd.unit, aa.fidelity, aa.verdict AS case_verdict, aa.headline AS model_headline,
    CASE WHEN c.kind = 'artifact' THEN (SELECT s.subtype FROM artifact_specs s WHERE s.claim_id = c.id LIMIT 1) END AS artifact_subtype`;
// The label a node is filed at. Read from the table, not from `c`: where
// reads are held, `c` is minerval_readable.claims_search, which carries no
// label, and the table's row is read under the same clearance as the view's.
const LABEL_SQL = `(SELECT lc.sensitivity_label FROM claims lc WHERE lc.id = c.id)`;
const ASSESSED_SQL = `(CASE c.kind WHEN 'question' THEN qa.id IS NOT NULL
      WHEN 'quantity' THEN qe.id IS NOT NULL WHEN 'artifact' THEN aa.id IS NOT NULL ELSE a.status IS NOT NULL END)`;

// Build the extra WHERE clauses for the assessment/importance filters, appending
// any bound params to `params` and referencing them by position. The assessment
// predicate keys off `a.status` (NULL ⇒ unassessed) so it agrees with the badges.
function filterClauses(filters: SearchFilters, params: unknown[]): string {
  let sql = "";
  if (filters.assessed === "assessed") sql += `\n      AND ${ASSESSED_SQL}`;
  else if (filters.assessed === "unassessed") sql += `\n      AND NOT ${ASSESSED_SQL}`;
  if (filters.minImportance && filters.minImportance > 0) {
    params.push(filters.minImportance);
    sql += `\n      AND ${importanceSql("c")} >= $${params.length}`;
  }
  if (filters.withPrizes) sql += "\n      AND pb.id IS NOT NULL";
  if (filters.claimType) {
    params.push(filters.claimType);
    sql += `\n      AND c.claim_type = $${params.length}`;
  }
  if (filters.tagId) {
    params.push(filters.tagId);
    sql += `\n      AND EXISTS (SELECT 1 FROM taggings tg WHERE tg.subject_kind = 'claim'
                       AND tg.subject_id = c.id AND ${taggedWithSql("tg", `$${params.length}::uuid`)})`;
  }
  if (filters.kind) {
    params.push(filters.kind);
    sql += `\n      AND c.kind = $${params.length}`;
  }
  if (filters.atLabel) {
    params.push(filters.atLabel);
    sql += `\n      AND ${LABEL_SQL} = $${params.length}`;
  }
  return sql;
}

interface KindRow {
  kind: string;
  standing?: string | null;
  estimate?: unknown;
  unit?: unknown;
  fidelity?: string | null;
  artifact_subtype?: string | null;
  case_verdict?: string | null;
  model_headline?: string | null;
}

/** The kind, and the verdict fields of that kind only (a claim carries none). */
export function kindFields(
  r: KindRow
): Pick<SearchResult, "kind" | "standing" | "estimate" | "unit" | "fidelity" | "artifact_subtype" | "case_verdict" | "model_headline"> {
  if (r.kind === "question") return { kind: "question", standing: r.standing ?? null };
  if (r.kind === "artifact") {
    const subtype = r.artifact_subtype ?? null;
    return {
      kind: "artifact",
      fidelity: r.fidelity ?? null,
      artifact_subtype: subtype,
      ...(subtype === "safety_case" ? { case_verdict: r.case_verdict ?? null } : {}),
      ...(subtype === "model" ? { model_headline: r.model_headline ?? null } : {}),
    };
  }
  if (r.kind === "quantity") {
    return { kind: "quantity", estimate: r.estimate ?? null, unit: r.unit ?? null };
  }
  return { kind: "claim" };
}

function prizeFields(r: { prize_micro_usd?: unknown; checked?: unknown }): {
  prize_micro_usd: number | null;
  checked: "proof" | "disproof" | null;
} {
  return {
    prize_micro_usd:
      r.prize_micro_usd === null || r.prize_micro_usd === undefined
        ? null
        : Number(r.prize_micro_usd),
    checked:
      r.checked === "proof" ? "proof" : r.checked === "disproof" ? "disproof" : null,
  };
}

/**
 * Hybrid search: keyword (tsvector) OR semantic (pgvector) matching for recall,
 * ranked by cosine similarity to the query embedding, keyword rank as tiebreak.
 * `similarity_score` is the cosine similarity (0 for claims with no embedding).
 *
 * Where the query cannot be embedded it searches on words alone, and `note`
 * says so and why. The reads pass the note on with the results: a Steward
 * that read a fallback's empty list as the graph's silence would mint what
 * the graph already holds (2026-12-21).
 */
export async function hybridSearch(
  query: string,
  options: { limit?: number; minSimilarity?: number } & SearchFilters = {}
): Promise<{ results: SearchResult[]; total: number; note?: string }> {
  const {
    limit = 20,
    minSimilarity = 0.3,
    assessed = "all",
    minImportance = 0,
    withPrizes = false,
    claimType,
    tagId,
    kind,
    atLabel,
  } = options;
  const filters: SearchFilters = { assessed, minImportance, withPrizes, claimType, tagId, kind, atLabel };

  let embedding: number[] | null = null;
  let note = "";
  try {
    embedding = await generateEmbedding(query);
  } catch (err) {
    note = wordsOnlyNote(err);
    // Fall back to keyword-only search if embedding fails. Loudly: the
    // fallback has no proximity ordering, so a quiet failure here looks
    // like "search is broken" rather than "embeddings are down" (#43).
    console.warn(
      `Search embedding failed; falling back to keyword-only ranking: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (embedding) {
    return hybridSearchWithEmbedding(query, embedding, limit, minSimilarity, filters);
  }
  return { ...(await keywordSearch(query, limit, filters)), note };
}

/**
 * What a reader is told of a search that ran on words alone. A platform
 * fault is told by its class; the provider's own text stays in the logs.
 */
export function wordsOnlyNote(err: unknown): string {
  return (
    `${meaningSearchDidNotRun(err)} These are the nodes that share words with the query, those with every word first. A node worded ` +
    `differently is not among them, so few results, or none, do not show that the graph lacks one.`
  );
}

/** Whether a query went unembedded because the deployment makes no embeddings for this work, not because of a failure. */
export function makesNoEmbeddings(err: unknown): boolean {
  const name = err instanceof Error ? err.name : "";
  return name === "EmbeddingsNotConfiguredError" || name === "ProviderNotClearedError";
}

/** The sentence that says a search by meaning did not run, and why where that can be said. */
export function meaningSearchDidNotRun(err: unknown): string {
  const fault = platformFaultOf(err);
  return (
    `Search by meaning did not run` +
    (fault
      ? ` because of ${PLATFORM_FAULT_LABELS[fault]}`
      : makesNoEmbeddings(err)
        ? `: this deployment is set up to make no embeddings for this work`
        : ``) +
    `.`
  );
}

/**
 * The words of parameter $1 as a query any one of them satisfies. The
 * websearch syntax asks for every word, which suits a few chosen terms and
 * finds nothing for a sentence.
 */
export const ANY_WORD_SQL = `replace(plainto_tsquery('english', $1)::text, ' & ', ' | ')::tsquery`;

async function hybridSearchWithEmbedding(
  query: string,
  embedding: number[],
  limit: number,
  minSimilarity: number,
  filters: SearchFilters
): Promise<{ results: SearchResult[]; total: number }> {
  const embeddingStr = `[${embedding.join(",")}]`;

  const params: unknown[] = [query, embeddingStr, minSimilarity];
  const filterSql = filterClauses(filters, params);
  params.push(limit);
  const limitIdx = params.length;
  const claimsTable = await searchableClaims();

  // Order by semantic proximity, not a keyword/semantic blend: ts_rank and
  // cosine similarity live on different scales, so blending scrambled the
  // proximity order (#43). Keyword matching still widens recall via the WHERE
  // clause; ts_rank only breaks ties. COALESCE pins claims with NULL
  // embeddings to score 0 so they sort after every scored row.
  const rows = await rawQuery<
    SearchResult & { text_rank: number; semantic_score: number }
  >(
    `
    SELECT c.id, c.text, c.claim_type, c.state, ${LABEL_SQL} AS label, ${importanceSql("c")} AS importance,
      ts_rank(c.text_search, websearch_to_tsquery('english', $1)) AS text_rank,
      1 - (c.embedding <=> $2::vector) AS semantic_score,
      a.status AS assessment_status, a.confidence AS assessment_confidence,
      ${PRIZE_SELECT_SQL}, ${KIND_SELECT_SQL}
    FROM ${claimsTable} c
    LEFT JOIN assessments_in_force a ON a.claim_id = c.id
    ${PRIZE_JOIN_SQL}
    ${kindJoinSql()}
    WHERE c.state = 'active' AND c.merged_into IS NULL
      AND (c.text_search @@ websearch_to_tsquery('english', $1)
           OR 1 - (c.embedding <=> $2::vector) > $3)${filterSql}
    ORDER BY COALESCE(1 - (c.embedding <=> $2::vector), 0) DESC,
      ts_rank(c.text_search, websearch_to_tsquery('english', $1)) DESC
    LIMIT $${limitIdx}
    `,
    params
  );

  const results = rows.map((r) => ({
    id: r.id,
    ...kindFields(r),
    text: r.text,
    claim_type: r.claim_type,
    state: r.state,
    label: r.label,
    similarity_score: r.semantic_score ?? 0,
    importance: r.importance,
    assessment_status: r.assessment_status,
    assessment_confidence: r.assessment_confidence,
    ...prizeFields(r),
  }));

  await markSeveralInForce(results, (r) => r.id);
  await attachAssessmentWork(results, (r) => r.id);
  return { results, total: results.length };
}

async function keywordSearch(
  query: string,
  limit: number,
  filters: SearchFilters
): Promise<{ results: SearchResult[]; total: number }> {
  const params: unknown[] = [query];
  const filterSql = filterClauses(filters, params);
  params.push(limit);
  const limitIdx = params.length;
  const claimsTable = await searchableClaims();

  const rows = await rawQuery<SearchResult & { text_rank: number }>(
    `
    SELECT c.id, c.text, c.claim_type, c.state, ${LABEL_SQL} AS label, ${importanceSql("c")} AS importance,
      ts_rank(c.text_search, ${ANY_WORD_SQL}) AS text_rank,
      a.status AS assessment_status, a.confidence AS assessment_confidence,
      ${PRIZE_SELECT_SQL}, ${KIND_SELECT_SQL}
    FROM ${claimsTable} c
    LEFT JOIN assessments_in_force a ON a.claim_id = c.id
    ${PRIZE_JOIN_SQL}
    ${kindJoinSql()}
    WHERE c.state = 'active' AND c.merged_into IS NULL
      AND (c.text_search @@ websearch_to_tsquery('english', $1) OR c.text_search @@ ${ANY_WORD_SQL})${filterSql}
    ORDER BY (c.text_search @@ websearch_to_tsquery('english', $1)) DESC, text_rank DESC
    LIMIT $${limitIdx}
    `,
    params
  );

  const results = rows.map((r) => ({
    id: r.id,
    ...kindFields(r),
    text: r.text,
    claim_type: r.claim_type,
    state: r.state,
    label: r.label,
    similarity_score: r.text_rank ?? 0,
    importance: r.importance,
    assessment_status: r.assessment_status,
    assessment_confidence: r.assessment_confidence,
    ...prizeFields(r),
  }));

  await markSeveralInForce(results, (r) => r.id);
  await attachAssessmentWork(results, (r) => r.id);
  return { results, total: results.length };
}

/**
 * Keyword-only retrieval for the Matcher (#725): active, unmerged nodes whose
 * wording contains every term (websearch syntax, so a quoted phrase stays a
 * phrase), ranked by text rank. It reaches what embeddings serve badly (a
 * problem-list number, a theorem's or a person's name) and every node whose
 * embedding failed at creation, which the cosine search cannot see.
 * `similarity_score` carries the text rank, not a cosine.
 */
export async function keywordClaimSearch(
  query: string,
  options: { limit?: number; excludeId?: string; excludeArtifacts?: boolean } = {}
): Promise<SearchResult[]> {
  const { limit = 20, excludeId } = options;
  const params: unknown[] = [query, limit];
  let excludeClause = options.excludeArtifacts ? "AND c.kind <> 'artifact'" : "";
  if (excludeId) {
    excludeClause += " AND c.id != $3";
    params.push(excludeId);
  }
  const claimsTable = await searchableClaims();
  const rows = await rawQuery<SearchResult & { text_rank: number }>(
    `
    SELECT c.id, c.kind, c.text, c.claim_type, c.state, ${importanceSql("c")} AS importance,
      ts_rank(c.text_search, websearch_to_tsquery('english', $1)) AS text_rank,
      a.status AS assessment_status, a.confidence AS assessment_confidence
    FROM ${claimsTable} c
    LEFT JOIN assessments_in_force a ON a.claim_id = c.id
    WHERE c.state = 'active' AND c.merged_into IS NULL
      AND c.text_search @@ websearch_to_tsquery('english', $1)
      ${excludeClause}
    ORDER BY text_rank DESC
    LIMIT $2
    `,
    params
  );
  return markedRows(rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    text: r.text,
    claim_type: r.claim_type,
    state: r.state,
    label: r.label,
    similarity_score: r.text_rank ?? 0,
    importance: r.importance,
    assessment_status: r.assessment_status,
    assessment_confidence: r.assessment_confidence,
  })));
}

/**
 * Find semantically similar claims using pgvector cosine similarity.
 */
export async function findSimilarClaims(
  embedding: number[],
  options: { limit?: number; minSimilarity?: number; excludeId?: string; excludeArtifacts?: boolean } = {}
): Promise<SearchResult[]> {
  const { limit = 20, minSimilarity = 0.85, excludeId } = options;
  const embeddingStr = `[${embedding.join(",")}]`;

  const params: unknown[] = [embeddingStr, minSimilarity, limit];
  // An artifact is never the same node as a claim, quantity or question
  // (§II.6): the Matcher judging one of those is not shown artifacts.
  let excludeClause = options.excludeArtifacts ? "AND c.kind <> 'artifact'" : "";
  if (excludeId) {
    excludeClause += " AND c.id != $4";
    params.push(excludeId);
  }
  const claimsTable = await searchableClaims();

  const rows = await rawQuery<SearchResult & { semantic_score: number }>(
    `
    SELECT c.id, c.kind, c.text, c.claim_type, c.state, ${importanceSql("c")} AS importance,
      1 - (c.embedding <=> $1::vector) AS semantic_score,
      a.status AS assessment_status, a.confidence AS assessment_confidence
    FROM ${claimsTable} c
    LEFT JOIN assessments_in_force a ON a.claim_id = c.id
    WHERE c.state = 'active' AND c.merged_into IS NULL
      AND 1 - (c.embedding <=> $1::vector) > $2
      ${excludeClause}
    ORDER BY semantic_score DESC
    LIMIT $3
    `,
    params
  );

  return markedRows(rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    text: r.text,
    claim_type: r.claim_type,
    state: r.state,
    label: r.label,
    similarity_score: r.semantic_score,
    importance: r.importance,
    assessment_status: r.assessment_status,
    assessment_confidence: r.assessment_confidence,
  })));
}

/** An artifact a search for the Matcher returned: its title and its specification's words. */
export interface ArtifactSearchHit {
  id: string;
  text: string;
  statement: string;
  similarity_score: number;
}

/**
 * The artifacts of one kind for the Matcher to judge an artifact's
 * proposal against (§II.6): by meaning when `embedding` is given, by the
 * words of the title or the specification when `keywords` is. Retrieval,
 * not decision: the Matcher decides whether any of them is the same.
 */
export async function searchArtifacts(input: {
  subtype: string;
  embedding?: number[] | null;
  keywords?: string | null;
  minSimilarity?: number;
  limit?: number;
}): Promise<ArtifactSearchHit[]> {
  const claimsTable = await searchableClaims();
  const limit = input.limit ?? 20;
  if (input.embedding) {
    return rawQuery<ArtifactSearchHit>(
      `SELECT c.id, c.text, s.statement, (1 - (c.embedding <=> $1::vector))::float8 AS similarity_score
         FROM ${claimsTable} c
         JOIN artifact_specs s ON s.claim_id = c.id AND s.subtype = $2${oneForKeySql("artifact_specs", "s", ["claim_id"])}
        WHERE c.kind = 'artifact' AND c.state = 'active' AND c.merged_into IS NULL AND c.embedding IS NOT NULL
          AND 1 - (c.embedding <=> $1::vector) > $3
        ORDER BY c.embedding <=> $1::vector
        LIMIT $4`,
      [`[${input.embedding.join(",")}]`, input.subtype, input.minSimilarity ?? 0, limit]
    );
  }
  if (input.keywords?.trim()) {
    return rawQuery<ArtifactSearchHit>(
      `SELECT c.id, c.text, s.statement,
              ts_rank(to_tsvector('english', c.text || ' ' || s.statement), websearch_to_tsquery('english', $1))::float8 AS similarity_score
         FROM ${claimsTable} c
         JOIN artifact_specs s ON s.claim_id = c.id AND s.subtype = $2${oneForKeySql("artifact_specs", "s", ["claim_id"])}
        WHERE c.kind = 'artifact' AND c.state = 'active' AND c.merged_into IS NULL
          AND to_tsvector('english', c.text || ' ' || s.statement) @@ websearch_to_tsquery('english', $1)
        ORDER BY similarity_score DESC
        LIMIT $3`,
      [input.keywords.trim(), input.subtype, limit]
    );
  }
  return [];
}
