import { z } from "zod";
import {
  uuidSchema,
  claimTypeEnum,
  claimStateEnum,
  assessmentStatusEnum,
  informationDepthEnum,
  stanceEnum,
  claimLinkKindEnum,
} from "./common.js";
import { nodeKindEnum } from "./kinds.js";

// ---- Request schemas ----

export const assessedFilterEnum = z.enum(["all", "assessed", "unassessed"]);

export const claimSearchParams = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  min_similarity: z.coerce.number().min(0).max(1).default(0.3),
  assessed: assessedFilterEnum.default("all"),
  min_importance: z.coerce.number().min(0).max(1).default(0),
});

// Browse-feed filters share the assessment/importance levers with search.
export const claimListParams = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  cursor: z.string().optional(),
  state: z.string().optional(),
  assessed: assessedFilterEnum.default("all"),
  min_importance: z.coerce.number().min(0).max(1).default(0),
});

export const claimGetParams = z.object({
  information_depth: informationDepthEnum.default("standard"),
  // Optional cap on how deep the decomposition tree is fetched (default 10).
  // The claim map renders three rings per view, so it asks for less. The real
  // cost bound is the node cap (MAX_TREE_NODES), not depth: a level-at-a-time
  // walk stops as soon as a tree runs out, so a high cap only costs on trees
  // that are genuinely that deep. Real claims already exceed a depth of 5.
  depth: z.coerce.number().int().min(1).max(20).optional(),
});

// GET /claims/:id/dependents (issue #102) — reverse decomposition edges,
// paginated because hub claims can have hundreds of dependents while consumers
// typically show a handful plus a count.
export const claimDependentsParams = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  // How many edges to walk upward. 1 (the default) is the direct dependents,
  // served by the paginated SQL query. Above 1 walks transitively, which is
  // what answers "what is load-bearing here" — a claim's weight often sits two
  // edges up, in a dependent of a dependent.
  depth: z.coerce.number().int().min(1).max(8).default(1),
});

export const claimProposeBody = z.object({
  // The proposed wording, judged on its text alone. There is no argument
  // field: the case for or against a node goes on it once it exists, as a
  // contribution reviewed on its merits (an `argument` sent by an older
  // client is dropped here, never stored).
  claim: z.string().min(1).max(2000),
  kind: z.enum(["claim", "question", "quantity"]).default("claim"),
  // Assess the node as soon as review accepts it (the default), paid by
  // the proposal's charge; false proposes it without assessing.
  assess: z.boolean().default(true),
});

export const claimPatchBody = z.object({
  argument: z.object({
    stance: stanceEnum,
    content: z.string().min(1).max(5000),
    evidence_urls: z.array(z.string().url()).optional(),
  }),
});

// ---- Response schemas ----

