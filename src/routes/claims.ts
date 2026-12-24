import {
  ASSESSMENT_CREDENCE_DESCRIPTION,
  ASSESSMENT_WORK_JSON_SCHEMA,
} from "../services/assessment-work-service.js";
import { attachArgumentEvidence, sendArgumentEvidenceBacklog } from "../services/argument-evidence-service.js";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { assessmentsInForce } from "../db/schema.js";
import { claimSearchParams, claimListParams, claimGetParams, claimDependentsParams, claimProposeBody, claimPatchBody, assessmentHistoryParams, claimEventsParams } from "../schemas/claim.js";
import { formatAssessmentHistoryRow, getAssessmentHistory, getAssessmentTrajectory, getKindJudgmentHistory } from "../services/assessment-service.js";
import {
  SINCE_ASSESSED_DESCRIPTION,
  getJudgmentInputs,
  sinceAssessed,
  summarizeJudgmentChanges,
} from "../services/judgment-inputs-service.js";
import { getClaimEvents } from "../services/claim-events-service.js";
import { hybridSearch } from "../services/search-service.js";
import { ARTIFACT_MATERIAL_MAX_CHARS, ARTIFACT_SUBTYPES, NODE_KINDS, proposedArtifactSchema, type NodeKind } from "../schemas/kinds.js";
import { getPage } from "../services/page-service.js";
import { membersOnly } from "../permissions.js";
import { COVERAGE_DESCRIPTION, COVERAGE_EVIDENCE, READER_COVERAGE_EVIDENCE, coverage, summarizeCoverage } from "../services/coverage-service.js";
import { getClaimTree, getSubclaimCount, getClaimDependents, getTransitiveDependents, listClaimDependents } from "../services/tree-service.js";
import { listRelatedClaims } from "../services/claim-link-service.js";
import { getQuantityDetail, getThresholdOf } from "../services/quantity-service.js";
import { getQuestionDetail } from "../services/question-service.js";
import { conclusionOf, exportCase, getArtifactDetail } from "../services/safety-case-service.js";
import { VIEW_SCHEMA_WORDS } from "../llm/tools/view-tools.js";
import { getViewContent, getViewSchema } from "../services/view-service.js";
import { KindError } from "../services/node-kind.js";
import { JUDGMENTS_IN_FORCE_DESCRIPTION, nodeVersions, severalInForceNote } from "../services/judgment-version-service.js";
import { listRequests } from "../services/request-service.js";
import { REQUEST_SCHEMA } from "./requests.js";
import { waitingMessages } from "../services/inbox-service.js";
import { getClaimById, listClaims, proposeClaim } from "../services/claim-service.js";
import { getClaimSourceMap } from "../services/source-map-service.js";
import { getProvenanceStory } from "../services/provenance-story-service.js";
import { listOrderedClaimInstances } from "../services/claim-instance-service.js";
import { getContributionRecordForClaim } from "../services/contribution-service.js";
import {
  addArgument,
  getArgumentsForClaim,
  getEvaluationStateForClaim,
  getRetiredArgumentsForClaim,
} from "../services/argument-service.js";
import { createArtifactProposal, createClaimProposal } from "../services/intake-service.js";
import { assembleClaimCitation } from "../services/citation-service.js";
import { assembleClaimNanopub } from "../services/nanopub-service.js";
import { assembleClaimScasp } from "../services/scasp-service.js";
import { assembleClaimMira } from "../services/mira-service.js";
import { gateContributor } from "../server/contributor-gate.js";
import { isDirectService } from "../server/plugins/auth.js";
import { chargeAgenticOp, refundAgenticOp } from "../server/plugins/quota.js";
import { attachChargeContribution } from "../services/owl-ledger-service.js";
import { allocateToClaimAssessment } from "../services/allocation-service.js";
import { assessmentUnderWay, createOrder, serializeOrder } from "../services/order-service.js";
import {
  createClaimMandate,
  GRANTMAKER_SHARE,
  MIN_DECOMPOSITION_OWLS,
} from "../services/claim-mandate-service.js";
import { getFundingLabelForJob } from "../services/grant-service.js";
import { developerDisclosure } from "../llm/model-developers.js";
import { emptyClaimExtras, loadClaimExtras } from "../services/claim-extras-service.js";
import { leanChecksByArgument } from "../services/formalization-service.js";
import { claimTypeEnum, uuidSchema } from "../schemas/common.js";
import { attachClaimTags, getTagsForSubject, resolveTagBySlug } from "../services/tag-service.js";
import { CLAIM_CARDS_MAX_IDS, getClaimCard, getClaimCards } from "../services/claim-card-service.js";
import { RESOLVED_FROM_SCHEMA } from "../services/claim-alias-service.js";
import { requirePermission } from "../server/require-permission.js";
import { MIRRORED_SCHEMA, mirroredFacts, refusePublicWorkOnMirroredNode } from "../services/mirrored-node-service.js";
import { mirrorRoles } from "../services/mirror-roles.js";
import { valuesByLabelOf, withLayer, withSetAside } from "../services/overlay-service.js";

// The mathematics read models beside the claim (docs/mathematics.md §11.1):
// composed from the formalization, prize, and attempt slices. A failure in
// one of them must not take the claim page down, so the loader degrades to
// the empty shapes the web app already defaults to, loudly.
async function claimExtrasOrEmpty(claimId: string) {
  try {
    return await loadClaimExtras(claimId);
  } catch (err) {
    console.error(
      `[claims] mathematics extras failed for ${claimId}: ${err instanceof Error ? err.message : err}`
    );
    return emptyClaimExtras();
  }
}

function parseWithPrizes(value: unknown): boolean {
  return value === true || value === "true" || value === "1";
}

const looseObject = { type: "object", nullable: true, additionalProperties: true } as const;
const looseArray = { type: "array", items: { type: "object", additionalProperties: true } } as const;

// The list and search items gain the live bounty amount and the derived
// machine-checked kind (§8.3), and the filters that read them.
const prizeItemProperties = {
  prize_micro_usd: { type: "number", nullable: true },
  checked: { type: "string", nullable: true },
} as const;
const prizeFilterProperties = {
  with_prizes: { type: "boolean", default: false },
  claim_type: { type: "string", enum: [...claimTypeEnum.options] },
} as const;

// Tags (#272): every list/search item carries the topic tags it holds, and
// both accept a tag slug as a filter. An unknown slug matches nothing rather
// than everything: a stale link to a retired topic should come up empty,
// not silently widen to the whole graph.
const tagRefSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    slug: { type: "string" },
    name: { type: "string" },
  },
} as const;
const tagItemProperties = {
  tags: { type: "array", items: tagRefSchema },
} as const;
const tagFilterProperties = {
  tag: { type: "string", description: "Only claims carrying this tag (slug)" },
} as const;
// Kinds (constitution §II.1, §II.5): every list/search item says whether it is a
// claim, a quantity or a question, and carries what stands where a claim's
// status would — a question's standing, a quantity's estimate and unit.
const kindItemProperties = {
  kind: { type: "string", enum: [...NODE_KINDS] },
  standing: { type: "string", nullable: true },
  // An artifact's fidelity (constitution §II.6); absent on every other kind.
  fidelity: { type: "string", nullable: true },
  // Which artifact: list, timeline, safety_case, view, model or other. Absent on every other kind.
  artifact_subtype: { type: "string", nullable: true },
  // A safety case: whether the case establishes its conclusion to its standard
  // (established, not_established). It is not the conclusion's status.
  case_verdict: { type: "string", nullable: true },
  // A model: its headline where one is honest (reliable, useful_approximation,
  // contested, poor, untested, superseded). Not any claim's status.
  model_headline: { type: "string", nullable: true },
  estimate: looseObject,
  unit: looseObject,
  // Only where more than one judgment of the node is in force for the reader (judgment-version-service.ts).
  judgments_in_force: { type: "integer", description: JUDGMENTS_IN_FORCE_DESCRIPTION },
  judgments_in_force_note: { type: "string" },
} as const;
const kindFilterProperties = {
  kind: { type: "string", enum: [...NODE_KINDS], description: "Only nodes of this kind" },
} as const;
// Labels: every list/search item says the label its node is filed at, and
// both accept one as a filter, as GET /sources does. A label the caller does
// not read matches nothing, as an unknown one does.
const labelItemProperties = {
  label: { type: "string" },
} as const;
const labelFilterProperties = {
  at_label: { type: "string", maxLength: 63, description: "Only nodes filed at this label" },
} as const;
function labelForFilter(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}
function kindForFilter(raw: unknown): NodeKind | undefined {
  return (NODE_KINDS as readonly unknown[]).includes(raw) ? (raw as NodeKind) : undefined;
}

const NO_SUCH_TAG = "00000000-0000-0000-0000-000000000000";
async function tagIdForFilter(raw: unknown): Promise<string | undefined> {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const tag = await resolveTagBySlug(raw);
  return tag?.id ?? NO_SUCH_TAG;
}

// Contributor-gate errors ({error: {code, message}}), shared with
// POST /contributions.
const errorEnvelopeSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
      },
    },
  },
} as const;

export const claimSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    // claim | quantity | question (constitution §II.1, §II.5).
    kind: { type: "string" },
    text: { type: "string" },
    claim_type: { type: "string" },
    state: { type: "string" },
    decomposition_status: { type: "string" },
    importance: { type: "number" },
    // How actively the claim is disputed or consulted (0..1); null until
    // judged. Shown beside the verdict, never folded into it (#524).
    contestation: { type: "number", nullable: true },
    steward_state: { type: "string" },
    // When a Steward run last started on it; null = never worked (#415).
    stewarded_at: { type: "string", format: "date-time", nullable: true },
    // What the last finished pass concluded (#1027): kind, summary, ended_at.
    last_pass: looseObject,
    // Why the canonical form runs in the direction it does (#360).
    canonical_direction_note: { type: "string", nullable: true },
    created_by: { type: "string" },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
} as const;

export const assessmentSchema = {
  type: "object",
  nullable: true,
  properties: {
    id: { type: "string", format: "uuid" },
    status: { type: "string" },
    // Verdict confidence — how sure the Steward is of the status, not P(true).
    confidence: { type: "number" },
    // The other reading (§IV.2): the status the evidence could otherwise be
    // read as; null where the Steward named none.
    alternative_status: { type: "string", nullable: true },
    // Credence that the claim is true; null where one number would be false
    // precision (constitution §III.2).
    claim_credence: { type: "number", nullable: true },
    summary: { type: "string" },
    reasoning_trace: { type: "string" },
    subclaim_summary: { type: "object", additionalProperties: true },
    assessed_at: { type: "string", format: "date-time" },
    // Raw API id of the model that produced the assessment (#294); null for
    // rows written before the column existed.
    model: { type: "string", nullable: true },
    // The run that wrote the verdict (GET /runs/:id).
    run_id: { type: "string", nullable: true },
    relabeled_from: {
      type: "string",
      nullable: true,
      description:
        "The retired label (contested, unsupported) migration 0066 carried this status over from (#524). " +
        "Set only until the claim is re-judged: the status has not been judged under its current label, " +
        "so treat it as provisional, not a finding. null otherwise.",
    },
    // Developer disclosure (#534): present when the claim names the
    // developer of the model that assessed it; absent otherwise.
    developer_disclosure: {
      type: "object",
      nullable: true,
      properties: {
        developer: { type: "string" },
        model: { type: "string" },
        matched: { type: "array", items: { type: "string" } },
      },
    },
    // Funding disclosure (§VI.3): present when the assessing run was paid work
    // (an assessment order or a named grant); absent for system work.
    funding: {
      type: "object",
      nullable: true,
      properties: {
        type: { type: "string" },
        label: { type: "string" },
        mandate: { type: "object", nullable: true, properties: { id: { type: "string" }, title: { type: "string" } } },
        stake: { type: "string", description: "A stake in the answer that the owner of the private graph that paid declared (constitution §VIII.5)." },
      },
    },
  },
} as const;

const errorEnvelope = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        request_id: { type: "string" },
      },
    },
  },
} as const;

// What examination a node has had (#543, services/coverage-service.ts), as
// GET /claims/:claim_id serves it beside the judgment, for every node,
// judged or not. Each node of `tree` carries the short form (coverageRow).
const coverageSchema = {
  type: "object",
  description: "On every node: " + COVERAGE_DESCRIPTION + ".",
  properties: {
    examined: { type: "boolean" },
    on: { type: "array", items: { type: "string", enum: [...COVERAGE_EVIDENCE] } },
    note: { type: "string" },
  },
} as const;

