import { rawQuery } from "../db/client.js";
import { layered, lowerRowSql, oneCutForClaimSql, oneDefinitionForQuantitySql } from "./layer-service.js";
import { evaluationsInForce, judgmentsInForce, markSeveralInForce, severalEvaluationsNote, severalInForceNote } from "./judgment-version-service.js";
import type { TreeNode } from "../schemas/claim.js";
import {
  stewardParkSelectSql,
  stewardParkedField,
  type StewardParkRow,
} from "./steward-park-reason.js";
import {
  argumentLeanCheckLateralSql,
  checkedKindSql,
  formalExistsSql,
  leanCheckSummaryFromLateral,
  liveBountySql,
  type LeanCheckSummary,
} from "./formalization-service.js";
import { coverageRow, summarizeCoverage, type CoverageSummary } from "./coverage-service.js";
import { importanceSql, overlaid } from "./overlay-service.js";

/**
 * The mathematics fields every node carries (docs/mathematics.md §8.3): the
 * amount of a live bounty, whether a machine-checked proof or disproof of
 * the published statement exists, and whether a published statement exists
 * at all. Optional on the shared TreeNode type so older payloads still parse.
 */
export interface TreeNodeMathFields {
  bounty_micro_usd: number | null;
  checked: "proof" | "disproof" | null;
  formal: boolean;
  /** The accepted check behind a machine-checked argument, on each of its edges. */
  argument_lean_check: LeanCheckSummary | null;
}

export type MathTreeNode = TreeNode & TreeNodeMathFields;

/**
 * The kinds' fields every node carries (constitution §II.1, §II.5): what kind of
 * node it is, a quantity's current estimate and unit for the map's chip, and
 * a question's standing. Null where they do not apply.
 */
interface KindRowFields {
  node_kind: "claim" | "quantity" | "question" | "artifact";
  estimate: unknown | null;
  unit: unknown | null;
  standing: string | null;
  fidelity: string | null;
  case_verdict: string | null;
  model_headline: string | null;
  artifact_subtype: string | null;
}

// An artifact's fidelity and a safety case's verdict (constitution §II.6), and
// which artifact it is: its subtype is the same at every layer that holds its
// specification, so any row of it answers.
const ARTIFACT_SELECT_SQL = `aa.fidelity, aa.verdict AS case_verdict, aa.headline AS model_headline,
            CASE WHEN c.kind = 'artifact' THEN (SELECT s.subtype FROM artifact_specs s WHERE s.claim_id = c.id LIMIT 1) END AS artifact_subtype`;
const NODE_KIND_SELECT_SQL = `c.kind AS node_kind, qe.estimate, qd.unit, qa.standing, ${ARTIFACT_SELECT_SQL}`;

/**
 * The parked marker (#846) for the tree's queries, which join the current
 * judgment of each kind as `a`, `qe` and `qa`: set only on a node that has
 * none of the three, so a parent's reader can tell a premise that will not
 * be judged on its own from one that is merely waiting.
 */
const NODE_PARK_SELECT_SQL = stewardParkSelectSql(
  "c",
  "a.id IS NULL AND qe.claim_id IS NULL AND qa.claim_id IS NULL"
);
// One definition for a quantity where two layers each hold one (layer-service.ts).
const nodeKindJoinSql = () => `LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
         LEFT JOIN quantity_definitions qd ON qd.claim_id = c.id${oneDefinitionForQuantitySql("qd")}
         LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id
         LEFT JOIN artifact_assessments_in_force aa ON aa.claim_id = c.id`;

interface MathRowFields {
  bounty_micro_usd?: number | string | null;
  checked?: string | null;
  formal?: boolean | null;
}

interface TreeRootRow extends MathRowFields, KindRowFields, StewardParkRow {
  id: string;
  text: string;
  claim_type: string;
  state: string;
  assessment_status: string | null;
  assessment_confidence: number | null;
  assessment_credence: number | null;
  // Steward-seeded prior credence (#285), served only while the claim has no
  // current assessment (the SQL nulls it out once one exists) so a seed can
  // never sit beside — or masquerade as — a real credence.
  seed_credence: number | null;
}