export const claimResponse = z.object({
  id: uuidSchema,
  // Absent on payloads from before kinds existed, which held claims only.
  kind: nodeKindEnum.optional(),
  text: z.string(),
  claim_type: claimTypeEnum,
  state: claimStateEnum,
  decomposition_status: z.string(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const assessmentResponse = z.object({
  id: uuidSchema,
  status: assessmentStatusEnum,
  // Verdict confidence — how sure the Steward is of the status, not P(true).
  confidence: z.number(),
  // The other reading (§IV.2): the status the evidence could otherwise be read
  // as; null where none was named. Optional so pre-deploy responses parse.
  alternative_status: assessmentStatusEnum.nullable().optional(),
  // Credence that the claim is true; null where one number would be false
  // precision (constitution §III.2). Optional so pre-deploy responses still parse.
  claim_credence: z.number().nullable().optional(),
  summary: z.string(),
  reasoning_trace: z.string(),
  subclaim_summary: z.record(z.string(), z.unknown()),
  assessed_at: z.string(),
  // The retired label (contested, unsupported) migration 0066 carried the
  // status over from; it has not been re-judged, so treat it as provisional,
  // not a finding (#848). null otherwise.
  relabeled_from: z.string().nullable().optional(),
});

export const searchResultItem = z.object({
  id: uuidSchema,
  text: z.string(),
  claim_type: z.string(),
  state: z.string(),
  similarity_score: z.number(),
  assessment_status: assessmentStatusEnum.nullable(),
  assessment_confidence: z.number().nullable(),
});

export const searchResponse = z.object({
  results: z.array(searchResultItem),
  total: z.number(),
});

export const treeNodeResponse: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    id: uuidSchema,
    text: z.string(),
    claim_type: z.string(),
    state: z.string(),
    depth: z.number(),
    relation_type: z.string().nullable(),
    reasoning: z.string().nullable(),
    confidence: z.number().nullable(),
    assessment_status: assessmentStatusEnum.nullable(),
    assessment_confidence: z.number().nullable(),
    // Credence that the node's claim is true (#238); null where the Steward
    // stated none (constitution §IV.2: the omission is itself information).
    // Optional so pre-deploy responses still parse.
    assessment_credence: z.number().nullable().optional(),
    // Steward-seeded prior credence (#285): the parent claim's Steward's
    // preliminary probability the claim is true, recorded when the subclaim
    // was minted. Present only while the node has NO current assessment (the
    // node still reads as unassessed); a hint for scan surfaces, not a verdict.
    seed_credence: z.number().nullable().optional(),
    // What examination the node has had (#543, coverage-service.ts): whether
    // a judgment of it is in force, for any kind, and what that judgment was
    // made on. `examined: false` is not a finding either way. A node of a
    // tree carries the short form: `on` lists only what goes beyond public
    // evidence and is left out when nothing does. Optional so older payloads
    // parse, and absent when the read of it failed.
    coverage: z
      .object({ examined: z.boolean(), on: z.array(z.string()).optional() })
      .optional(),
    argument_id: uuidSchema.nullable(),
    argument_name: z.string().nullable(),
    argument_stance: stanceEnum.nullable(),
    // The argument's written form (issue #129): brief prose with inline
    // [[claim:<uuid>]] references, stating how the grouped subclaims combine.
    argument_content: z.string().nullable(),
    // The steward's current evaluation of the argument (issues #173, #540):
    // how far the conclusion follows if the premises hold (verdict: certain |
    // likely | slight | none), whether the argument is decisive as its
    // premises now stand, and which premises bear the weight (prose with
    // inline [[claim:<uuid>]] references). Null until the steward has
    // evaluated the argument.
    argument_verdict: z.string().nullable(),
    argument_decisive: z.boolean().nullable().optional(),
    argument_evaluation: z.string().nullable(),
    // Kinds (constitution §II.1, §II.5): what an argument about a quantity shows
    // about its value, the node's kind, a quantity's current estimate and
    // unit, and a question's standing. Optional so older payloads parse.
    argument_shows: z.unknown().nullable().optional(),
    node_kind: nodeKindEnum.optional(),
    estimate: z.unknown().nullable().optional(),
    unit: z.unknown().nullable().optional(),
    standing: z.string().nullable().optional(),
    // An artifact (constitution §II.6): which one, its fidelity, and a safety
    // case's verdict. Neither is a status. Present only on an artifact.
    artifact_subtype: z.string().nullable().optional(),
    fidelity: z.string().nullable().optional(),
    case_verdict: z.string().nullable().optional(),
    // Present only on a node with no judgment whose Steward passes failed
    // and parked it (#846): it will not be judged on its own. The reason is
    // a fixed public class, never the raw error.
    steward_parked: z
      .object({
        reason: z.string(),
        reason_label: z.string(),
        since: z.string().nullable(),
        failed_passes: z.number(),
      })
      .optional(),
    children: z.array(treeNodeResponse),
    // Set (true) only on a repeated occurrence of a shared subclaim: the graph
    // is a DAG, and the node's children are rendered at its first occurrence
    // in this response rather than duplicated here.
    subtree_collapsed: z.boolean().optional(),
    // Set (true) only when the response's node cap dropped some of this
    // node's children — the tree is bounded, never silently complete-looking.
    children_truncated: z.boolean().optional(),
  })
);

export interface TreeNode {
  id: string;
  text: string;
  claim_type: string;
  state: string;
  depth: number;
  relation_type: string | null;
  reasoning: string | null;
  confidence: number | null;
  assessment_status: string | null;
  assessment_confidence: number | null;
  assessment_credence?: number | null;
  seed_credence?: number | null;
  coverage?: { examined: boolean; on?: string[] };
  argument_id: string | null;
  argument_name: string | null;
  argument_stance: string | null;
  argument_content: string | null;
  argument_verdict: string | null;
  argument_decisive?: boolean | null;
  argument_evaluation: string | null;
  argument_shows?: unknown | null;
  node_kind?: "claim" | "quantity" | "question" | "artifact";
  estimate?: unknown | null;
  unit?: unknown | null;
  standing?: string | null;
  artifact_subtype?: string | null;
  fidelity?: string | null;
  case_verdict?: string | null;
  steward_parked?: { reason: string; reason_label: string; since: string | null; failed_passes: number };
  /** On a graph with more than one label: the label the edge into this node is recorded at, and its argument's. */
  label?: string;
  argument_label?: string;
  /** Where a label the reader reads has set the edge, or its argument, aside: that label and its reason. */
  set_aside?: { at: string; reason: string | null };
  argument_set_aside?: { at: string; reason: string | null };
  children: TreeNode[];
  subtree_collapsed?: boolean;
  children_truncated?: boolean;
}