// What has changed under a node's judgment in force since it was written
// (#566, services/judgment-inputs-service.ts), as GET /claims/:claim_id
// serves it beside the judgment. Absent on a node with no judgment in force.
const sinceAssessedSchema = {
  type: "object",
  nullable: true,
  description:
    "Present on a node with a judgment in force (a claim's assessment, a quantity's estimate, " +
    "a question's assessment): " +
    SINCE_ASSESSED_DESCRIPTION +
    "; `note` then says so in words. " +
    "GET /claims/:claim_id/judgment-inputs (get_judgment_inputs) names the premises and sources.",
  properties: {
    recorded: { type: "boolean" },
    changed: { type: "boolean", nullable: true },
    note: { type: "string" },
    premises_rejudged: { type: "integer" },
    premises_moved: { type: "integer" },
    premises_added: { type: "integer" },
    premises_removed: { type: "integer" },
    sources_added: { type: "integer" },
    sources_removed: { type: "integer" },
    source_events: { type: "integer" },
  },
} as const;

// The claim card (src/services/claim-card-service.ts): the judgment whole,
// in a small fixed shape. Every key is always present; null means "none
// yet" (or "not this kind"), never an error.
export const claimCardSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    kind: { type: "string", enum: [...NODE_KINDS] },
    text: { type: "string" },
    state: { type: "string" },
    assessment_status: {
      type: "string",
      nullable: true,
      description:
        "A claim's current status; null when it has not been assessed, and for a quantity or question.",
    },
    judgments_in_force: { type: "integer", description: JUDGMENTS_IN_FORCE_DESCRIPTION },
    judgments_in_force_note: { type: "string" },
    assessment_confidence: {
      type: "number",
      nullable: true,
      description:
        "How sure the Steward is of the status (for a question, of the standing), 0..1. Not the probability that the claim is true.",
    },
    assessment_credence: { type: "number", nullable: true, description: ASSESSMENT_CREDENCE_DESCRIPTION },
    assessment_work: ASSESSMENT_WORK_JSON_SCHEMA,
    assessment_alternative_status: {
      type: "string",
      nullable: true,
      description:
        "The other reading: the status the evidence could otherwise be read as, where the Steward named one (for an inconclusive claim, whether the doubt runs toward supported or doubtful). Null when none was named, and for a quantity or question.",
    },
    standing: {
      type: "string",
      nullable: true,
      description: "A question's current standing; null for other kinds and until judged.",
    },
    estimate: {
      ...looseObject,
      description: "A quantity's current estimate; null for other kinds and until estimated.",
    },
    unit: { ...looseObject, description: "A quantity's unit; null for other kinds." },
    contestation: {
      type: "number",
      nullable: true,
      description:
        "How actively the claim is disputed or consulted, 0..1; null until judged. Reported beside the status, never folded into it.",
    },
    assessed_at: {
      type: "string",
      format: "date-time",
      nullable: true,
      description: "When the current judgment was made; null when there is none.",
    },
    updated_at: {
      type: "string",
      format: "date-time",
      description: "When the node itself last changed.",
    },
    page_url: { type: "string", description: "The node's public page." },
    // Null unless the id asked for was merged into another node (#884).
    resolved_from: RESOLVED_FROM_SCHEMA,
  },
  required: [
    "id",
    "kind",
    "text",
    "state",
    "assessment_status",
    "assessment_confidence",
    "assessment_credence",
    "assessment_work",
    "assessment_alternative_status",
    "standing",
    "estimate",
    "unit",
    "contestation",
    "assessed_at",
    "updated_at",
    "page_url",
    "resolved_from",
  ],
} as const;

const CARD_NOTE =
  "A card is the graph's judgment whole and nothing else: the node's text, " +
  "kind and state, its status with the confidence that goes with it (a " +
  "question's `standing`, a quantity's `estimate` and `unit`), its " +
  "`contestation`, when it was last assessed and last changed, and its " +
  "`page_url`. Every key is always present. An unassessed node is not an " +
  "error: its judgment fields are null. `resolved_from` is null unless the " +
  "id you asked for was merged into another node: then the card is the " +
  "survivor's, and where `resolved_from.stance_relation` is `opposed` its " +
  "judgment is of the opposite of what your id stated.";

/**
 * Parse `ids=<uuid>,<uuid>,...`: distinct ids in the order first given.
 * Returns a message instead when the list is malformed or over the cap.
 */
function parseCardIds(raw: unknown): { ids: string[] } | { error: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { error: "ids is required: a comma-separated list of claim ids" };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    if (!uuidSchema.safeParse(id).success) {
      return {
        error: `ids must be a comma-separated list of claim ids; "${part.trim()}" is not one`,
      };
    }
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length > CLAIM_CARDS_MAX_IDS) {
    return {
      error:
        `ids names ${ids.length} claims; one request takes at most ` +
        `${CLAIM_CARDS_MAX_IDS}. Ask for the rest in another request.`,
    };
  }
  return { ids };
}