interface TreeEdgeRow extends MathRowFields, KindRowFields, StewardParkRow {
  parent_id: string;
  id: string;
  text: string;
  claim_type: string;
  state: string;
  relation_type: string;
  reasoning: string | null;
  confidence: number | null;
  argument_id: string | null;
  argument_name: string | null;
  argument_stance: string | null;
  argument_content: string | null;
  argument_verdict: string | null;
  argument_decisive: boolean | null;
  argument_evaluation: string | null;
  // What the argument shows about a quantity's value (§III.2), in place of a stance.
  argument_shows: unknown | null;
  assessment_status: string | null;
  assessment_confidence: number | null;
  assessment_credence: number | null;
  seed_credence: number | null;
  lean_check_id?: string | null;
  lean_check_kind?: string | null;
  lean_check_verdict?: string | null;
  lean_check_at?: Date | null;
  lean_check_pin_id?: string | null;
  lean_check_sha256?: string | null;
  lean_check_submitted_by?: string | null;
  edge_label?: string | null;
  argument_label?: string | null;
  edge_set_aside?: { at: string; reason: string | null } | null;
  argument_set_aside?: { at: string; reason: string | null } | null;
}

/** The nearest layer's setting aside of the row `idSql` of `table`, as a JSON object or null. */
const setAsideJsonSql = (table: string, idSql: string) =>
  `(SELECT CASE WHEN o.value = 1 THEN jsonb_build_object('at', o.sensitivity_label, 'reason', o.reason) END
      FROM overlays o
     WHERE o.target_table = '${table}' AND o.target_id = ${idSql} AND o.kind = 'set_aside' AND o.ended_at IS NULL
     ORDER BY minerval_layer_depth(o.sensitivity_label) DESC, o.created_at DESC LIMIT 1)`;

/** What the tree's edge query adds on a graph with more than one label: which layer each edge and argument is at, and whether it is set aside. */
const layerColumnsSql = () =>
  overlaid()
    ? `, cr.sensitivity_label AS edge_label, arg.sensitivity_label AS argument_label,
              ${setAsideJsonSql("claim_relationships", "cr.id")} AS edge_set_aside,
              ${setAsideJsonSql("arguments", "arg.id")} AS argument_set_aside`
    : "";

/**
 * An edge held at two layers is listed once, by the lowest layer's row; the
 * higher row is still listed where it is grouped under an argument, which
 * is a fact of its own (claim-view-service.ts, listDirectSubclaims). Empty
 * on a graph with one layer.
 */
const onceSql = () =>
  layered()
    ? ` AND NOT (am.argument_id IS NULL AND ${lowerRowSql("claim_relationships", "cr", ["parent_claim_id", "child_claim_id", "relation_type"])} IS NOT NULL)`
    : "";

/** The per-node mathematics columns, for any query whose claim alias is `c`. */
const NODE_MATH_SELECT_SQL = `pb.amount_micro_usd AS bounty_micro_usd,
            ${checkedKindSql("c.id")} AS checked,
            ${formalExistsSql("c.id")} AS formal`;
const NODE_MATH_JOIN_SQL = `LEFT JOIN bounties pb ON pb.claim_id = c.id AND ${liveBountySql("pb")}`;

function mathFields(row: MathRowFields): Omit<TreeNodeMathFields, "argument_lean_check"> {
  return {
    bounty_micro_usd:
      row.bounty_micro_usd === null || row.bounty_micro_usd === undefined
        ? null
        : Number(row.bounty_micro_usd),
    checked: row.checked === "proof" || row.checked === "disproof" ? row.checked : null,
    formal: row.formal === true,
  };
}

/** An artifact's kind fields: which artifact, its fidelity, a safety case's verdict and a model's headline. */
function artifactFields(row: Pick<KindRowFields, "fidelity" | "case_verdict" | "model_headline" | "artifact_subtype">) {
  return {
    node_kind: "artifact" as const,
    artifact_subtype: row.artifact_subtype,
    fidelity: row.fidelity,
    ...(row.artifact_subtype === "safety_case" ? { case_verdict: row.case_verdict } : {}),
    ...(row.artifact_subtype === "model" ? { model_headline: row.model_headline } : {}),
  };
}

/**
 * The kinds' fields, present only where they apply: agents read trees and
 * pay for every field in context, and a node without `node_kind` is a claim.
 */