export const claimDetailResponse = z.object({
  claim: claimResponse,
  assessment: assessmentResponse.nullable(),
  subclaim_count: z.number(),
  // Steward-seeded prior (#285): served only while the claim has no current
  // assessment. `seeded_by` names the parent claim whose Steward wrote it, so
  // the UI can label the note preliminary and attribute it mechanically.
  seed: z
    .object({
      credence: z.number().nullable(),
      note: z.string().nullable(),
      seeded_by: z
        .object({ id: uuidSchema, text: z.string() })
        .nullable(),
    })
    .nullable()
    .optional(),
  tree: treeNodeResponse.optional(),
  arguments: z
    .array(
      z.object({
        id: uuidSchema,
        stance: stanceEnum,
        content: z.string(),
        created_by: z.string(),
        created_at: z.string(),
        // Steward evaluation of the inference (issues #173, #540): how far
        // the conclusion follows if the premises hold, and whether the
        // argument is decisive as its premises now stand. Null until judged.
        verdict: z.string().nullable().optional(),
        decisive: z.boolean().nullable().optional(),
        evaluation: z.string().nullable().optional(),
      })
    )
    .optional(),
  instances: z
    .array(
      z.object({
        id: uuidSchema,
        source_id: uuidSchema,
        verbatim_text: z.string(),
        context: z.string().nullable(),
        confidence: z.number(),
        source_title: z.string(),
        source_url: z.string().nullable(),
      })
    )
    .optional(),
  // Lateral links (#436): see-also claims with the reason for each. Not part
  // of the tree, never a dependency.
  related: z
    .array(
      z.object({
        link_id: uuidSchema,
        kind: claimLinkKindEnum,
        reasoning: z.string(),
        created_by: z.string(),
        created_at: z.string(),
        id: uuidSchema,
        text: z.string(),
        claim_type: z.string(),
        assessment_status: z.string().nullable(),
        assessment_confidence: z.number().nullable(),
        assessment_credence: z.number().nullable(),
      })
    )
    .optional(),
});

// ---- Assessment history / trajectory schemas ----

export const assessmentHistoryParams = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  since: z.coerce.date().optional(),
  until: z.coerce.date().optional(),
});

export const assessmentHistoryItem = z.object({
  id: uuidSchema,
  claim_id: uuidSchema,
  status: assessmentStatusEnum,
  confidence: z.number(),
  alternative_status: assessmentStatusEnum.nullable().optional(),
  claim_credence: z.number().nullable().optional(),
  summary: z.string(),
  reasoning_trace: z.string(),
  is_current: z.boolean(),
  subclaim_summary: z.record(z.string(), z.unknown()),
  trigger: z.string().nullable(),
  trigger_context: z.string().nullable(),
  assessed_at: z.string(),
});

export const assessmentHistoryResponse = z.object({
  assessments: z.array(assessmentHistoryItem),
  total: z.number(),
});

export const trajectoryPoint = z.object({
  status: assessmentStatusEnum,
  confidence: z.number(),
  assessed_at: z.string(),
  is_current: z.boolean(),
  trigger: z.string().nullable(),
});

export const assessmentTrajectoryResponse = z.object({
  current: trajectoryPoint.nullable(),
  history: z.array(trajectoryPoint),
  total_assessments: z.number(),
  status_transitions: z.number(),
});

// ---- Unified claim event log (issue #175) ----

// The window is generous because the page renders the whole record at once;
// heavily disputed claims are exactly the ones whose history matters most.
export const claimEventsParams = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export const claimProposeResponse = z.object({
  claim: claimResponse,
  argument: z.object({
    id: uuidSchema,
    stance: stanceEnum,
    content: z.string(),
    created_by: z.string(),
    created_at: z.string(),
  }),
  job_id: uuidSchema,
});