export async function claimRoutes(app: FastifyInstance): Promise<void> {
  // GET /claims — list claims for browsing, most-recently-updated first
  app.get<{ Querystring: Record<string, string> }>(
    "/",
    {
      schema: {
        tags: ["claims"],
        summary: "List claims (browse), most-recently-updated first",
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
            cursor: { type: "string" },
            state: { type: "string" },
            assessed: { type: "string", enum: ["all", "assessed", "unassessed"], default: "all" },
            min_importance: { type: "number", minimum: 0, maximum: 1, default: 0 },
            ...prizeFilterProperties,
            ...tagFilterProperties,
            ...kindFilterProperties,
            ...labelFilterProperties,
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              results: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    text: { type: "string" },
                    claim_type: { type: "string" },
                    state: { type: "string" },
                    importance: { type: "number", nullable: true },
                    assessment_status: { type: "string", nullable: true },
                    assessment_confidence: { type: "number", nullable: true },
                    assessment_credence: { type: "number", nullable: true, description: ASSESSMENT_CREDENCE_DESCRIPTION },
                    assessment_work: ASSESSMENT_WORK_JSON_SCHEMA,
                    ...prizeItemProperties,
                    ...tagItemProperties,
                    ...kindItemProperties,
                    ...labelItemProperties,
                  },
                },
              },
              next_cursor: { type: "string", nullable: true },
            },
          },
        },
      },
      handler: async (request, reply) => {
        const params = claimListParams.parse(request.query);
        const query = request.query as Record<string, unknown>;
        const { results, next_cursor } = await listClaims({
          limit: params.limit,
          cursor: params.cursor,
          state: params.state,
          assessed: params.assessed,
          minImportance: params.min_importance,
          withPrizes: parseWithPrizes(query.with_prizes),
          claimType: typeof query.claim_type === "string" ? query.claim_type : undefined,
          tagId: await tagIdForFilter(query.tag),
          kind: kindForFilter(query.kind),
          atLabel: labelForFilter(query.at_label),
        });
        return reply.send({ results: await attachClaimTags(results), next_cursor });
      },
    }
  );

  // GET /claims/search — the query belongs in the path. Without this route
  // the request falls to GET /claims/:claim_id and is refused for "search"
  // not being an id, which says nothing about where the query goes.
  app.get("/search", {
    schema: { tags: ["claims"], summary: "Says where the search query goes: GET /claims/search/{query}" },
    handler: async (request, reply) =>
      reply.code(400).send({
        error: {
          code: "QUERY_IN_PATH",
          message:
            "Put the search text in the path, URL-encoded: GET /claims/search/{query}. " +
            "limit, min_similarity, assessed and the other filters stay in the query string.",
          request_id: request.id,
        },
      }),
  });

  // GET /claims/search/:query
  app.get<{ Params: { query: string }; Querystring: Record<string, string> }>(
    "/search/:query",
    {
      schema: {
        tags: ["claims"],
        summary: "Search claims by text query",
        params: {
          type: "object",
          properties: {
            query: { type: "string" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
            min_similarity: { type: "number", minimum: 0, maximum: 1, default: 0.3 },
            assessed: { type: "string", enum: ["all", "assessed", "unassessed"], default: "all" },
            min_importance: { type: "number", minimum: 0, maximum: 1, default: 0 },
            ...prizeFilterProperties,
            ...tagFilterProperties,
            ...kindFilterProperties,
            ...labelFilterProperties,
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              results: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    text: { type: "string" },
                    claim_type: { type: "string" },
                    state: { type: "string" },
                    similarity_score: { type: "number" },
                    importance: { type: "number", nullable: true },
                    assessment_status: { type: "string", nullable: true },
                    assessment_confidence: { type: "number", nullable: true },
                    assessment_credence: { type: "number", nullable: true, description: ASSESSMENT_CREDENCE_DESCRIPTION },
                    assessment_work: ASSESSMENT_WORK_JSON_SCHEMA,
                    ...prizeItemProperties,
                    ...tagItemProperties,
                    ...kindItemProperties,
                    ...labelItemProperties,
                  },
                },
              },
              total: { type: "integer" },
              note: {
                type: "string",
                description: "Present when search by meaning did not run and the results match on words alone: why, and what that leaves out.",
              },
            },
          },
        },
      },
      handler: async (request, reply) => {
        const { query } = request.params;
        const params = claimSearchParams.parse(request.query);
        const raw = request.query as Record<string, unknown>;

        const { results, total, note } = await hybridSearch(query, {
          limit: params.limit,
          minSimilarity: params.min_similarity,
          assessed: params.assessed,
          minImportance: params.min_importance,
          withPrizes: parseWithPrizes(raw.with_prizes),
          claimType: typeof raw.claim_type === "string" ? raw.claim_type : undefined,
          tagId: await tagIdForFilter(raw.tag),
          kind: kindForFilter(raw.kind),
          atLabel: labelForFilter(raw.at_label),
        });

        return reply.send({ results: await attachClaimTags(results), total, ...(note ? { note } : {}) });
      },
    }
  );

  // GET /claims/cards — many cards in one request and one query. Declared
  // before /:claim_id for the reader; the router prefers a static segment
  // to a parameter whatever the order.
  app.get<{ Querystring: { ids?: string } }>(
    "/cards",
    {
      schema: {
        tags: ["claims"],
        summary: "Get the cards of several claims at once",
        description:
          CARD_NOTE +
          ` Takes up to ${CLAIM_CARDS_MAX_IDS} ids and answers with their ` +
          "cards in the order asked (a repeated id once). An id the graph " +
          "does not hold is listed in `not_found` rather than dropped. " +
          "Prefer this to one get_claim per claim when you need where " +
          "several claims stand, not their reasoning.",
        querystring: {
          type: "object",
          properties: {
            ids: {
              type: "string",
              minLength: 1,
              // CLAIM_CARDS_MAX_IDS ids of 36 characters, with a comma and
              // room for a space between each.
              maxLength: CLAIM_CARDS_MAX_IDS * 38,
              description:
                "Claim ids, comma-separated: `ids=<uuid>,<uuid>`. At most " +
                `${CLAIM_CARDS_MAX_IDS} per request (one bounded query, and ` +
                "the list travels in a URL); read a longer list in several requests.",
            },
          },
          required: ["ids"],
        },
        response: {
          200: {
            type: "object",
            properties: {
              cards: { type: "array", items: claimCardSchema },
              not_found: {
                type: "array",
                items: { type: "string", format: "uuid" },
                description:
                  "The ids asked for that the graph does not hold, in the order asked.",
              },
            },
            required: ["cards", "not_found"],
          },
          400: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const parsed = parseCardIds(request.query.ids);
        if ("error" in parsed) {
          return reply.code(400).send({
            error: {
              code: "VALIDATION_ERROR",
              message: parsed.error,
              request_id: request.id,
            },
          });
        }
        const found = await getClaimCards(parsed.ids);
        return reply.send({
          cards: parsed.ids.flatMap((id) => found.get(id) ?? []),
          not_found: parsed.ids.filter((id) => !found.has(id)),
        });
      },
    }
  );

  // GET /claims/:claim_id/card — one claim's card.
  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/card",
    {
      schema: {
        tags: ["claims"],
        summary: "Get a claim's card: its judgment in one small shape",
        description:
          CARD_NOTE +
          " Prefer this to get_claim when you need where a claim stands " +
          "(to report, cite or embed it) and not the reasoning, arguments " +
          "or sources behind it.",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        response: {
          200: claimCardSchema,
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const card = await getClaimCard(request.params.claim_id.toLowerCase());
        if (!card) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }
        return reply.send(card);
      },
    }
  );

  // GET /claims/:claim_id
  app.get<{ Params: { claim_id: string }; Querystring: Record<string, string> }>(
    "/:claim_id",
    {
      schema: {
        tags: ["claims"],
        summary: "Get claim details",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            information_depth: { type: "string", enum: ["cursory", "standard", "deep"], default: "standard" },
            depth: { type: "integer", minimum: 1, maximum: 8, default: 3, description: "Cap the decomposition tree depth (default 3). The node cap, not depth, bounds DB cost; depth bounds how much tree an agent reader pays for in context. Ask for more only when drilling into one claim." },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              claim: claimSchema,
              assessment: assessmentSchema,
              // A members-only deployment can hold more than one label, and coverage is
              // then said to its reader, in words of its own (coverage-service.ts).
              coverage: membersOnly()
                ? {
                    ...coverageSchema,
                    properties: {
                      ...coverageSchema.properties,
                      on: { type: "array", items: { type: "string", enum: [...COVERAGE_EVIDENCE, ...READER_COVERAGE_EVIDENCE] } },
                    },
                  }
                : coverageSchema,
              since_assessed: sinceAssessedSchema,
              // On a deployment that mirrors the public graph: that this
              // node is the public graph's, and as of when. The schema has
              // the field only there, so every other deployment's document
              // is what it was.
              ...(mirrorRoles().applier ? { mirrored: MIRRORED_SCHEMA } : {}),
              subclaim_count: { type: "integer" },
              // A pass on the node under way where the reader is: "running",
              // or "queued" while an order for it (anyone's) waits. Null when
              // none is. An accepted proposal's node reads queued at once.
              assessment_under_way: {
                type: "object",
                nullable: true,
                properties: {
                  state: { type: "string", enum: ["running", "queued"] },
                  since: { type: "string", nullable: true },
                },
              },
              // Steward-seeded prior (#285): the parent claim's Steward's
              // preliminary credence/note, served only while this claim has
              // no current assessment — the claim still reads as unassessed.
              seed: {
                type: "object",
                nullable: true,
                properties: {
                  credence: { type: "number", nullable: true },
                  note: { type: "string", nullable: true },
                  seeded_by: {
                    type: "object",
                    nullable: true,
                    properties: {
                      id: { type: "string", format: "uuid" },
                      text: { type: "string" },
                    },
                  },
                },
              },
              tree: { type: "object", nullable: true, additionalProperties: true },
              arguments: { type: "array", nullable: true },
              // Arguments its Steward retired or the Curator merged away
              // (#741, #541), deep only: the record, each with its reason and
              // its own page. Empty when there are none.
              retired_arguments: looseArray,
              instances: { type: "array", nullable: true },
              // Source provenance (#286), deep only: the Steward's account of
              // what the support rests on (null until written; shown to
              // readers only when `material`), the edges from instances to
              // the documents they draw on, and the relations among the
              // documents involved. Each instance carries its `reading`.
              source_map: looseObject,
              provenance_edges: { type: "array", nullable: true },
              source_relationships: { type: "array", nullable: true },
              dependents: { type: "array", nullable: true },
              // Lateral links (#436), served at every depth: claims that are
              // neither premise nor conclusion of this one but that a reader
              // would want beside it, with the reason for each. Never a
              // dependency; the tree and the assessment do not see them.
              related: { type: "array", nullable: true },
              // Mathematics (docs/mathematics.md §11.1): the published formal
              // statement, the derived machine-checked badge, the claim's
              // domain tags, the bounty pinned to the statement, the house
              // solver's attempts, and the prize claims filed. Served at
              // every depth; null or empty when the claim has none.
              formalization: looseObject,
              verification: looseObject,
              domains: { type: "array", items: { type: "string" } },
              bounty: looseObject,
              attempts: looseArray,
              prize_claims: looseArray,
              // Research runs (#298): the investigations the Steward
              // delegated, disclosed with their brief, model, and cost.
              research_runs: looseArray,
              // Kinds (constitution §II.1, §II.5), served at every depth. A
              // quantity's definition, estimate (with `assessed`, the record
              // of who estimated it and why), the estimates sources state,
              // readings and cuts; for a claim about which side of a figure a
              // quantity lies, that quantity and where; a question's
              // standing (with `assessment`), presuppositions, subquestions,
              // answers, answer relations and instances. Null when the node
              // is not that kind. A quantity's or question's `assessment`
              // above is null: `assessments` holds verdicts on propositions.
              quantity: looseObject,
              threshold_of: looseObject,
              question: looseObject,
              // A list's specification, entries, what it left out, its
              // fidelity, and whether it is stale (constitution §II.6).
              // Absent on every other kind.
              list: looseObject,
              // A timeline's: a list's, its entries dated and in the order
              // of their dates (#1357). Absent on every other kind.
              timeline: looseObject,
              // A safety case's specification, structure, form, verdict and
              // whether it is stale (constitution §II.6, #1211). Absent on
              // every other kind.
              safety_case: looseObject,
              // A view's specification, schema, content with each node filled
              // in, schema versions and judgment (constitution §II.6, #1807).
              // Absent on every other kind.
              view: looseObject,
              // A model's specification, description, the nodes it presents, relations
              // to other models and judgment (#488). Absent on every other kind.
              model: looseObject,
              // An artifact of another kind: its specification, its
              // document, what it presents and its judgment (#1324).
              artifact: looseObject,
              // Requests that bear on this node (Part VII), live ones and
              // closed ones alike, newest first.
              requests: { type: "array", items: REQUEST_SCHEMA },
              // What has arrived for the node's Steward since its last pass
              // and has not yet been weighed (the node's inbox).
              waiting_messages: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    trigger: { type: "string" },
                    from: { type: "string" },
                    sender_node_id: { type: ["string", "null"] },
                    contribution_id: { type: ["string", "null"] },
                    sent_at: { type: "string" },
                    paid: { type: "boolean" },
                    summary: { type: "string" },
                    // The message whole, where summary is the head of a longer one.
                    body: { type: ["string", "null"] },
                  },
                },
              },
              // Topic tags (#272), each with the provenance of its tagging:
              // who attached it (tagger, steward, operator…) and how sure.
              tags: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    ...tagRefSchema.properties,
                    description: { type: "string" },
                    source: { type: "string" },
                    confidence: { type: "number", nullable: true },
                  },
                },
              },
            },
          },
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const params = claimGetParams.parse(request.query);

        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        // Always: assessment + subclaim count
        const db = getDb();
        const [assessment] = await db
          .select()
          .from(assessmentsInForce)
          .where(eq(assessmentsInForce.claimId, claim_id))
          .limit(1);

        const subclaimCount = await getSubclaimCount(claim_id);
        const extras = await claimExtrasOrEmpty(claim_id);
        // Tags degrade to none rather than failing the page.
        const claimTags = await getTagsForSubject("claim", claim_id).catch((err) => {
          console.error(
            `[claims] tags failed for ${claim_id}: ${err instanceof Error ? err.message : err}`
          );
          return [];
        });

        const [quantity, thresholdOf, question, artifact, nodeRequests, waiting, changes, covered] = await Promise.all([
          claim.kind === "quantity" ? getQuantityDetail(claim_id) : null,
          claim.kind === "claim" ? getThresholdOf(claim_id) : null,
          claim.kind === "question" ? getQuestionDetail(claim_id) : null,
          claim.kind === "artifact" ? getArtifactDetail(claim_id) : null,
          // Requests degrade to none rather than failing the page, as tags do.
          listRequests({ claimId: claim_id, limit: 20 }).catch((err) => {
            console.error(
              `[claims] requests failed for ${claim_id}: ${err instanceof Error ? err.message : err}`
            );
            return { items: [], total: 0 };
          }),
          // A read failure loses the list, never the page.
          waitingMessages(claim_id).catch(() => []),
          // What has changed under the judgment in force (#566). A failure
          // loses the field, never the page: absent is "not said", which a
          // reader cannot mistake for "unchanged".
          summarizeJudgmentChanges([claim.id]).catch((err) => {
            console.error(
              `[claims] changes since the judgment failed for ${claim_id}: ${err instanceof Error ? err.message : err}`
            );
            return null;
          }),
          // What examination the node has had (#543). A failure loses the
          // field, never the page: absent is "not said", never "examined".
          summarizeCoverage([claim.id]).catch((err) => {
            console.error(
              `[claims] coverage failed for ${claim_id}: ${err instanceof Error ? err.message : err}`
            );
            return null;
          }),
        ]);
        const since = sinceAssessed(changes?.get(claim.id));
        const examination = coverage(covered?.get(claim.id));
        // Where the deployment has more than one label: the node's own, and
        // the versions of its judgment the reader may read. Null elsewhere,
        // and the response is then what it always was.
        const labelled = await nodeVersions(claim.id, claim.kind ?? "claim");
        // Where the node is the public graph's, read through the mirror:
        // that it is, and as of when. Null elsewhere.
        const mirrored = await mirroredFacts(claim.id);

        const response: Record<string, unknown> = {
          claim: labelled ? { ...formatClaim(claim), ...valuesByLabelOf(claim), label: labelled.label } : formatClaim(claim),
          ...(labelled ? { versions: labelled.versions } : {}),
          // Where a label the reader reads examined the node and left the
          // judgment it reads standing, and where one has not examined it.
          ...(labelled && labelled.left_standing.length > 0 ? { left_standing: labelled.left_standing } : {}),
          ...(labelled && labelled.not_examined_at.length > 0 ? { not_examined_at: labelled.not_examined_at } : {}),
          // Where more than one of them is in force for the reader, `assessment` below is only the most recently made.
          ...(labelled && labelled.in_force > 1
            ? { judgments_in_force: labelled.in_force, judgments_in_force_note: severalInForceNote(labelled.in_force) }
            : {}),
          ...(mirrored ? { mirrored } : {}),
          assessment: assessment ? formatAssessment(assessment) : null,
          // Beside the judgment, and present where there is none: it is
          // what says a quantity or a question has not been judged, which a
          // null assessment alone does not.
          ...(examination ? { coverage: examination } : {}),
          // Beside the judgment it qualifies, whichever kind keeps it.
          ...(since ? { since_assessed: since } : {}),
          subclaim_count: subclaimCount,
          assessment_under_way: await assessmentUnderWay(claim.id).catch(() => null),
          ...extras,
          quantity,
          threshold_of: thresholdOf,
          question,
          ...(artifact?.list ? { list: artifact.list } : {}),
          ...(artifact?.timeline ? { timeline: artifact.timeline } : {}),
          ...(artifact?.safety_case ? { safety_case: artifact.safety_case } : {}),
          ...(artifact?.view ? { view: artifact.view } : {}),
          ...(artifact?.model ? { model: artifact.model } : {}),
          ...(artifact?.artifact ? { artifact: artifact.artifact } : {}),
          requests: nodeRequests.items,
          waiting_messages: waiting,
          tags: claimTags.map((t) => ({
            id: t.id,
            slug: t.slug,
            name: t.name,
            description: t.description,
            source: t.source,
            confidence: t.confidence,
            ...(t.label ? { label: t.label } : {}),
          })),
        };

        // Funding disclosure (§VI.3): when the current assessment was paid
        // work — an assessment order or a grant — say so, by name. The
        // stamp is mechanical (usage context), never agent-written.
        if (assessment?.fundedByJobId) {
          const funding = await getFundingLabelForJob(assessment.fundedByJobId);
          if (funding) {
            (response.assessment as Record<string, unknown>).funding = {
              type: funding.type,
              label: funding.label,
              ...(funding.mandate ? { mandate: funding.mandate } : {}),
              ...(funding.stake ? { stake: funding.stake } : {}),
            };
          }
        }

        // Developer disclosure (#534): when the claim names the developer of
        // the model that assessed it, say so. Computed from the recorded
        // model and the claim's own words, never declared by the assessor.
        if (assessment) {
          const disclosure = developerDisclosure(
            assessment.model,
            claim.text,
            claimTags.map((t) => t.name)
          );
          if (disclosure) {
            (response.assessment as Record<string, unknown>).developer_disclosure = disclosure;
          }
        }

        // Steward-seeded prior (#285): surfaced only while the claim has no
        // current assessment. Once its own Steward has judged, the seed is
        // history — it must never sit beside the verdict as a second opinion.
        if (!assessment && (claim.seedCredence != null || claim.seedNote != null)) {
          let seededBy: { id: string; text: string } | null = null;
          if (claim.seedSourceClaimId) {
            const source = await getClaimById(claim.seedSourceClaimId);
            if (source) seededBy = { id: source.id, text: source.text };
          }
          response.seed = {
            credence: claim.seedCredence,
            note: claim.seedNote,
            seeded_by: seededBy,
          };
        }

        // Lateral links, at every depth: cheap, and the see-also belongs on
        // the page whatever else was asked for.
        response.related = (await withLayer("claim_links", await listRelatedClaims(claim_id), (r) => r.link_id)).map((r) => ({
          ...(r.label ? { label: r.label } : {}),
          link_id: r.link_id,
          kind: r.kind,
          reasoning: r.reasoning,
          created_by: r.created_by,
          created_at: r.created_at.toISOString(),
          id: r.id,
          text: r.text,
          claim_type: r.claim_type,
          assessment_status: r.assessment_status,
          assessment_confidence: r.assessment_confidence,
          assessment_credence: r.assessment_credence,
        }));

        // Standard: + full tree (depth-capped on request — the claim map
        // renders three rings per view and shouldn't pay for five)
        if (
          params.information_depth === "standard" ||
          params.information_depth === "deep"
        ) {
          response.tree = await getClaimTree(claim_id, params.depth ?? 3);
        }

        // Deep: + arguments + source instances
        if (params.information_depth === "deep") {
          const args = await getArgumentsForClaim(claim_id);
          // Current steward evaluations (issue #173); only named arguments
          // carry one, so unnamed rows simply map to null.
          const evalStates = await getEvaluationStateForClaim(claim_id);
          const evalByArgument = new Map(
            evalStates.map((s) => [s.argument_id, s])
          );
          // The checker record behind a machine-checked argument (§2.3):
          // present when the argument cites an accepted check.
          const checkByArgument = await leanChecksByArgument(claim_id).catch((err) => {
            console.error(
              `[claims] argument checks failed for ${claim_id}: ${err instanceof Error ? err.message : err}`
            );
            return new Map();
          });
          const listedArguments = args.map((a) => ({
            id: a.id,
            name: a.name,
            description: a.description,
            stance: a.stance,
            content: a.content,
            created_by: a.createdBy,
            created_at: a.createdAt.toISOString(),
            verdict: evalByArgument.get(a.id)?.verdict ?? null,
            decisive: evalByArgument.get(a.id)?.decisive ?? null,
            evaluation: evalByArgument.get(a.id)?.content ?? null,
            shows: a.shows ?? null,
            lean_check: checkByArgument.get(a.id) ?? null,
          }));
          // Which layer each argument is at, and which a label the reader
          // reads has set aside (services/overlay-service.ts). Nothing is
          // added on a graph with one label.
          response.arguments = await withSetAside("arguments", await withLayer("arguments", listedArguments, (a) => a.id), (a) => a.id);
          // Retired arguments keep their pages (§III.2: retiring preserves the
          // name, page and record); the claim page lists them apart.
          const retired = await getRetiredArgumentsForClaim(claim_id);
          response.retired_arguments = retired.map((a) => ({
            id: a.id,
            name: a.name,
            stance: a.stance,
            retired_at: a.retiredAt?.toISOString() ?? null,
            reason: a.retiredReason,
            merged_into: a.mergedInto ?? null,
          }));

          // The instances the claim carries, in the order a reader sees
          // them: the Steward's ranks first, then the provenance story's
          // order (origins first), then the date of the statement. Detached
          // instances are not the claim's and never appear.
          const instances = await listOrderedClaimInstances(claim_id);

          // What the support rests on (#286). A failure here loses the map,
          // never the page.
          const sourceMap = await getClaimSourceMap(claim_id).catch((err) => {
            console.error(
              `[claims] source map failed for ${claim_id}: ${err instanceof Error ? err.message : err}`
            );
            return null;
          });
          response.instances = await withLayer(
            "claim_instances",
            instances.map((inst) => ({
              ...inst,
              reading: sourceMap?.readings[inst.id] ?? null,
            })),
            (inst) => inst.id
          );
          response.source_map = sourceMap?.map ?? null;
          response.provenance_edges = sourceMap?.edges ?? [];
          response.source_relationships = sourceMap?.source_relationships ?? [];

          // Reverse decomposition edges: the claims that depend on this one.
          response.dependents = await getClaimDependents(claim_id);
        }

        return reply.send(response);
      },
    }
  );

  // GET /claims/:claim_id/citation — "Cite this claim" (#290): a conventional
  // scholarly citation (author = Minerval, pinned to the current assessment
  // version) plus the grounded evidence record — assessment + reasoning,
  // arguments with their basis subclaims, source instances with verbatim
  // quotes, and live disagreement. Read-only: renders existing state.
  //
  // format=json is the full envelope; bibtex and csl serve just that rendering
  // with its conventional content type, so `curl .../citation?format=bibtex`
  // drops straight into a .bib file. No response schema on purpose: the
  // payload is format-dependent (BibTeX is plain text), so fastify's
  // fixed-schema serializer can't cover it.
  app.get<{ Params: { claim_id: string }; Querystring: { format?: string } }>(
    "/:claim_id/citation",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Cite this claim: a formal citation plus the grounded evidence record",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            format: {
              type: "string",
              enum: ["json", "bibtex", "csl"],
              default: "json",
            },
          },
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const format = request.query.format ?? "json";

        const result = await assembleClaimCitation(claim_id);
        if (!result) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        if (format === "bibtex") {
          return reply
            .type("application/x-bibtex; charset=utf-8")
            .send(result.citation.bibtex);
        }
        if (format === "csl") {
          return reply
            .type("application/vnd.citationstyles.csl+json; charset=utf-8")
            .send(JSON.stringify(result.citation.csl));
        }
        return reply.send(result);
      },
    }
  );

  // GET /claims/:claim_id/provenance — the claim's provenance as a story
  // read from its origins down (#507): every source that states the claim
  // or is drawn on by one that does, each with its standing (origin,
  // untraced, derived) and what that rests on, its depth below the top row,
  // and the structural counts the map orders by. The origins-first map on
  // the claim page draws from this. No response schema: the node shape is
  // the read model's, and the serializer would only drift from it.
  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/provenance",
    {
      schema: {
        tags: ["claims"],
        summary: "The claim's provenance, origins first",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }
        return reply.send(await getProvenanceStory(claim_id));
      },
    }
  );

  // GET /claims/:claim_id/nanopub — the nanopublication export (#292): the
  // same evidence record as /citation, serialized as RDF in the nanopub shape
  // (assertion / provenance / publication-info) for scholarly-web and
  // linked-data consumers. TriG by default, JSON-LD on request. Read-only;
  // credence is omitted exactly where the graph omits it (§IV.2), and exported
  // prose resolves [[claim:...]] machinery to canonical text (§IV.5). No
  // response schema: both formats are opaque serializations, not
  // field-mapped JSON.
  app.get<{ Params: { claim_id: string }; Querystring: { format?: string } }>(
    "/:claim_id/nanopub",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Export the claim + assessment + evidence as a nanopublication (RDF)",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            format: {
              type: "string",
              enum: ["trig", "jsonld"],
              default: "trig",
            },
          },
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const format = request.query.format === "jsonld" ? "jsonld" : "trig";

        const result = await assembleClaimNanopub(claim_id, format);
        if (!result) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        return reply.type(result.contentType).send(result.body);
      },
    }
  );

  // GET /claims/:claim_id/scasp — the claim's decomposition as an s(CASP)
  // logic program (docs/scasp.md): arguments become rules by the Steward's
  // rating of the inference, basis claims take their verdict, and the query
  // asks whether the claim follows. Read-only; renders existing state, the
  // same tree get_decomposition walks, to the same depth bounds.
  app.get<{ Params: { claim_id: string }; Querystring: { max_depth?: number } }>(
    "/:claim_id/scasp",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Export the claim's decomposition as an s(CASP) logic program, to query whether it follows from its premises",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            max_depth: { type: "integer", minimum: 1, maximum: 8, default: 3 },
          },
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const program = await assembleClaimScasp(claim_id, request.query.max_depth ?? 3);
        if (program === null) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }
        return reply.type("text/x-prolog; charset=utf-8").send(program);
      },
    }
  );

  // GET /claims/:claim_id/cae — a safety case in its framework's form
  // (docs/safety-cases.md, "Export"): every claim, step with its building
  // block, side claim, evidence item and defeater with its standing, each
  // carrying the graph node it points at and that node's judgment at the
  // time of export. Read-only, and read with the caller's clearance, as the
  // case's page is: a reader who does not read the case's label is not
  // served it here, and receives it, if at all, as a page released through
  // the gate (docs/releasing-a-page.md). No response schema, as for
  // /nanopub and /mira: the document's own format is its contract, and
  // readCaseExport (src/services/case-form.ts) reads it back.
  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/cae",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Export a safety case in Claims, Arguments, Evidence form: its structure with each element's graph node and that node's judgment, its defeaters with where each stands, its verdict, and where its form fails",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
      },
      handler: async (request, reply) => {
        const doc = await exportCase(request.params.claim_id);
        if (doc === null) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "No safety case with that id. A claim, a quantity, a question or a list has no case export.",
              request_id: request.id,
            },
          });
        }
        return reply.type("application/json; charset=utf-8").send(doc);
      },
    }
  );

  // GET /claims/:claim_id/view and /view/schema (#1807): what a program that
  // shows a view reads. The data and nothing about the page it sits on, and
  // the schema it matches, each at a named version or the current one. A
  // program that names the version it was built for goes on being served it
  // after the view moves to another. The view's own node is read with
  // GET /claims/:claim_id.
  const viewVersionQuery = {
    type: "object",
    properties: {
      version: { type: "integer", minimum: 1, description: "A schema version; the current one when omitted." },
    },
  };
  const claimIdParam = { type: "object", properties: { claim_id: { type: "string", format: "uuid" } } };
  const noSuchView = (requestId: string, version: number | undefined) => ({
    error: {
      code: "NOT_FOUND",
      message:
        "No view with that id" +
        (version === undefined ? " that has a schema yet." : ` has a schema version ${version}.`) +
        " A node of any other kind has none; GET /claims/:claim_id reads a node and says which versions a view has.",
      request_id: requestId,
    },
  });
  app.get<{ Params: { claim_id: string }; Querystring: { version?: number } }>("/:claim_id/view", {
    schema: {
      tags: ["claims"],
      summary:
        "Read a view's content: JSON that matches the view's schema, each node in it filled in with its words and judgment, with " +
        "how far the view can be relied on and whether a later schema has replaced this one",
      params: claimIdParam,
      querystring: viewVersionQuery,
    },
    handler: async (request, reply) => {
      const { version } = request.query;
      const view = await getViewContent(request.params.claim_id, version);
      return view ?? reply.code(404).send(noSuchView(request.id, version));
    },
  });
  app.get<{ Params: { claim_id: string }; Querystring: { version?: number } }>("/:claim_id/view/schema", {
    schema: {
      tags: ["claims"],
      summary: "Read the JSON Schema (2020-12) that a view's content matches, at the current version or a named one",
      params: claimIdParam,
      querystring: viewVersionQuery,
    },
    handler: async (request, reply) => {
      const { version } = request.query;
      const schema = await getViewSchema(request.params.claim_id, version);
      if (!schema) return reply.code(404).send(noSuchView(request.id, version));
      // Sent as text, so that nothing is added to it on the way out: a field
      // of the graph's own (resolved_from, on a merged id) is not a keyword.
      return reply.type("application/schema+json; charset=utf-8").send(JSON.stringify(schema));
    },
  });

  // GET /claims/:claim_id/mira — the MIRA export (#515): the node (a claim,
  // or a question) and the evidence, sources, neighbouring nodes and requests
  // around it, as a MIRA graph in JSON-LD (docs/mira.md). The same evidence
  // record as /nanopub, so the same rules: credence omitted where the graph
  // omits it (§IV.2), [[claim:...]] resolved in prose (§IV.5), CC0 stated. No
  // response schema, as for /nanopub: JSON-LD is an opaque serialization,
  // checked against MIRA's SHACL shapes in the tests.
  // GET /claims/:claim_id/lookouts — the standing watches the node's
  // Steward posted, each paid from the budget put in its charge from the
  // node's fund: each one's brief, cadence, budget, what the fund holds and
  // what its flags came to, as a
  // mandate's lookout is shown on its route. Who funded the node is not
  // shown: the Steward is not told either.
  app.get<{ Params: { claim_id: string }; Querystring: { flags?: number; include_retired?: boolean } }>(
    "/:claim_id/lookouts",
    {
      schema: {
        tags: ["claims"],
        summary:
          "The lookouts a node's Steward posted to keep watch over it between passes: each one's brief, " +
          "status (paused_for_fund: paused because its budget cannot pay for a run), cadence and triggers, what the node's fund its budget comes from holds, its budget (held, out with runs, and its guidance), its last note, how often " +
          "its flags bought a pass that moved a verdict, and its recent flags with what became of each",
        params: {
          type: "object",
          properties: { claim_id: { type: "string", format: "uuid" } },
        },
        querystring: {
          type: "object",
          properties: {
            flags: { type: "integer", minimum: 0, maximum: 100, default: 20, description: "Recent flags shown for each lookout." },
            include_retired: { type: "boolean", default: false },
          },
        },
      },
      handler: async (request, reply) => {
        const node = await getClaimById(request.params.claim_id);
        if (!node) {
          return reply.code(404).send({
            error: { code: "NOT_FOUND", message: "Claim not found", request_id: request.id },
          });
        }
        const { listNodeLookouts, listLookoutFlags, lookoutPrecision, nodeLookoutFundLeftMicroUsd, lookoutRunCostMicroUsd } =
          await import("../services/lookout-service.js");
        const { lookoutBudgetState } = await import("../services/lookout-budget-service.js");
        const owls = (micro: number) => Math.round(micro / 10_000) / 100;
        const rows = (await listNodeLookouts(node.id)).filter(
          (l) => request.query.include_retired === true || l.status !== "retired"
        );
        const flagLimit = request.query.flags ?? 20;
        const lookouts = await Promise.all(
          rows.map(async (l) => {
            const [fund, precision, flags] = await Promise.all([
              nodeLookoutFundLeftMicroUsd(l.id).then((v) => v ?? 0),
              lookoutPrecision(l.id),
              flagLimit > 0 ? listLookoutFlags(l.id, { limit: flagLimit }) : Promise.resolve([]),
            ]);
            return {
              id: l.id,
              title: l.title,
              brief: l.brief,
              status: l.status,
              paused_for_fund: l.paused_for_fund,
              heartbeat_hours: l.heartbeat_hours,
              triggers: l.triggers ?? [],
              model: l.model,
              fund_owls: owls(fund),
              budget: await lookoutBudgetState(l.id).then((b) => ({
                held_owls: owls(b.heldMicroUsd),
                out_owls: owls(b.outMicroUsd),
                guidance: l.budget_guidance,
              })),
              territory: { claim_ids: l.territory_claim_ids ?? [], tag_ids: l.territory_tag_ids ?? [] },
              workspace: l.workspace,
              last_note: l.last_note,
              last_run_at: l.last_run_at ? new Date(l.last_run_at).toISOString() : null,
              runs: l.runs,
              flag_count: l.flags,
              precision,
              created_at: new Date(l.created_at).toISOString(),
              flags: flags.map((f) => ({
                id: f.id,
                kind: f.kind,
                claim_id: f.claim_id,
                claim_text: f.claim_text,
                url: f.url,
                rationale: f.rationale,
                action_status: f.action_status,
                ran: f.ran,
                moved: f.moved,
                status_at_flag: f.status_at_flag,
                status_now: f.status_now,
                repeats: f.repeats,
                created_at: new Date(f.created_at).toISOString(),
              })),
            };
          })
        );
        return reply.send({ claim_id: node.id, run_cost_owls: owls(lookoutRunCostMicroUsd()), lookouts });
      },
    }
  );

  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/mira",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Export the claim or question, with its evidence, sources, and requests, as a MIRA graph (JSON-LD)",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
      },
      handler: async (request, reply) => {
        const bundle = await assembleClaimMira(request.params.claim_id);
        if (!bundle) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }
        return reply
          .type("application/ld+json; charset=utf-8")
          .send(JSON.stringify(bundle, null, 2));
      },
    }
  );

  // GET /claims/:claim_id/dependents — the reverse decomposition edges (issue
  // #102). Standalone so the claim map can recentre without dragging the full
  // deep payload along; importance-ranked so truncating consumers surface the
  // most load-bearing dependents first.
  app.get<{ Params: { claim_id: string }; Querystring: Record<string, string> }>(
    "/:claim_id/dependents",
    {
      schema: {
        tags: ["claims"],
        summary: "List the claims that depend on this claim",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
            offset: { type: "integer", minimum: 0, default: 0 },
            depth: {
              type: "integer",
              minimum: 1,
              maximum: 8,
              default: 1,
              description:
                "Edges to walk upward. 1 = direct dependents. Above 1 walks transitively, each row tagged with the depth it was found at, which is how you see what a claim is load-bearing for when the weight sits more than one edge away.",
            },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              dependents: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    text: { type: "string" },
                    claim_type: { type: "string" },
                    // claim | quantity | question | artifact (constitution §II.1, §II.5, §II.6).
                    node_kind: { type: "string" },
                    // On an artifact only: which one, its fidelity, and a safety case's verdict.
                    artifact_subtype: { type: "string", nullable: true },
                    fidelity: { type: "string", nullable: true },
                    case_verdict: { type: "string", nullable: true },
                    model_headline: { type: "string", nullable: true },
                    relation_type: { type: "string" },
                    reasoning: { type: "string" },
                    importance: { type: "number" },
                    assessment_status: { type: "string", nullable: true },
                    assessment_confidence: { type: "number", nullable: true },
                    assessment_credence: { type: "number", nullable: true },
                    // Only where more than one judgment of the dependent is in force for the reader.
                    judgments_in_force: { type: "integer", description: JUDGMENTS_IN_FORCE_DESCRIPTION },
                    judgments_in_force_note: { type: "string" },
                    // How many edges up this dependent sits: 1 is direct.
                    depth: { type: "integer" },
                    // Mathematics (§8.3): the live bounty, the derived
                    // machine-checked kind, and whether a statement exists.
                    bounty_micro_usd: { type: "number", nullable: true },
                    checked: { type: "string", nullable: true },
                    formal: { type: "boolean" },
                  },
                },
              },
              total: { type: "integer" },
              // Only meaningful for a transitive walk: the node cap stopped it
              // before the graph ran out, so `total` is a floor, not a count.
              truncated: { type: "boolean" },
            },
          },
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const params = claimDependentsParams.parse(request.query);

        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        // depth 1 keeps the paginated SQL path: a hub claim's direct
        // dependents are counted and paged in the database. Above 1 the walk
        // is bounded by its node cap instead, so the page is sliced from the
        // ranked result and `total` is what the walk actually reached.
        if (params.depth === 1) {
          const { dependents, total } = await listClaimDependents(claim_id, {
            limit: params.limit,
            offset: params.offset,
          });
          return reply.send({
            dependents: dependents.map((d) => ({ ...d, depth: 1 })),
            total,
            truncated: false,
          });
        }

        const walk = await getTransitiveDependents(claim_id, params.depth);
        return reply.send({
          dependents: walk.dependents.slice(
            params.offset,
            params.offset + params.limit
          ),
          total: walk.total,
          truncated: walk.truncated,
        });
      },
    }
  );

  // GET /claims/:claim_id/record — the public contribution record (issue
  // #171). Each entry is one exchange: contribution → review decision +
  // reasoning → any appeal → arbitration outcome. The constitution's Burden
  // of Engagement makes these exchanges part of the claim's public record;
  // this endpoint assembles them so the claim page can render the record
  // without stitching together the single-record endpoints. Standalone rather
  // than folded into the deep payload so the record can load (and fail)
  // independently of the reading column.
  //
  // The response schema doubles as the public-field filter: internal review
  // fields (suspected_bad_faith, bad_faith_category) and arbitration
  // model_votes are absent here and therefore never serialized.
  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/record",
    {
      schema: {
        tags: ["claims"],
        summary: "The public contribution record for a claim",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              record: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    contribution: {
                      type: "object",
                      properties: {
                        id: { type: "string", format: "uuid" },
                        contributor: {
                          type: "object",
                          properties: {
                            id: { type: "string", format: "uuid", nullable: true },
                            display_name: { type: "string" },
                          },
                        },
                        contribution_type: { type: "string" },
                        content: { type: "string" },
                        evidence_urls: { type: "array", items: { type: "string" } },
                        submitted_at: { type: "string", format: "date-time" },
                        review_status: { type: "string" },
                      },
                    },
                    review: {
                      type: "object",
                      nullable: true,
                      properties: {
                        id: { type: "string", format: "uuid" },
                        decision: { type: "string" },
                        reasoning: { type: "string" },
                        confidence: { type: "number", nullable: true },
                        policy_citations: { type: "array", items: { type: "string" } },
                        reviewed_at: { type: "string", format: "date-time" },
                        reviewed_by: { type: "string" },
                      },
                    },
                    appeal: {
                      type: "object",
                      nullable: true,
                      properties: {
                        id: { type: "string", format: "uuid" },
                        appellant: {
                          type: "object",
                          properties: {
                            id: { type: "string", format: "uuid" },
                            display_name: { type: "string" },
                          },
                        },
                        appeal_reasoning: { type: "string" },
                        submitted_at: { type: "string", format: "date-time" },
                        status: { type: "string" },
                      },
                    },
                    arbitration: {
                      type: "object",
                      nullable: true,
                      properties: {
                        id: { type: "string", format: "uuid" },
                        outcome: { type: "string" },
                        decision: { type: "string" },
                        reasoning: { type: "string" },
                        consensus_achieved: { type: "boolean", nullable: true },
                        human_review_recommended: { type: "boolean" },
                        arbitrated_at: { type: "string", format: "date-time" },
                        arbitrated_by: { type: "string" },
                      },
                    },
                  },
                },
              },
              total: { type: "integer" },
            },
          },
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;

        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        const record = await getContributionRecordForClaim(claim_id);

        return reply.send({
          record: record.map((entry) => ({
            contribution: {
              id: entry.contribution.id,
              contributor: {
                // A mandate's contribution does not link to its funder's profile.
                id: entry.contribution.grantId ? null : entry.contribution.contributorId,
                display_name: entry.contributorDisplayName,
              },
              contribution_type: entry.contribution.contributionType,
              content: entry.contribution.content,
              evidence_urls: entry.contribution.evidenceUrls,
              submitted_at: entry.contribution.submittedAt.toISOString(),
              review_status: entry.contribution.reviewStatus,
            },
            review: entry.review
              ? {
                  id: entry.review.id,
                  decision: entry.review.decision,
                  reasoning: entry.review.reasoning,
                  confidence: entry.review.confidence,
                  policy_citations: entry.review.policyCitations,
                  reviewed_at: entry.review.reviewedAt.toISOString(),
                  reviewed_by: entry.review.reviewedBy,
                }
              : null,
            appeal: entry.appeal
              ? {
                  id: entry.appeal.id,
                  appellant: {
                    id: entry.appeal.appellantId,
                    display_name: entry.appeal.appellantDisplayName,
                  },
                  appeal_reasoning: entry.appeal.appealReasoning,
                  submitted_at: entry.appeal.submittedAt.toISOString(),
                  status: entry.appeal.status,
                }
              : null,
            arbitration: entry.arbitration
              ? {
                  id: entry.arbitration.id,
                  outcome: entry.arbitration.outcome,
                  decision: entry.arbitration.decision,
                  reasoning: entry.arbitration.reasoning,
                  consensus_achieved: entry.arbitration.consensusAchieved,
                  human_review_recommended: entry.arbitration.humanReviewRecommended,
                  arbitrated_at: entry.arbitration.arbitratedAt.toISOString(),
                  arbitrated_by: entry.arbitration.arbitratedBy,
                }
              : null,
          })),
          total: record.length,
        });
      },
    }
  );

  const proposalQuota = app.requireAgenticQuota("claim_proposal");

  // POST /claims/propose
  app.post("/propose", {
    schema: {
      tags: ["claims"],
      summary:
        "Propose a new claim, question or quantity, judged on its wording alone (user proposals enter the review queue). By default the node is assessed as soon as review accepts it, on the express lane, paid by this proposal's charge (up to the claim_proposal cap; the unused part settles back); assess: false proposes it without assessing and charges nothing. Arguments and evidence go on the node once it exists, as contributions reviewed on their merits.",
      body: {
        type: "object",
        required: ["claim"],
        properties: {
          // A proposal is its wording and nothing more: proposing a node
          // and arguing about it are separate acts. The case for or against
          // it goes on the node, once it exists, as a reviewed contribution.
          claim: { type: "string", minLength: 1, maxLength: 2000 },
          // A starting guess (§II.5): the Matcher settles the node's kind, and
          // review never rejects a proposal for arriving as the wrong one.
          kind: {
            type: "string",
            enum: ["claim", "question", "quantity"],
            default: "claim",
            description:
              "Optional guess at the kind. The Matcher decides whether the node enters as a claim, a question or a quantity. " +
              "A quantity's wording says what is measured, in which population and under which conditions, and in what unit.",
          },
          assess: {
            type: "boolean",
            default: true,
            description:
              "Assess the node as soon as review accepts it (the default): its first Steward pass runs at once, paid by " +
              "this proposal's charge, and its page shows the assessment under way. false proposes it without assessing: " +
              "nothing is charged, the proposal counts against the hourly limit on free contributions, and the node waits " +
              "for the graph's own allocation or an order (order_assessment).",
          },
        },
      },
      response: {
        201: {
          type: "object",
          properties: {
            claim: claimSchema,
            job_id: { type: "string", format: "uuid" },
          },
        },
        202: {
          type: "object",
          properties: {
            contribution: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                contribution_type: { type: "string" },
                review_status: { type: "string" },
                submitted_at: { type: "string", format: "date-time" },
              },
            },
            assess_on_accept: { type: "boolean" },
            message: { type: "string" },
          },
        },
        402: errorEnvelopeSchema,
        403: errorEnvelopeSchema,
        429: errorEnvelopeSchema,
      },
    },
    // Proposing a claim commands a full Steward pass on it, capped at the
    // claim_proposal cap (the same as an assessment order's). See
    // src/services/owl.ts. A proposal made without assessing commands no
    // pass and is not priced, so the balance check is skipped for it.
    preHandler: [
      app.authenticate,
      async (request, reply) => {
        if ((request.body as { assess?: unknown } | undefined)?.assess === false) return;
        return proposalQuota(request, reply);
      },
    ],
    handler: async (request, reply) => {
      const body = claimProposeBody.parse(request.body);
      const auth = request.auth;

      // Internal seeding fast path (#157): a direct service caller (corpus,
      // FLF case studies) writes live and enqueues the Steward immediately.
      // Everything else — including the web BFF acting for a signed-in user —
      // takes the intake path below.
      if (isDirectService(auth)) {
        const result = await proposeClaim({
          claim: body.claim,
          kind: body.kind,
          // Provenance: after #157, created_by='user' means "user-proposed,
          // review-approved" — the unreviewed fast path is service seeding
          // and says so.
          createdBy: "service",
          attribution: {
            userId: auth.userId ?? null,
            apiKeyId: auth.apiKeyId ?? null,
          },
        });

        return reply.code(201).send({
          claim: formatClaim(result.claim),
          job_id: result.jobId,
        });
      }

      // Governed intake (#157): the proposal is a suggestion, not a write. It
      // is stored as a pending contribution — nothing enters the claims table
      // — and the Contribution Reviewer decides; acceptance canonicalizes
      // through the Matcher and only then materializes a live claim.
      // Priced: the owl charge below bounds proposals, so no hourly count.
      // A proposal made without assessing is a free contribution, and
      // carries the hourly count free contributions carry.
      const contributor = await gateContributor(request, reply, { priced: body.assess });
      if (!contributor) return;

      // Charge at start: the owl buys the review-and-assess work the
      // proposal commands. Linked to the contribution so an intake rejection
      // refunds it automatically — a good-faith proposal that doesn't pass
      // costs nothing (#71). Nothing is charged for a proposal made without
      // assessing: its review is free like any contribution's.
      const charge = body.assess ? await chargeAgenticOp(auth, "claim_proposal") : null;
      if (charge && !charge.allowed) return app.sendQuotaDenial(reply, charge);

      let contribution;
      try {
        contribution = await createClaimProposal({
          claimText: body.claim,
          contributorId: contributor.id,
          kind: body.kind,
          assessOnAccept: body.assess,
        });
        if (charge?.entryId) {
          await attachChargeContribution(charge.entryId, contribution.id);
        }
      } catch (err) {
        // The proposal never materialized: the user must not pay for a 500.
        if (charge) await refundAgenticOp(auth, "claim_proposal").catch(() => {});
        throw err;
      }

      return reply.code(202).send({
        contribution: {
          id: contribution.id,
          contribution_type: contribution.contributionType,
          review_status: contribution.reviewStatus,
          submitted_at: contribution.submittedAt.toISOString(),
        },
        assess_on_accept: body.assess,
        message:
          "Proposal queued for review. If accepted, it will be matched " +
          "against the graph and materialized into it" +
          (body.assess
            ? ", and its first assessment starts at once"
            : "; it was proposed without assessing, so it waits for the graph's own allocation or an order") +
          ". GET /contributions/" +
          contribution.id +
          " then returns became_claim_id and page_url, the node it became, " +
          "whose page shows the assessment under way until it lands.",
      });
    },
  });

  // POST /claims/propose-artifact — propose an artifact (constitution §II.6):
  // a list, a safety case, a model or one of another kind, by its
  // specification, a model or one of another kind with optional material for its
  // Steward (#1324, #488). An artifact is a node,
  // and enters the graph as every node from outside does (Part VII): the
  // proposal is stored as a pending contribution, the Contribution Reviewer
  // decides whether to admit it, and on acceptance the Matcher decides
  // whether the graph already holds an artifact with the same specification
  // before one is minted (intake-service.ts). The parts of its kind's
  // suggested structure are the proposer's to give or its Steward's to write.
  app.post("/propose-artifact", {
    schema: {
      tags: ["claims"],
      summary:
        "Propose an artifact: a node for knowledge not best held as a single claim, quantity or question. It is a list, a timeline, a " +
        "safety case, a view (content in a form a JSON Schema states, for another program such as a site to read), a model (a gears-level account of how something works), or an " +
        "artifact of another kind (other). " +
        "A list, a timeline, a safety case or a view is proposed by its specification, what it is for and what it covers; give the parts of its " +
        "structure too where you have them, and its Steward writes out the rest. A model or an artifact of no kind is proposed by " +
        "its title alone, and what it says and how far it goes are its Steward's to judge. It may come with " +
        "material for its Steward: your own account of it (material), or the text of one of your user's saved pages (page_id). " +
        "It is reviewed with the proposal and goes to the artifact's Steward as a source it reads; it is never shown as the " +
        "artifact's content, all of which its Steward writes when it assesses it. The proposal is reviewed like any node's, and on " +
        "acceptance the Matcher lands it on the same artifact where the graph already holds it, or it is minted. By " +
        "default its first pass runs as soon as review accepts it, paid by this proposal's charge (up to the claim_proposal cap; the " +
        "unused part settles back); assess: false proposes it without assessing and charges nothing.",
      body: {
        type: "object",
        required: ["specification", "subtype"],
        properties: {
          specification: {
            type: "string",
            minLength: 1,
            // As a proposed node's wording, at every door (grant-service.ts PROPOSAL_TEXT_MAX_CHARS).
            maxLength: 2000,
            description:
              "For a list, a timeline, a safety case or a view, its specification: what it is for and what it covers, in words a reader could " +
              "check a candidate against. For a list, what qualifies an entry; for a timeline, what it is the timeline of, over what " +
              "period, and what counts as an event; for a safety case, the conclusion it argues about which system in which " +
              "deployment, to whose standard; for a view, what reads it and what it covers. For a model or an artifact of no kind, its title: it names the artifact and says what " +
              "tells it from others and no more (§II.6).",
          },
          subtype: {
            type: "string",
            enum: [...ARTIFACT_SUBTYPES],
            description:
              "Which kind of artifact: list, timeline, safety_case, view (content in a form its JSON Schema states, for another program to read), model, or other (an artifact of another kind, whose Steward keeps a document).",
          },
          parts: {
            type: "object",
            additionalProperties: true,
            description:
              "Optional, for a list, a timeline, a safety case or a view: parts of the kind's suggested structure, where you have them; the Steward writes what you leave out. " +
              "A list: purpose and inclusion together, with exclusion, ordering, entry_description and entry_fields optional. " +
              "A timeline: purpose, span and inclusion together, with exclusion and entry_description optional. " +
              "A safety case: conclusion_claim_id (a claim the graph holds), framework (assurance_2_cae or none), not_covered, and " +
              "system, deployment, standard and standard_of, which come together. " +
              "A view: json_schema, the form its use needs (§II.6, Views). " +
              `${VIEW_SCHEMA_WORDS} ` +
              "A model or an artifact of no kind is proposed by its title alone, with no parts: send an account of it as material.",
          },
          material: {
            type: "string",
            minLength: 1,
            maxLength: ARTIFACT_MATERIAL_MAX_CHARS,
            description:
              "Optional, for a model or other: what its Steward should read, in markdown that may name nodes as [claim:<uuid>]. " +
              "Reviewed with the proposal and part of its record; it goes to the Steward as a source. Not with page_id.",
          },
          page_id: {
            type: "string",
            format: "uuid",
            description:
              "Optional, for a model or other: one of your user's saved pages (save_page), whose text goes as the material. The " +
              "page stays theirs and private; a copy of its text as it is now goes with the proposal and is part of its record. " +
              "Not with material.",
          },
          assess: {
            type: "boolean",
            default: true,
            description:
              "Assess the artifact as soon as review accepts it (the default): its first Steward pass runs at once, paid by this " +
              "proposal's charge. false proposes it without assessing: nothing is charged, the proposal counts against the hourly " +
              "limit on free contributions, and the artifact waits for the graph's own allocation or an order (order_assessment).",
          },
        },
      },
      response: {
        202: {
          type: "object",
          properties: {
            contribution: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                contribution_type: { type: "string" },
                review_status: { type: "string" },
                submitted_at: { type: "string", format: "date-time" },
              },
            },
            assess_on_accept: { type: "boolean" },
            message: { type: "string" },
          },
        },
        400: errorEnvelopeSchema,
        404: errorEnvelopeSchema,
        402: errorEnvelopeSchema,
        403: errorEnvelopeSchema,
        429: errorEnvelopeSchema,
      },
    },
    // As POST /claims/propose: an artifact proposed to be assessed commands
    // a full Steward pass, capped at the claim_proposal cap; one proposed
    // without assessing commands none and is not priced.
    preHandler: [
      app.authenticate,
      async (request, reply) => {
        if ((request.body as { assess?: unknown } | undefined)?.assess === false) return;
        return proposalQuota(request, reply);
      },
    ],
    handler: async (request, reply) => {
      const body = request.body as {
        specification: string;
        subtype: string;
        parts?: unknown;
        material?: string;
        page_id?: string;
        assess?: boolean;
      };
      const assess = body.assess !== false;
      const specification = body.specification.trim();
      if (!specification) {
        return reply.code(400).send({ error: { code: "INVALID_ARTIFACT", message: "Give the artifact's specification, or for a model or an artifact of no kind its title." } });
      }
      // Material, given or copied from a saved page, is for an artifact whose
      // Steward keeps a document; it reaches the Steward as a source.
      let material: { body: string; page_id?: string } | undefined;
      if (body.material != null || body.page_id != null) {
        if (body.subtype !== "model" && body.subtype !== "other") {
          return reply.code(400).send({
            error: {
              code: "INVALID_ARTIFACT",
              message:
                "Material is for a model or an artifact of no kind. Any other artifact is proposed by its specification and parts.",
            },
          });
        }
        if (body.material != null && body.page_id != null) {
          return reply.code(400).send({ error: { code: "INVALID_ARTIFACT", message: "Give material or a page_id, not both." } });
        }
        if (body.page_id != null) {
          const userId = request.auth?.userId;
          const page = userId ? await getPage(body.page_id, userId) : null;
          if (!page) {
            return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No saved page of yours has that id." } });
          }
          if (page.body.length > ARTIFACT_MATERIAL_MAX_CHARS) {
            return reply.code(400).send({
              error: {
                code: "INVALID_ARTIFACT",
                message:
                  `Material holds at most ${ARTIFACT_MATERIAL_MAX_CHARS} characters, because the review reads it whole; this page has ` +
                  `${page.body.length}. Propose the artifact by its specification alone, or shorten the page.`,
              },
            });
          }
          material = { body: page.body, page_id: page.id };
        } else {
          material = { body: String(body.material) };
        }
      }
      const parsed = proposedArtifactSchema.safeParse({
        subtype: body.subtype,
        ...(body.parts != null ? { parts: body.parts } : {}),
        ...(material ? { material } : {}),
      });
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: "INVALID_ARTIFACT",
            message:
              `parts are not in the shape of a ${String(body.subtype).replace(/_/g, " ")}'s structure: ` +
              parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; "),
          },
        });
      }
      const proposed = parsed.data;
      // A case argues for a claim the graph holds: one named here must be
      // one, or the accept would have nothing to place.
      if (proposed.subtype === "safety_case" && proposed.parts?.conclusion_claim_id) {
        try {
          await conclusionOf(proposed.parts.conclusion_claim_id);
        } catch (err) {
          if (err instanceof KindError) return reply.code(400).send({ error: { code: "INVALID_ARTIFACT", message: err.message } });
          throw err;
        }
      }
      const auth = request.auth;
      // Governed intake (Part VII): the proposal is a suggestion, not a
      // write, as POST /claims/propose's is.
      const contributor = await gateContributor(request, reply, { priced: assess });
      if (!contributor) return;
      const charge = assess ? await chargeAgenticOp(auth, "claim_proposal") : null;
      if (charge && !charge.allowed) return app.sendQuotaDenial(reply, charge);
      let contribution;
      try {
        contribution = await createArtifactProposal({
          specification,
          proposed,
          contributorId: contributor.id,
          assessOnAccept: assess,
        });
        // Linked so a rejection refunds it and the first pass settles it.
        if (charge?.entryId) await attachChargeContribution(charge.entryId, contribution.id);
      } catch (err) {
        if (charge) await refundAgenticOp(auth, "claim_proposal").catch(() => {});
        throw err;
      }
      return reply.code(202).send({
        contribution: {
          id: contribution.id,
          contribution_type: contribution.contributionType,
          review_status: contribution.reviewStatus,
          submitted_at: contribution.submittedAt.toISOString(),
        },
        assess_on_accept: assess,
        message:
          "Proposal queued for review. If accepted, the Matcher lands it on an artifact the graph already holds with the same " +
          "specification, or it is minted and handed to its Steward" +
          (assess
            ? ", whose first pass starts at once"
            : "; it was proposed without assessing, so it waits for the graph's own allocation or an order") +
          ". GET /contributions/" +
          contribution.id +
          " then returns became_claim_id and page_url.",
      });
    },
  });

  // POST /claims/:claim_id/order — buy an assessment of this claim (up to
  // the assessment cap, CAP_ASSESSMENT_OWLS).
  // A purchase fully funds the action, and a fully funded action has
  // nothing to wait for: it runs now. Charge-at-start: nothing is debited here — the
  // owl is charged when the Steward run begins, and a pending order cancels
  // free (DELETE /orders/:id).
  app.post<{ Params: { claim_id: string } }>("/:claim_id/order", {
    schema: {
      tags: ["orders"],
      summary:
        "Order a (re)assessment of this claim: runs immediately, charged " +
        "when the run starts",
      params: {
        type: "object",
        properties: { claim_id: { type: "string", format: "uuid" } },
      },
    },
    preHandler: [
      app.authenticate,
      app.requireUser,
      requirePermission("fund"),
      app.requireAgenticQuota("assessment"),
    ],
    handler: async (request, reply) => {
      const result = await createOrder({
        userId: request.auth!.userId!,
        claimId: request.params.claim_id,
      });
      if (!result.ok) {
        const status =
          result.code === "CLAIM_NOT_FOUND"
            ? 404
            : result.code === "ORDER_ALREADY_OPEN" || result.code === "PUBLIC_GRAPH_NODE"
              ? 409
              : 400;
        return reply.code(status).send({
          error: result.message,
          code: result.code,
          ...(result.existingOrderId
            ? { order_id: result.existingOrderId }
            : {}),
        });
      }
      return reply.code(201).send({ order: serializeOrder(result.order) });
    },
  });

  // POST /claims/:claim_id/contribute — commission this claim's next
  // assessment whole, at the budget the reader chooses (commission-service.ts).
  // The pass runs at once; what it does not spend comes back.
  app.post<{ Params: { claim_id: string }; Body: { owls: number } }>(
    "/:claim_id/contribute",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Commission this claim's next assessment with a budget of owls: the pass " +
          "runs at once, and what it does not spend comes back",
        params: {
          type: "object",
          properties: { claim_id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["owls"],
          properties: {
            owls: { type: "number", exclusiveMinimum: 0, maximum: 100 },
          },
        },
      },
      preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
      handler: async (request, reply) => {
        // Not on a mirrored node at its own label, where the assessment is
        // the public graph's: refused before any owl moves, with where a
        // public assessment is funded (services/mirrored-node-service.ts).
        await refusePublicWorkOnMirroredNode(request.params.claim_id);
        const result = await allocateToClaimAssessment({
          userId: request.auth!.userId!,
          claimId: request.params.claim_id,
          owls: request.body.owls,
        });
        if (!result.ok) {
          const status =
            result.code === "CLAIM_NOT_FOUND"
              ? 404
              : result.code === "INSUFFICIENT_OWLS"
                ? 402
                : result.code === "COVERED"
                  ? 409
                  : 400;
          return reply
            .code(status)
            .send({ error: result.message, code: result.code });
        }
        return reply.send({
          allocated_owls: result.allocatedOwls,
          unspent_owls: result.unspentOwls,
          covered: result.covered,
          // A parked claim: the reader is told this buys another attempt (#846).
          ...(result.note ? { note: result.note } : {}),
        });
      },
    }
  );

  // POST /claims/:claim_id/fund — give owls to this node's own fund
  // (node-fund-service.ts). They stay with the node: its Steward decides
  // what they buy, what is kept for later passes and what is refunded. A
  // pass from the fund starts when none is underway, so the Steward hears
  // of it. The funder may take back what the fund still holds of theirs.
  app.post<{ Params: { claim_id: string }; Body: { owls: number } }>(
    "/:claim_id/fund",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Give owls to this node's fund: its Steward spends them on whatever would best improve what the graph " +
          "knows about the node, keeps what later passes need and refunds the rest; you may take back what the " +
          "fund still holds of yours at any time",
        params: {
          type: "object",
          properties: { claim_id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["owls"],
          properties: { owls: { type: "number", exclusiveMinimum: 0 } },
        },
      },
      preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
      handler: async (request, reply) => {
        await refusePublicWorkOnMirroredNode(request.params.claim_id);
        const { fundNode } = await import("../services/node-fund-service.js");
        const { owlsToMicroUsd, microUsdToOwls } = await import("../services/owl.js");
        const result = await fundNode({
          nodeId: request.params.claim_id,
          payer: { kind: "user", userId: request.auth!.userId! },
          amountMicroUsd: owlsToMicroUsd(request.body.owls),
          reason: "Given by a reader.",
        });
        if (!result.ok) {
          const status =
            result.code === "NOT_FOUND" ? 404 : result.code === "INSUFFICIENT_OWLS" ? 402 : result.code === "PUBLIC_GRAPH_NODE" ? 409 : 400;
          return reply.code(status).send({ error: result.message, code: result.code });
        }
        return reply.send({
          fund_owls: microUsdToOwls(result.leftMicroUsd),
          pass: result.pass,
          pass_budget_owls: microUsdToOwls(result.passBudgetMicroUsd),
        });
      },
    }
  );

  // GET /claims/:claim_id/fund — what the node's fund holds and its history:
  // amounts and reasons, never who.
  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/fund",
    {
      schema: {
        tags: ["claims"],
        summary:
          "This node's fund: what it holds, how many funders it has, what runs paid from it still hold, and its " +
          "history (money added, drawn onto runs, returned unspent, refunded), with the reasons recorded",
        params: {
          type: "object",
          properties: { claim_id: { type: "string", format: "uuid" } },
        },
      },
      handler: async (request, reply) => {
        const node = await getClaimById(request.params.claim_id);
        if (!node) {
          return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Claim not found", request_id: request.id } });
        }
        const { nodeFundState, nodeFundHistory } = await import("../services/node-fund-service.js");
        const { microUsdToOwls } = await import("../services/owl.js");
        const [state, history] = await Promise.all([nodeFundState(node.id), nodeFundHistory(node.id)]);
        return reply.send({
          fund_owls: microUsdToOwls(state.leftMicroUsd),
          funders: state.funders,
          held_by_runs_owls: microUsdToOwls(state.outInRunsMicroUsd),
          history,
        });
      },
    }
  );

  // POST /claims/:claim_id/fund/withdraw — take back what this node's fund
  // still holds of yours.
  app.post<{ Params: { claim_id: string } }>(
    "/:claim_id/fund/withdraw",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Take back what this node's fund still holds of the owls you gave it; money its Steward has drawn onto " +
          "runs comes back to the fund as far as they leave it unspent, and can be taken back then",
        params: {
          type: "object",
          properties: { claim_id: { type: "string", format: "uuid" } },
        },
      },
      preHandler: [app.authenticate, app.requireUser],
      handler: async (request, reply) => {
        const { withdrawFromNodeFund } = await import("../services/node-fund-service.js");
        const { microUsdToOwls } = await import("../services/owl.js");
        const res = await withdrawFromNodeFund({ nodeId: request.params.claim_id, funder: { userId: request.auth!.userId! } });
        return reply.send({ returned_owls: microUsdToOwls(res.returnedMicroUsd), fund_owls: microUsdToOwls(res.leftMicroUsd) });
      },
    }
  );

  // POST /claims/:claim_id/decompose — fund a decomposition of this claim:
  // a mandate on it (claim-mandate-service.ts). The owls escrow now (that
  // is the act of funding); its Grantmaker plans the work, opening with a
  // fresh pass on the claim, and the plan runs on the ledger. Its own
  // passes share a tenth of the budget; unspent budget refunds.
  app.post<{ Params: { claim_id: string }; Body: { budget_owls: number } }>(
    "/:claim_id/decompose",
    {
      schema: {
        tags: ["claims"],
        summary:
          "Fund a decomposition of this claim: a mandate that reassesses it, then " +
          "decomposes and assesses what bears on it, within an owl budget (5 owls or more)",
        params: {
          type: "object",
          properties: { claim_id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["budget_owls"],
          properties: {
            budget_owls: { type: "number", minimum: MIN_DECOMPOSITION_OWLS },
          },
        },
      },
      preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
      handler: async (request, reply) => {
        // A mandate on a mirrored node at the node's own label would open
        // with a pass that is the public graph's to run: refused before
        // anything is escrowed (services/mirrored-node-service.ts).
        await refusePublicWorkOnMirroredNode(request.params.claim_id);
        const result = await createClaimMandate({
          userId: request.auth!.userId!,
          claimId: request.params.claim_id,
          budgetOwls: request.body.budget_owls,
        });
        if (!result.ok) {
          return reply
            .code(result.code === "CLAIM_NOT_FOUND" ? 404 : result.code === "INSUFFICIENT_OWLS" ? 402 : 400)
            .send({ error: result.message, code: result.code });
        }
        return reply.code(201).send({
          mandate_id: result.grantId,
          budget_owls: request.body.budget_owls,
          grantmaker_share_owls:
            Math.round(request.body.budget_owls * GRANTMAKER_SHARE * 1000) / 1000,
        });
      },
    }
  );

  // GET /claims/:claim_id/judgment-inputs
  app.get<{ Params: { claim_id: string } }>("/:claim_id/judgment-inputs", {
    schema: {
      tags: ["claims"],
      summary:
        "What a node's judgment in force was made against, and what has changed since: " +
        "each node under it with the judgment it had then and has now (unchanged, rejudged " +
        "or removed, and for one judged again whether its verdict moved), nodes added under it since, sources attached or detached since, and " +
        "corrections or retractions on its sources since. changed is true when any of those " +
        "is non-empty; recorded is false for a judgment written before this was recorded, " +
        "about which nothing can be said",
      params: {
        type: "object",
        properties: { claim_id: { type: "string", format: "uuid" } },
        required: ["claim_id"],
      },
      response: {
        200: {
          type: "object",
          properties: {
            node_id: { type: "string", format: "uuid" },
            judgment: {
              type: "object",
              nullable: true,
              properties: {
                kind: { type: "string", enum: ["assessment", "quantity_estimate", "question_assessment"] },
                id: { type: "string", format: "uuid" },
                assessed_at: { type: "string", format: "date-time" },
              },
            },
            recorded: { type: "boolean" },
            premises: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  node_id: { type: "string", format: "uuid" },
                  relation: { type: "string" },
                  judged_against: { type: "string", format: "uuid", nullable: true },
                  in_force_now: { type: "string", format: "uuid", nullable: true },
                  state: { type: "string", enum: ["unchanged", "rejudged", "removed"] },
                  // Judged again to a different verdict; false unless rejudged.
                  moved: { type: "boolean" },
                  text: { type: "string", nullable: true },
                  // A claim's status or a question's standing; null for a quantity or no judgment.
                  verdict_then: { type: "string", nullable: true },
                  verdict_now: { type: "string", nullable: true },
                },
              },
            },
            premises_added: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  node_id: { type: "string", format: "uuid" },
                  relation: { type: "string" },
                  in_force_now: { type: "string", format: "uuid", nullable: true },
                  text: { type: "string", nullable: true },
                  verdict_now: { type: "string", nullable: true },
                },
              },
            },
            sources: {
              type: "object",
              properties: {
                recorded: { type: "integer" },
                added: { type: "array", items: { type: "string", format: "uuid" } },
                removed: { type: "array", items: { type: "string", format: "uuid" } },
                events_since: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      source_id: { type: "string", format: "uuid" },
                      kind: { type: "string" },
                      detected_at: { type: "string", format: "date-time" },
                    },
                  },
                },
              },
            },
            // Null when the judgment has no record to compare against.
            changed: { type: "boolean", nullable: true },
          },
        },
        404: errorEnvelope,
      },
    },
    handler: async (request, reply) => {
      const inputs = await getJudgmentInputs(request.params.claim_id);
      if (!inputs) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Claim not found", request_id: request.id },
        });
      }
      return reply.send(inputs);
    },
  });

  // GET /claims/:claim_id/assessments
  app.get<{ Params: { claim_id: string }; Querystring: Record<string, string> }>(
    "/:claim_id/assessments",
    {
      schema: {
        tags: ["claims"],
        summary:
          "A node's judgments, newest first, a page at a time: a claim's assessments, a quantity's " +
          "estimates, or a question's assessments of its standing",
        description:
          "Each row carries is_current and the run that wrote it (run_id, for get_run). A claim's " +
          "rows carry status, confidence and claim_credence; a quantity's carry `estimate` and its " +
          "work as reasoning_trace; a question's carry standing, confidence and favored_claim_ids. " +
          "`kind` says which. reasoning_trace is long: leave it out with " +
          "fields=assessments.id,assessments.status,assessments.assessed_at,assessments.run_id,total.",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
            offset: { type: "integer", minimum: 0, default: 0 },
            since: { type: "string", format: "date-time" },
            until: { type: "string", format: "date-time" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              assessments: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", format: "uuid" },
                    claim_id: { type: "string", format: "uuid" },
                    status: { type: "string" },
                    confidence: { type: "number", nullable: true },
                    alternative_status: { type: "string", nullable: true },
                    claim_credence: { type: "number", nullable: true },
                    summary: { type: "string", nullable: true },
                    reasoning_trace: { type: "string", nullable: true },
                    is_current: { type: "boolean" },
                    subclaim_summary: { type: "object", additionalProperties: true },
                    trigger: { type: "string", nullable: true },
                    trigger_context: { type: "string", nullable: true },
                    assessed_at: { type: "string", format: "date-time" },
                    model: { type: "string", nullable: true },
                    run_id: { type: "string", nullable: true },
                    // A quantity's estimate and a question's standing.
                    kind: { type: "string" },
                    estimate: { type: "object", nullable: true, additionalProperties: true },
                    standing: { type: "string", nullable: true },
                    favored_claim_ids: { type: "array", nullable: true, items: { type: "string" } },
                    incomplete: { type: "string", nullable: true },
                    marginal_yield: { type: "number", nullable: true },
                  },
                },
              },
              total: { type: "integer" },
              kind: { type: "string" },
            },
          },
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const params = assessmentHistoryParams.parse(request.query);

        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        const range = {
          limit: params.limit,
          offset: params.offset,
          since: params.since,
          until: params.until,
        };
        // A quantity's and a question's judgments live in their own tables;
        // the route used to read only a claim's and answered them empty.
        if (claim.kind === "quantity" || claim.kind === "question") {
          const history = await getKindJudgmentHistory(claim_id, claim.kind, range);
          return reply.send({ assessments: history.rows, total: history.total, kind: claim.kind });
        }
        const result = await getAssessmentHistory(claim_id, range);

        return reply.send({
          assessments: result.assessments.map((a) => ({ ...formatAssessmentHistoryRow(a), kind: "claim" })),
          total: result.total,
          kind: "claim",
        });
      },
    }
  );

  // GET /claims/:claim_id/assessments/trajectory
  app.get<{ Params: { claim_id: string } }>(
    "/:claim_id/assessments/trajectory",
    {
      schema: {
        tags: ["claims"],
        summary: "Get assessment trajectory summary for a claim",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              current: {
                type: "object",
                nullable: true,
                properties: {
                  status: { type: "string" },
                  confidence: { type: "number" },
                  assessed_at: { type: "string", format: "date-time" },
                  is_current: { type: "boolean" },
                  trigger: { type: "string", nullable: true },
                },
              },
              history: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    status: { type: "string" },
                    confidence: { type: "number" },
                    assessed_at: { type: "string", format: "date-time" },
                    is_current: { type: "boolean" },
                    trigger: { type: "string", nullable: true },
                  },
                },
              },
              total_assessments: { type: "integer" },
              status_transitions: { type: "integer" },
            },
          },
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;

        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        const trajectory = await getAssessmentTrajectory(claim_id);

        return reply.send({
          current: trajectory.current ? formatTrajectoryPoint(trajectory.current) : null,
          history: trajectory.history.map(formatTrajectoryPoint),
          total_assessments: trajectory.totalAssessments,
          status_transitions: trajectory.statusTransitions,
        });
      },
    }
  );

  // GET /claims/:claim_id/events — the unified per-claim history (issue #175):
  // assessments, contributions and the decisions on them (reviews, appeals,
  // arbitration), and Steward audit-log entries, merged newest-first. One flat
  // typed list so a claim with one assessment and a claim with dozens of
  // exchanges from several parties serialize identically.
  app.get<{ Params: { claim_id: string }; Querystring: Record<string, string> }>(
    "/:claim_id/events",
    {
      schema: {
        tags: ["claims"],
        summary: "Get the unified event history for a claim",
        params: {
          type: "object",
          properties: {
            claim_id: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
            offset: { type: "integer", minimum: 0, default: 0 },
            kinds: {
              type: "string",
              maxLength: 300,
              description:
                "Only events of these kinds, comma-separated (created, assessment, contribution, " +
                "review, appeal, arbitration, steward_note, state_change, formalization, " +
                "lean_check, prize, attempt).",
            },
            since: { type: "string", format: "date-time", description: "Only events at or after this time." },
            until: { type: "string", format: "date-time", description: "Only events at or before this time." },
          },
        },
        response: {
          200: {
            type: "object",
            properties: {
              events: {
                type: "array",
                items: {
                  // A discriminated union on `kind`; serialized as one loose
                  // object because fastify's serializer strips fields a strict
                  // per-kind schema wouldn't enumerate.
                  type: "object",
                  required: ["kind", "id", "at", "actor"],
                  additionalProperties: true,
                  properties: {
                    kind: {
                      type: "string",
                      enum: [
                        "created",
                        "assessment",
                        "contribution",
                        "review",
                        "appeal",
                        "arbitration",
                        "steward_note",
                        // The node archived, restored, merged or deprecated (#962).
                        "state_change",
                        // Mathematics (docs/mathematics.md §11.1).
                        "formalization",
                        "lean_check",
                        "prize",
                        "attempt",
                      ],
                    },
                    id: { type: "string" },
                    at: { type: "string", format: "date-time" },
                    actor: { type: "string" },
                  },
                },
              },
              total: { type: "integer" },
            },
          },
          404: errorEnvelope,
        },
      },
      handler: async (request, reply) => {
        const { claim_id } = request.params;
        const params = claimEventsParams.parse(request.query);

        const claim = await getClaimById(claim_id);
        if (!claim) {
          return reply.code(404).send({
            error: {
              code: "NOT_FOUND",
              message: "Claim not found",
              request_id: request.id,
            },
          });
        }

        const q = request.query as { kinds?: string; since?: string; until?: string };
        const result = await getClaimEvents(claim, {
          limit: params.limit,
          offset: params.offset,
          kinds: q.kinds ? q.kinds.split(",").map((k) => k.trim()).filter(Boolean) : undefined,
          since: q.since ? new Date(q.since) : undefined,
          until: q.until ? new Date(q.until) : undefined,
        });

        return reply.send(result);
      },
    }
  );

  // PATCH /claims/:claim_id
  app.patch<{ Params: { claim_id: string } }>("/:claim_id", {
    schema: {
      tags: ["claims"],
      summary: "Add an argument to a claim",
      params: {
        type: "object",
        properties: {
          claim_id: { type: "string", format: "uuid" },
        },
      },
      body: {
        type: "object",
        required: ["argument"],
        properties: {
          argument: {
            type: "object",
            required: ["stance", "content"],
            properties: {
              stance: { type: "string", enum: ["for", "against"] },
              content: { type: "string", minLength: 1, maxLength: 5000 },
              evidence_urls: {
                type: "array",
                items: { type: "string", format: "uri" },
                description:
                  "A Lean check (/lean-checks/<id>) makes the argument machine-checked. Any other URL is " +
                  "sent to the claim's Steward to read and, where the source makes, attacks or mentions " +
                  "the argument, record as an instance (#541).",
              },
            },
          },
        },
      },
      response: {
        200: {
          type: "object",
          properties: {
            argument: {
              type: "object",
              properties: {
                id: { type: "string", format: "uuid" },
                claim_id: { type: "string", format: "uuid" },
                stance: { type: "string" },
                content: { type: "string" },
                lean_check_id: { type: "string", format: "uuid", nullable: true },
                evidence_sent_to_steward: { type: "array", items: { type: "string" } },
                created_by: { type: "string" },
                created_at: { type: "string", format: "date-time" },
              },
            },
          },
        },
        403: errorEnvelope,
        404: errorEnvelope,
      },
    },
    preHandler: app.authenticate,
    handler: async (request, reply) => {
      // This writes an argument onto the live claim with no review and no
      // attribution, so it is reserved for direct first-party service
      // callers (internal seeding), as POST /claims/propose and POST
      // /sources reserve their fast paths. Everyone else, including a
      // service key acting for a signed-in user, proposes the argument for
      // review: POST /claims/:claim_id/contribute with propose_argument.
      if (!isDirectService(request.auth)) {
        return reply.code(403).send({
          error: {
            code: "USE_CONTRIBUTION",
            message:
              "Arguments are proposed for review, not written directly: " +
              "POST /claims/:claim_id/contribute with contribution_type " +
              "'propose_argument' (MCP: submit_contribution).",
            request_id: request.id,
          },
        });
      }
      const { claim_id } = request.params;
      const body = claimPatchBody.parse(request.body);

      const claim = await getClaimById(claim_id);
      if (!claim) {
        return reply.code(404).send({
          error: {
            code: "NOT_FOUND",
            message: "Claim not found",
            request_id: request.id,
          },
        });
      }

      const argument = await addArgument({
        claimId: claim_id,
        stance: body.argument.stance,
        content: body.argument.content,
      });
      const evidence = await attachArgumentEvidence(argument.id, body.argument.evidence_urls ?? []);
      if (evidence.queued.length > 0) await sendArgumentEvidenceBacklog({ argumentId: argument.id });

      return reply.send({
        argument: {
          id: argument.id,
          claim_id: argument.claimId,
          stance: argument.stance,
          content: argument.content,
          lean_check_id: evidence.leanCheckId,
          evidence_sent_to_steward: evidence.queued,
          created_by: argument.createdBy,
          created_at: argument.createdAt.toISOString(),
        },
      });
    },
  });
}