function kindFields(node: KindRowFields, edge: TreeEdgeRow | null): Partial<TreeNode> {
  const out: Partial<TreeNode> = {};
  if (edge?.argument_shows != null) out.argument_shows = edge.argument_shows;
  if (node.node_kind === "quantity") {
    out.node_kind = "quantity";
    out.estimate = node.estimate;
    out.unit = node.unit;
  } else if (node.node_kind === "question") {
    out.node_kind = "question";
    out.standing = node.standing;
  } else if (node.node_kind === "artifact") {
    Object.assign(out, artifactFields(node));
  }
  return out;
}

/**
 * Cap on distinct claims fetched into one tree response. The graph is a DAG
 * that densifies as subclaims are shared, so a tree render of it has no
 * natural size bound; this keeps a hub claim from turning one request into a
 * multi-megabyte payload. Nodes dropped by the cap are flagged on their
 * parent (`children_truncated`), never silently.
 */
const MAX_TREE_NODES = 500;

/**
 * Fetch the claim tree by a level-at-a-time walk with a visited set (at most
 * `maxDepth` queries), then assemble the nested tree.
 *
 * `maxDepth` bounds how many BFS levels (sequential queries) the walk runs; it
 * is NOT the cost guard. The walk exits the moment a level adds no new nodes,
 * so a generous cap only costs on trees that are genuinely that deep. What
 * bounds DB cost — and answers "a tree of thousands of subclaims isn't worth
 * computing" — is `maxNodes` (MAX_TREE_NODES): the walk stops fetching once it
 * has that many distinct claims, flagging the parents whose children it
 * dropped. Depth and breadth are separate levers; tune them separately.
 *
 * The default is deliberately shallow (3). The dominant consumer of a tree is
 * now an agent paying for its own context — a mandate's Grantmaker reading a
 * decomposition alongside its workspace and web-search results — and for that
 * reader depth is a TOKEN cost the node cap doesn't bound. Three levels is
 * where a disputed subclaim under a well-supported parent shows up; anything
 * deeper is a deliberate drill-down, asked for explicitly. Callers that render
 * rather than reason (the territory overview's subtree counts) pass their own.
 *
 * The graph is a DAG, not a tree: shared subclaims are the point of the
 * design. The previous recursive CTE re-expanded a diamond once per *path*,
 * so a shared node's whole subtree repeated for every route that reached it —
 * on dense subgraphs a single response carried the same subtree dozens of
 * times. The visited set fetches every node and edge exactly once, and
 * `assembleTree` renders a shared node's children only at its first
 * occurrence (later occurrences are stubs marked `subtree_collapsed`). The
 * visited set also makes a relationship cycle terminate for free.
 */