function formatClaim(claim: { id: string; kind?: string; text: string; claimType: string; state: string; decompositionStatus: string; importance: number; contestation?: number | null; stewardState: string; stewardedAt?: Date | null; canonicalDirectionNote?: string | null; createdBy: string; createdAt: Date; updatedAt: Date }) {
  return {
    id: claim.id,
    kind: claim.kind ?? "claim",
    text: claim.text,
    claim_type: claim.claimType,
    state: claim.state,
    decomposition_status: claim.decompositionStatus,
    importance: claim.importance,
    // Dispute is not a status (#524): the claim page shows it beside the
    // verdict ("Doubtful · actively disputed"), so it travels on the claim.
    contestation: claim.contestation ?? null,
    // The Steward work-queue lifecycle (pending → running → done | error). Lets the
    // UI distinguish a not-yet-stewarded stub from a claim found genuinely atomic.
    steward_state: claim.stewardState,
    // get_claim serves these too (#774): a claim that has never been worked
    // reads stewarded_at null, whatever decomposition_status says.
    stewarded_at: claim.stewardedAt?.toISOString() ?? null,
    canonical_direction_note: claim.canonicalDirectionNote ?? null,
    created_by: claim.createdBy,
    created_at: claim.createdAt.toISOString(),
    updated_at: claim.updatedAt.toISOString(),
  };
}