export async function getClaimTree(
  claimId: string,
  maxDepth: number = 3,
  maxNodes: number = MAX_TREE_NODES
): Promise<TreeNode | null> {
  const [root] = await rawQuery<TreeRootRow>(
    `SELECT c.id, c.text, c.claim_type, c.state,
            a.status AS assessment_status, a.confidence AS assessment_confidence,
            a.claim_credence AS assessment_credence,
            CASE WHEN a.id IS NULL THEN c.seed_credence END AS seed_credence,
            ${NODE_MATH_SELECT_SQL},
            ${NODE_KIND_SELECT_SQL},
            ${NODE_PARK_SELECT_SQL}
       FROM claims c
       LEFT JOIN assessments_in_force a ON a.claim_id = c.id
       ${NODE_MATH_JOIN_SQL}
       ${nodeKindJoinSql()}
      WHERE c.id = $1`,
    [claimId]
  );
  if (!root) return null;

  // parent id -> its outgoing edges, each carrying the child's node fields.
  // The (parent, child, relation) unique index plus visiting each parent
  // exactly once means no edge is fetched twice. An edge grouped under
  // several named arguments (#437) yields one row per argument, so the child
  // appears in each argument's group; the tree renders its subtree at the
  // first occurrence and collapses the rest, exactly as for a diamond.
  const childEdges = new Map<string, TreeEdgeRow[]>();
  const visited = new Set<string>([root.id]);
  // Parents that have children the node cap dropped from this response.
  const truncatedParents = new Set<string>();
  let frontier = [root.id];

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const rows = await rawQuery<TreeEdgeRow>(
      `SELECT cr.parent_claim_id AS parent_id,
              c.id, c.text, c.claim_type, c.state,
              cr.relation_type, cr.reasoning, cr.confidence,
              am.argument_id,
              arg.name AS argument_name, arg.stance AS argument_stance,
              arg.content AS argument_content,
              ae.verdict AS argument_verdict, ae.decisive AS argument_decisive,
              ae.content AS argument_evaluation, arg.shows AS argument_shows,
              a.status AS assessment_status, a.confidence AS assessment_confidence,
              a.claim_credence AS assessment_credence,
              CASE WHEN a.id IS NULL THEN c.seed_credence END AS seed_credence,
              ${NODE_MATH_SELECT_SQL},
              ${NODE_KIND_SELECT_SQL},
              ${NODE_PARK_SELECT_SQL},
              alc.lean_check_id, alc.lean_check_kind, alc.lean_check_verdict,
              alc.lean_check_at, alc.lean_check_pin_id, alc.lean_check_sha256,
              alc.lean_check_submitted_by${layerColumnsSql()}
         FROM claim_relationships cr
         JOIN claims c ON c.id = cr.child_claim_id
         LEFT JOIN assessments_in_force a ON a.claim_id = c.id
         LEFT JOIN argument_subclaims am ON am.relationship_id = cr.id
         LEFT JOIN arguments arg ON arg.id = am.argument_id
         LEFT JOIN argument_evaluations_in_force ae
                ON ae.argument_id = am.argument_id
         LEFT JOIN LATERAL ${argumentLeanCheckLateralSql("arg")} alc ON true
         ${NODE_MATH_JOIN_SQL}
         ${nodeKindJoinSql()}
        WHERE cr.parent_claim_id = ANY($1)
          AND c.state = 'active'${onceSql()}
        ORDER BY cr.created_at, cr.id, am.created_at, am.argument_id`,
      [frontier]
    );

    const next: string[] = [];
    for (const row of rows) {
      if (!visited.has(row.id)) {
        if (visited.size >= maxNodes) {
          truncatedParents.add(row.parent_id);
          continue;
        }
        visited.add(row.id);
        next.push(row.id);
      }
      // Edges into an already-visited node (a diamond, or a cycle back to an
      // ancestor) are kept — the node shows up under this parent too — but do
      // not re-enter the frontier, so nothing is expanded twice.
      const edges = childEdges.get(row.parent_id);
      if (edges) edges.push(row);
      else childEdges.set(row.parent_id, [row]);
    }
    frontier = next;
  }

  // What examination each node has had (#543), for the whole tree in one
  // query. A node's status field alone does not say it: a quantity and a
  // question never carry one, judged or not. A failure loses the field, never
  // the tree: absent is "not said", never "examined".
  const covered = await summarizeCoverage([...visited]).catch((err) => {
    console.error(`[tree] coverage failed for ${claimId}: ${err instanceof Error ? err.message : err}`);
    return null;
  });

  // Where more than one judgment of a node, or evaluation of an argument, is
  // in force for the reader, the row says how many (judgment-version-service.ts).
  // A failure loses the field, never the tree.
  const several = await judgmentsInForce([...visited]).catch(() => new Map<string, number>());
  const severalEvaluations = await evaluationsInForce(
    [...childEdges.values()].flat().map((edge) => edge.argument_id)
  ).catch(() => new Map<string, number>());

  return assembleTree(root, childEdges, truncatedParents, covered, several, severalEvaluations);
}

export interface DependentClaim {
  id: string;
  text: string;
  claim_type: string;
  // The dependent's kind (constitution §II.1, §II.5): a question depends on its
  // answers ('answers') and subquestions ('part_of') too.
  node_kind: "claim" | "quantity" | "question" | "artifact";
  /** On an artifact only (constitution §II.6): which one, its fidelity, and a safety case's verdict. */
  artifact_subtype?: string | null;
  fidelity?: string | null;
  case_verdict?: string | null;
  /** A model: its headline, where one is honest. */
  model_headline?: string | null;
  relation_type: string;
  // Why the dependent leans on this claim, per the edge (issue #199).
  reasoning: string;
  importance: number;
  assessment_status: string | null;
  assessment_confidence: number | null;
  assessment_credence: number | null;
  /** Present only where more than one judgment of the dependent is in force for the asker (judgment-version-service.ts). */
  judgments_in_force?: number;
  judgments_in_force_note?: string;
  // Mathematics (docs/mathematics.md §8.3), see TreeNodeMathFields.
  bounty_micro_usd: number | null;
  checked: "proof" | "disproof" | null;
  formal: boolean;
}