export function formatAssessment(a: { id: string; status: string; confidence: number; alternativeStatus?: string | null; claimCredence: number | null; summary: string | null; reasoningTrace: string; subclaimSummary: unknown; assessedAt: Date; model?: string | null; runId?: string | null; relabeledFrom?: string | null }) {
  return {
    id: a.id,
    status: a.status,
    // Verdict confidence — how sure the Steward is of the status, not P(true).
    confidence: a.confidence,
    // The other reading (§IV.2); null where the Steward named none.
    alternative_status: a.alternativeStatus ?? null,
    // Credence that the claim is true; null where one number would be false
    // precision (constitution §III.2).
    claim_credence: a.claimCredence ?? null,
    // Reader-facing body; fall back to the reasoning trace for assessments
    // written before the summary/reasoning split (nullable column).
    summary: a.summary ?? a.reasoningTrace,
    reasoning_trace: a.reasoningTrace,
    // Guarantee a non-null object so clients can safely Object.entries() it (issue #17).
    subclaim_summary: a.subclaimSummary ?? {},
    assessed_at: a.assessedAt.toISOString(),
    // The assessor behind the verdict (#294); null for legacy rows.
    model: a.model ?? null,
    // The run that wrote this verdict (GET /runs/:id); null when written
    // outside a traced run or before runs were linked.
    run_id: a.runId ?? null,
    // The retired label (contested, unsupported) migration 0066 carried this
    // status over from; not yet re-judged, so provisional (#848). null otherwise.
    relabeled_from: a.relabeledFrom ?? null,
  };
}

function formatTrajectoryPoint(p: {
  status: string;
  confidence: number;
  assessedAt: Date;
  isCurrent: boolean;
  trigger: string | null;
}) {
  return {
    status: p.status,
    confidence: p.confidence,
    assessed_at: p.assessedAt.toISOString(),
    is_current: p.isCurrent,
    trigger: p.trigger,
  };
}