function dependentRow<T extends MathRowFields>(row: T): T & Omit<TreeNodeMathFields, "argument_lean_check"> {
  return { ...row, ...mathFields(row) };
}

/**
 * Get the claims that depend on (have as a subclaim) the given claim — the
 * reverse of the decomposition tree. Each row is a parent claim plus the
 * relationship edge by which it leans on this claim, and the parent's current
 * assessment. The first level of the agents' `get_dependents` walk.
 *
 * Ordered by importance so consumers that truncate (the claim map shows a few
 * chips plus a count) surface the most load-bearing dependents first.
 */
export async function getClaimDependents(claimId: string): Promise<DependentClaim[]> {
  const rows = await rawQuery<DependentClaim>(
    `SELECT cr.parent_claim_id AS id, c.text, c.claim_type, c.kind AS node_kind,
            cr.relation_type, cr.reasoning, ${importanceSql("c")} AS importance,
            a.status AS assessment_status, a.confidence AS assessment_confidence,
            a.claim_credence AS assessment_credence,
            ${NODE_MATH_SELECT_SQL},
            ${ARTIFACT_SELECT_SQL}
     FROM claim_relationships cr
     JOIN claims c ON c.id = cr.parent_claim_id
     LEFT JOIN assessments_in_force a ON a.claim_id = cr.parent_claim_id
     LEFT JOIN artifact_assessments_in_force aa ON aa.claim_id = c.id
     ${NODE_MATH_JOIN_SQL}
     WHERE cr.child_claim_id = $1 AND c.state = 'active'
     ORDER BY ${importanceSql("c")} DESC, a.confidence DESC NULLS LAST, c.text`,
    [claimId]
  );
  // An artifact's fields only on an artifact: agents pay for every field.
  // Where more than one judgment of a dependent is in force for the asker, the row says so.
  const out = rows.map(({ fidelity, case_verdict, model_headline, artifact_subtype, ...r }) =>
    dependentRow({
      ...r,
      ...(r.node_kind === "artifact"
        ? artifactFields({
            fidelity: fidelity ?? null,
            case_verdict: case_verdict ?? null,
            model_headline: model_headline ?? null,
            artifact_subtype: artifact_subtype ?? null,
          })
        : {}),
    })
  );
  await markSeveralInForce(out, (r) => r.id);
  return out;
}

/** A claim that says which side of a figure a quantity lies (relation 'cuts'). */
export interface QuantityCut {
  id: string;
  text: string;
  claim_type: string;
  direction: string;
  value: number;
  status: string | null;
  confidence: number | null;
  credence: number | null;
}

/**
 * The claims that cut a quantity. A cut joins a claim to the quantity by a
 * cut, not an edge, yet the claim's credence must agree with the quantity's
 * estimate (§III.3), so it is a dependent the quantity's Steward tells when the
 * estimate moves (§IV.6; #767). Empty for anything but a quantity.
 */
export async function getQuantityCuts(quantityId: string): Promise<QuantityCut[]> {
  return rawQuery<QuantityCut>(
    `SELECT c.id, c.text, c.claim_type, qc.direction, qc.value,
            a.status, a.confidence, a.claim_credence AS credence
       FROM quantity_cuts qc
       JOIN claims c ON c.id = qc.claim_id AND c.state = 'active'
       LEFT JOIN assessments_in_force a ON a.claim_id = c.id
      WHERE qc.quantity_id = $1${oneCutForClaimSql("qc")}
      ORDER BY ${importanceSql("c")} DESC, c.id`,
    [quantityId]
  );
}

/** One claim reached by walking upward, with how many edges away it sits. */
export interface TransitiveDependent extends DependentClaim {
  /** 1 = directly depends on the subject claim, 2 = depends on one of those. */
  depth: number;
}

/**
 * Walk UPWARD transitively: everything that rests on this claim, directly or
 * through a chain. The mirror of `getClaimTree`, and the answer to a question
 * nothing else here could answer — "what moves if this verdict changes?"
 *
 * Load-bearingness is the signal an allocator actually wants and it is not a
 * property of the claim itself: a modest-importance lemma carrying six
 * high-importance dependents is worth more attention than an isolated claim
 * scoring higher on `importance`. One level up (`getClaimDependents`) cannot
 * see that, because the weight often sits two edges away.
 *
 * Returned FLAT, ranked by importance, each row tagged with its depth, rather
 * than as a nested ancestor tree. The consumer is usually an agent paying for
 * its own context, and for "is this load-bearing" a ranked list plus a count
 * carries the whole signal at a fraction of the tokens a nested structure
 * would. Same guards as the downward walk: a visited set (so a diamond or a
 * cycle terminates), `maxDepth` levels, and `maxNodes` as the cost bound with
 * `truncated` set rather than silently dropping rows.
 */
export async function getTransitiveDependents(
  claimId: string,
  maxDepth: number = 3,
  maxNodes: number = MAX_TREE_NODES
): Promise<{ dependents: TransitiveDependent[]; total: number; truncated: boolean }> {
  const visited = new Set<string>([claimId]);
  const found: TransitiveDependent[] = [];
  let frontier = [claimId];
  let truncated = false;

  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const rows = await rawQuery<DependentClaim>(
      `SELECT DISTINCT ON (cr.parent_claim_id)
              cr.parent_claim_id AS id, c.text, c.claim_type, c.kind AS node_kind,
              cr.relation_type, cr.reasoning, ${importanceSql("c")} AS importance,
              a.status AS assessment_status, a.confidence AS assessment_confidence,
              a.claim_credence AS assessment_credence,
              ${NODE_MATH_SELECT_SQL}
         FROM claim_relationships cr
         JOIN claims c ON c.id = cr.parent_claim_id
         LEFT JOIN assessments_in_force a
                ON a.claim_id = cr.parent_claim_id
         ${NODE_MATH_JOIN_SQL}
        WHERE cr.child_claim_id = ANY($1) AND c.state = 'active'
        ORDER BY cr.parent_claim_id, ${importanceSql("c")} DESC`,
      [frontier]
    );

    const next: string[] = [];
    for (const row of rows) {
      if (visited.has(row.id)) continue;
      if (visited.size >= maxNodes) {
        truncated = true;
        continue;
      }
      visited.add(row.id);
      found.push({ ...dependentRow(row), depth });
      next.push(row.id);
    }
    frontier = next;
  }

  found.sort(
    (x, y) =>
      y.importance - x.importance ||
      (y.assessment_confidence ?? 0) - (x.assessment_confidence ?? 0) ||
      x.depth - y.depth
  );
  await markSeveralInForce(found, (r) => r.id);
  return { dependents: found, total: found.length, truncated };
}

/**
 * Paginated variant for GET /claims/:id/dependents (issue #102): the claim map
 * recentres often and only shows a handful of dependent chips plus a count, so
 * a hub claim with hundreds of dependents must not ship them all — nor drag
 * the whole deep payload (tree, arguments, instances) along for the ride.
 * `total` comes from a window function so page + count stay one query; the
 * offset-past-the-end case falls back to a bare count.
 */
export async function listClaimDependents(
  claimId: string,
  opts: { limit?: number; offset?: number } = {}
): Promise<{ dependents: DependentClaim[]; total: number }> {
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;
  const rows = await rawQuery<DependentClaim & { total: string }>(
    `SELECT cr.parent_claim_id AS id, c.text, c.claim_type, c.kind AS node_kind,
            cr.relation_type, cr.reasoning, ${importanceSql("c")} AS importance,
            a.status AS assessment_status, a.confidence AS assessment_confidence,
            a.claim_credence AS assessment_credence,
            ${NODE_MATH_SELECT_SQL},
            COUNT(*) OVER ()::text AS total
     FROM claim_relationships cr
     JOIN claims c ON c.id = cr.parent_claim_id
     LEFT JOIN assessments_in_force a ON a.claim_id = cr.parent_claim_id
     ${NODE_MATH_JOIN_SQL}
     WHERE cr.child_claim_id = $1 AND c.state = 'active'
     ORDER BY ${importanceSql("c")} DESC, a.confidence DESC NULLS LAST, c.text
     LIMIT $2 OFFSET $3`,
    [claimId, limit, offset]
  );
  if (rows.length === 0) {
    const [count] = await rawQuery<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM claim_relationships cr
         JOIN claims c ON c.id = cr.parent_claim_id
        WHERE cr.child_claim_id = $1 AND c.state = 'active'`,
      [claimId]
    );
    return { dependents: [], total: parseInt(count?.count ?? "0", 10) };
  }
  const dependents = rows.map(({ total: _total, ...dep }) => dependentRow(dep));
  await markSeveralInForce(dependents, (r) => r.id);
  return { dependents, total: parseInt(rows[0]!.total, 10) };
}

/**
 * Get direct subclaim count for a claim.
 */
export async function getSubclaimCount(claimId: string): Promise<number> {
  const rows = await rawQuery<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM claim_relationships cr
       JOIN claims c ON c.id = cr.child_claim_id
      WHERE cr.parent_claim_id = $1 AND c.state = 'active'`,
    [claimId]
  );
  return parseInt(rows[0]?.count ?? "0", 10);
}

/**
 * Assemble the fetched edges into a nested tree, depth-first from the root.
 *
 * A shared subclaim appears under every parent that links it (each occurrence
 * carrying that edge's relation/reasoning/argument), but its own children are
 * rendered only at its first occurrence — later occurrences are stubs with
 * `subtree_collapsed` set, which is what keeps a diamond from duplicating an
 * entire subtree in the serialized payload.
 */
function assembleTree(
  root: TreeRootRow,
  childEdges: Map<string, TreeEdgeRow[]>,
  truncatedParents: Set<string>,
  covered: Map<string, CoverageSummary> | null,
  several: Map<string, number> = new Map(),
  severalEvaluations: Map<string, number> = new Map()
): TreeNode {
  const expanded = new Set<string>();

  const render = (
    node: TreeRootRow | TreeEdgeRow,
    edge: TreeEdgeRow | null,
    depth: number
  ): TreeNode => {
    const first = !expanded.has(node.id);
    if (first) expanded.add(node.id);
    const edges = childEdges.get(node.id) ?? [];

    const treeNode: MathTreeNode = {
      id: node.id,
      text: node.text,
      claim_type: node.claim_type,
      state: node.state,
      depth,
      relation_type: edge?.relation_type ?? null,
      reasoning: edge?.reasoning ?? null,
      confidence: edge?.confidence ?? null,
      assessment_status: node.assessment_status,
      assessment_confidence: node.assessment_confidence,
      assessment_credence: node.assessment_credence,
      seed_credence: node.seed_credence,
      // The short form (coverage-service.ts): the tree is paid for per key.
      ...(covered?.has(node.id) ? { coverage: coverageRow(covered.get(node.id)) } : {}),
      ...(several.has(node.id)
        ? { judgments_in_force: several.get(node.id), judgments_in_force_note: severalInForceNote(several.get(node.id)!) }
        : {}),
      ...(edge?.argument_id && severalEvaluations.has(edge.argument_id)
        ? {
            argument_evaluations_in_force: severalEvaluations.get(edge.argument_id),
            argument_evaluations_in_force_note: severalEvaluationsNote(severalEvaluations.get(edge.argument_id)!),
          }
        : {}),
      argument_id: edge?.argument_id ?? null,
      argument_name: edge?.argument_name ?? null,
      argument_stance: edge?.argument_stance ?? null,
      argument_content: edge?.argument_content ?? null,
      argument_verdict: edge?.argument_verdict ?? null,
      argument_decisive: edge?.argument_decisive ?? null,
      argument_evaluation: edge?.argument_evaluation ?? null,
      // On a graph with more than one label: the label the edge is at, and
      // its argument's, and where a label the reader reads has set either
      // aside, that it has and why (overlay-service.ts).
      ...(edge?.edge_label ? { label: edge.edge_label } : {}),
      ...(edge?.argument_label ? { argument_label: edge.argument_label } : {}),
      ...(edge?.edge_set_aside ? { set_aside: edge.edge_set_aside } : {}),
      ...(edge?.argument_set_aside ? { argument_set_aside: edge.argument_set_aside } : {}),
      ...kindFields(node, edge),
      ...stewardParkedField(node),
      ...mathFields(node),
      argument_lean_check: edge ? leanCheckSummaryFromLateral(edge) : null,
      children: first ? edges.map((e) => render(e, e, depth + 1)) : [],
    };
    if (!first && edges.length > 0) treeNode.subtree_collapsed = true;
    if (truncatedParents.has(node.id)) treeNode.children_truncated = true;
    return treeNode;
  };

  return render(root, null, 0);
}
