/**
 * Tools for the kinds of node and for requests (constitution §II.1, §II.4, §III.2,
 * §II.5, §IV.2, Part VII).
 *
 * - Quantity tools, for the Steward of a quantity and for any Steward that
 *   meets a figure: set_quantity_definition, record_estimate,
 *   update_quantity_estimate, record_quantity_reading, set_argument_shows,
 *   record_cut.
 * - Question tools, for the Question Steward: add_presupposition,
 *   add_subquestion, add_answer, remove_answer, set_answer_relation,
 *   update_question_assessment, record_question_instance.
 * - Request tools, for Stewards and the Curator: file_request,
 *   list_requests, revise_request, close_request, and get_source_context,
 *   for judging whether a document deserves a review of its own (#865); the
 *   Curator also has set_request_targets and list_documents_for_review.
 * - change_node_kind, for the Curator.
 *
 * The services (quantity-service, question-service, request-service,
 * reconciliation-service) hold the invariants; these tools translate a
 * model's call into a service call and a refusal into a message the agent
 * can act on. `executeKindTool` returns null for a name it does not own.
 */
import type { MatchOutcome } from "../../services/request-matching-service.js";
import { CUT_RULE } from "../../services/quote-elision.js";
import { recordedQuoteProblem } from "../../services/source-map-service.js";
import { oneSourceForAddressSql } from "../../services/layer-service.js";
import { refusalForCaller } from "../../db/clearance.js";
import { mirroredNode, mirroredRefusalForAgent, mirroredRowMessage } from "../../services/mirrored-node-service.js";
import type Anthropic from "@anthropic-ai/sdk";
import { mergedAliasRefusal } from "../../services/claim-alias-service.js";
type Tool = Anthropic.Tool;
import { ZodError } from "zod";
import { rawQuery, withTransaction } from "../../db/client.js";
import { claims } from "../../db/schema.js";
import { loadConfig } from "../../config.js";
import { generateEmbedding } from "../../services/embedding-service.js";
import { getOrCreateSource, type SourceKindOutcome } from "../../services/source-service.js";
import { sourceAddressProblem } from "../../services/reading-address.js";
import { SOURCE_KIND_PROPERTY, applyStatedSourceKind, sourceKindRefusal } from "./source-kind.js";
import { insertRelationshipEdge } from "../../services/relationship-service.js";
import { enqueueClaimPipeline, enqueueSteward } from "../../services/queue-service.js";
import { getEvaluationStateForClaim, parseClaimLinks } from "../../services/argument-service.js";
import { KindError, lockNodeKind } from "../../services/node-kind.js";
import {
  addReading,
  defineQuantity,
  recordCut,
  recordEstimate,
  setArgumentShows,
  setStatedEstimate,
} from "../../services/quantity-service.js";
import {
  addAnswer,
  addSubquestion,
  recordQuestionAssessment,
  setAnswerRelation,
  setQuestionInstance,
} from "../../services/question-service.js";
import {
  RequestError,
  fileRequest,
  listRequests,
  reviseRequest,
  setRequestBudget,
  setRequestState,
  setRequestTargets,
} from "../../services/request-service.js";
import { requestToActOn } from "../../services/request-adoption-service.js";
import { changeNodeKind } from "../../services/reconciliation-service.js";
import {
  DOCUMENT_REVIEW_ORDERS,
  getSourceContext,
  listDocumentsForReview,
  type DocumentReviewOrder,
} from "../../services/source-context-service.js";
import {
  ANSWER_BASES,
  ANSWER_RELATIONS,
  ESTIMATE_FORMS,
  TEXT_NODE_KINDS,
  type TextNodeKind,
  QUANTITY_UNIT_KINDS,
  QUESTION_STANDINGS,
  quantityDefinitionSchema,
  type NodeKind,
  type QuantityDefinitionInput,
} from "../../schemas/kinds.js";
import { currentLabel, getUsageContext } from "../usage-context.js";
import { MARGINAL_YIELD_DESCRIPTION, QUESTION_CONFIDENCE_DESCRIPTION } from "./judgment-fields.js";
import { instanceRecorder, instanceSetRefusal, ownershipRefusal } from "./steward-ownership.js";
import { markClaimInstancesReviewed, noteInstanceRecorded, reviewOnRecord } from "../../services/instance-review-service.js";

/** Who is calling, and on which node. */
export interface KindToolContext {
  role:
    | "claim_steward"
    | "question_steward"
    | "artifact_steward"
    | "curator"
    | "researcher"
    | "grantmaker"
    // The agents that carry the shared instance tools (instance-tools.ts).
    | "consistency_checker"
    | "contribution_reviewer"
    | "dispute_arbitrator"
    | "audit"
    | "redactor"
    // A node's lookout, which may file a request; a mandate's may not (§VII.3).
    | "lookout";
  /** The node this run stewards; absent for the Curator. */
  claimId?: string | null;
  model?: string | null;
  trigger?: string | null;
  context?: string | null;
}

const STEWARD_ROLES = new Set<KindToolContext["role"]>(["claim_steward", "question_steward", "artifact_steward"]);

// ---------------------------------------------------------------------------
// Schemas the tools share
// ---------------------------------------------------------------------------

export const ESTIMATE_SCHEMA = {
  type: "object",
  description:
    "A value at the precision the evidence supports (§IV.2), in the quantity's unit (a proportion as a " +
    "decimal where 1 is 100%). form is one of: distribution " +
    "(quantiles, at least two, as {p, v} with P(value <= v) = p, p strictly between 0 and 1, " +
    "increasing), interval (low and high, with level the coverage, 0.9 for a 90% interval), " +
    "bound (bound: {side: above|below, value}), magnitude (magnitude: the power of ten), point " +
    "(central), or none (reason: why no figure can be given). central may accompany any form. " +
    "outside: {share, meaning} when some probability lies outside every value, as when the " +
    "event a date refers to may not happen.",
  properties: {
    form: { type: "string", enum: [...ESTIMATE_FORMS] },
    quantiles: {
      type: "array",
      items: {
        type: "object",
        properties: { p: { type: "number" }, v: { type: "number" } },
        required: ["p", "v"],
      },
    },
    low: { type: "number" },
    high: { type: "number" },
    level: { type: "number" },
    central: { type: "number" },
    bound: {
      type: "object",
      properties: { side: { type: "string", enum: ["above", "below"] }, value: { type: "number" } },
      required: ["side", "value"],
    },
    magnitude: { type: "number" },
    shape: { type: "string", description: "The distribution's shape in a few words, where it matters." },
    reason: { type: "string" },
    outside: {
      type: "object",
      properties: { share: { type: "number" }, meaning: { type: "string" } },
      required: ["share", "meaning"],
    },
  },
  required: ["form"],
} as const;

const UNIT_SCHEMA = {
  type: "object",
  description:
    "What the value is measured in. kind: proportion (a decimal where 1 is 100%, shown as a percentage), count (with noun: deaths, stars), " +
    "currency (with currency: USD), temperature (with symbol), year (a calendar year), duration " +
    "(with symbol: years), rate (with noun and per: per year), or measure (anything else, with " +
    "symbol). scale: linear or log, where you have a view. min and max: the value's natural bounds.",
  properties: {
    kind: { type: "string", enum: [...QUANTITY_UNIT_KINDS] },
    symbol: { type: "string" },
    noun: { type: "string" },
    currency: { type: "string" },
    per: { type: "string" },
    scale: { type: "string", enum: ["linear", "log"] },
    min: { type: "number" },
    max: { type: "number" },
  },
  required: ["kind"],
} as const;

const SHOWS_SCHEMA = {
  type: "object",
  description:
    "What the argument shows about the value (§III.2): text in your words, and range where the " +
    "argument places the value on its axis. range.side: at (a figure, in low), about (roughly " +
    "a figure, in low), between (low and high), above (low; inclusive for 'at least'), below " +
    "(high; inclusive for 'at most'). Omit range for an argument that the value is ill defined " +
    "or cannot be known.",
  properties: {
    text: { type: "string" },
    range: {
      type: "object",
      properties: {
        side: { type: "string", enum: ["at", "about", "between", "above", "below"] },
        low: { type: "number" },
        high: { type: "number" },
        inclusive: { type: "boolean" },
      },
      required: ["side"],
    },
  },
  required: ["text"],
} as const;

export const DEFINITION_PROPERTIES = {
  measures: {
    type: "string",
    description: "What the value is a value of, stated so that it settles what would count as the value.",
  },
  population: { type: "string", description: "The population or scope, where one applies." },
  conditions: { type: "string", description: "Conditions, period, or method that the definition fixes." },
  unit: UNIT_SCHEMA,
} as const;

const SOURCE_PROPERTIES = {
  url: { type: "string", description: "URL of the source you read; sources are found or created by URL." },
  title: { type: "string", description: "Title of the source." },
  source_kind: SOURCE_KIND_PROPERTY,
  speaker: { type: "string", description: "Who stated it, where identifiable." },
  publication: { type: "string" },
  source_date: { type: "string", description: "ISO-8601 to the precision known; omit rather than guess." },
} as const;

const NEW_NODE_PROPERTIES = {
  new_text: {
    type: "string",
    description:
      "Instead of an existing id: the text of a new node to create, only after match_claim found " +
      "no existing node. For a quantity, its definition in words.",
  },
  new_kind: { type: "string", enum: [...TEXT_NODE_KINDS], description: "The new node's kind (default claim)." },
  new_definition: {
    type: "object",
    description: "For a new quantity: its definition.",
    properties: DEFINITION_PROPERTIES,
    required: ["measures", "unit"],
  },
  importance: { type: "number", description: "The new node's importance, 0..1, as for a subclaim." },
} as const;

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export function getQuantityToolDefinitions(): Tool[] {
  return [
    {
      name: "set_quantity_definition",
      description:
        "Set or revise the definition of a quantity you steward (§II.4): what its value is a value " +
        "of, for what population, under what conditions, in what unit. A definition change that " +
        "different considerations would bear on makes a different quantity: escalate it instead.",
      input_schema: {
        type: "object" as const,
        properties: { claim_id: { type: "string" }, ...DEFINITION_PROPERTIES },
        required: ["claim_id", "measures", "unit"],
      },
    },
    {
      name: "record_estimate",
      description:
        "Record a source's statement of a quantity's value (a figure, a range, a bound) as an " +
        "instance of that quantity (§II.7): what the source said, as it said it, never your own " +
        "estimate. Pass instance_id to record the figure on an instance already recorded; " +
        "otherwise url and the passage. verbatim_text may be omitted for a figure read from a " +
        "table. argument_id names the quantity's argument that rests on this figure, if one does. " +
        "A new instance recorded by anyone but the quantity's Steward shows on its page at once, " +
        "not yet reviewed by its Steward. Once the quantity has a judgment in force, the page marks " +
        "it as not yet reviewed until the Steward reviews it, and a note naming it goes to the " +
        "quantity's inbox (one note for all a run records on one quantity); while it has none, " +
        "neither, and the quantity's first assessing pass reviews it.",
      input_schema: {
        type: "object" as const,
        properties: {
          quantity_id: { type: "string", description: "The quantity (find it with match_claim)." },
          instance_id: { type: "string" },
          ...SOURCE_PROPERTIES,
          verbatim_text: {
            type: "string",
            description: "The passage that states the figure, verbatim, under 2,000 characters. " + CUT_RULE,
          },
          stated: ESTIMATE_SCHEMA,
          argument_id: { type: "string" },
        },
        required: ["quantity_id", "stated"],
      },
    },
    {
      name: "update_quantity_estimate",
      description:
        "Record your assessment of a quantity you steward: your own probability distribution " +
        "over its value, all things considered, not an average of the sources (§IV.2), at the " +
        "resolution the evidence supports. State intervals as 90% intervals. assessment is the " +
        "reader-facing account; work shows which figures and arguments the estimate rests on, how " +
        "you combined them, and the arithmetic. Both may link nodes as [[claim:<uuid>|phrase]], " +
        "and sources and arguments as [[source:<uuid>|phrase]] and [[argument:<uuid>|phrase]].",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string" },
          estimate: ESTIMATE_SCHEMA,
          assessment: { type: "string" },
          work: { type: "string" },
          marginal_yield: { type: "number", description: MARGINAL_YIELD_DESCRIPTION },
        },
        required: ["claim_id", "estimate", "assessment", "work"],
      },
    },
    {
      name: "record_quantity_reading",
      description:
        "Record a reading of an instrument (a survey, a test, a register, a model) taken to " +
        "indicate a quantity (§II.4): evidence about it, not its value. measured is what the " +
        "instrument actually measured; figure is its reading; bearing is how far that speaks to " +
        "the quantity. Where that connection is disputed or carries weight, state it as a claim " +
        "and pass bearing_claim_id.",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string", description: "The quantity." },
          ...SOURCE_PROPERTIES,
          measured: { type: "string" },
          figure: { type: "string" },
          bearing: { type: "string" },
          bearing_claim_id: { type: "string" },
        },
        required: ["claim_id", "url", "measured", "figure", "bearing"],
      },
    },
    {
      name: "set_argument_shows",
      description:
        "Record what an argument about a quantity shows about its value (§III.2). An argument about " +
        "a quantity has no for or against: it argues for a value or a range, that the value is " +
        "higher or lower than something, or that the quantity is ill defined or cannot be known.",
      input_schema: {
        type: "object" as const,
        properties: { argument_id: { type: "string" }, shows: SHOWS_SCHEMA },
        required: ["argument_id", "shows"],
      },
    },
    {
      name: "record_cut",
      description:
        "Record that the claim you steward says which side of a figure a quantity lies (\"the " +
        "toll exceeded 50 million\"), so its credence is read against the quantity's estimate " +
        "(§III.3). Only for a claim that has standing of its own; a statement about a value " +
        "otherwise belongs on the quantity as an estimate.",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string" },
          quantity_id: { type: "string" },
          direction: { type: "string", enum: ["above", "below"] },
          value: { type: "number" },
        },
        required: ["claim_id", "quantity_id", "direction", "value"],
      },
    },
  ];
}

export function getQuestionToolDefinitions(): Tool[] {
  return [
    {
      name: "add_presupposition",
      description:
        "Record what the question presupposes, as a claim (§II.5). Pass claim_id for an existing " +
        "claim, or new_text after match_claim found none.",
      input_schema: {
        type: "object" as const,
        properties: {
          question_id: { type: "string" },
          claim_id: { type: "string" },
          ...NEW_NODE_PROPERTIES,
          reasoning: { type: "string" },
        },
        required: ["question_id", "reasoning"],
      },
    },
    {
      name: "add_subquestion",
      description:
        "Attach a subquestion whose answer this question needs. Pass subquestion_id for an " +
        "existing question, or new_text after match_claim found none; a new subquestion is " +
        "always a question. A claim or quantity the question rests on is attached with " +
        "add_decomposition_edge, or add_relationship_edge for one that exists.",
      input_schema: {
        type: "object" as const,
        properties: {
          question_id: { type: "string" },
          subquestion_id: { type: "string" },
          new_text: {
            type: "string",
            description:
              "Instead of an existing id: the wording of a new subquestion, only after match_claim found none.",
          },
          importance: NEW_NODE_PROPERTIES.importance,
          reasoning: { type: "string" },
        },
        required: ["question_id", "reasoning"],
      },
    },
    {
      name: "add_answer",
      description:
        "Add a candidate answer, a claim or a quantity, to the question's set (§II.5), or change " +
        "why it is there. basis: quality (a serious answer whoever holds it), prominence (widely " +
        "held or cited), or both. Pass answer_id for an existing node, or new_text (with new_kind " +
        "and, for a quantity, new_definition) after match_claim found none.",
      input_schema: {
        type: "object" as const,
        properties: {
          question_id: { type: "string" },
          answer_id: { type: "string" },
          ...NEW_NODE_PROPERTIES,
          basis: { type: "string", enum: [...ANSWER_BASES] },
          reasoning: { type: "string" },
        },
        required: ["question_id", "basis", "reasoning"],
      },
    },
    {
      name: "remove_answer",
      description:
        "Take a node out of the answer set of the question you steward, saying why. The node stays " +
        "in the graph; your reasoning is kept in the question's audit log.",
      input_schema: {
        type: "object" as const,
        properties: {
          question_id: { type: "string" },
          answer_id: { type: "string" },
          reasoning: { type: "string", description: "Why the node is not a serious or prominent answer" },
        },
        required: ["question_id", "answer_id", "reasoning"],
      },
    },
    {
      name: "set_answer_relation",
      description:
        "Record whether two of the question's answers exclude each other or can both be true.",
      input_schema: {
        type: "object" as const,
        properties: {
          question_id: { type: "string" },
          answer_a: { type: "string" },
          answer_b: { type: "string" },
          relation: { type: "string", enum: [...ANSWER_RELATIONS] },
          reasoning: { type: "string" },
        },
        required: ["question_id", "answer_a", "answer_b", "relation"],
      },
    },
    {
      name: "update_question_assessment",
      description:
        "Record your assessment of the question you steward: your best answer, as directly as a " +
        "claim's assessment, and how well answered the question is (§IV.2). standing: answered " +
        "(favor exactly one answer), leaning (favor one or more), open (examined and level), " +
        "ill_posed (a presupposition fails or the question has no answer of the kind it asks " +
        "for), or unknown (too little is known to say). favored_answer_ids go with answered and " +
        "leaning only; open, ill_posed and unknown take none, so name the answers an open question " +
        "leaves level in the assessment itself. assessment is the reader-facing account; " +
        "reasoning_trace the audit record. incomplete: your note when the answer set is missing " +
        "a serious answer you could not yet add.",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string" },
          standing: { type: "string", enum: [...QUESTION_STANDINGS] },
          favored_answer_ids: { type: "array", items: { type: "string" } },
          assessment: { type: "string" },
          reasoning_trace: { type: "string" },
          incomplete: { type: "string" },
          confidence: { type: "number", description: QUESTION_CONFIDENCE_DESCRIPTION },
          marginal_yield: { type: "number", description: MARGINAL_YIELD_DESCRIPTION },
        },
        required: ["claim_id", "standing", "assessment", "reasoning_trace"],
      },
    },
    {
      name: "record_question_instance",
      description:
        "Record where a source asks a question or answers it (§II.7, §II.5), with the passage as " +
        "the source puts it. question_id may name any question the graph holds. For an answering " +
        "source, answer_id names the node in the question's answer set that its answer matches " +
        "(get_claim lists them); a node outside the set is refused, and without answer_id the " +
        "answer matches none. The source is found or created by URL and is not queued for " +
        "extraction. The instance is recorded at this run's label, as recorded by you. Recorded " +
        "by anyone but the question's Steward, it shows on the question's page at once, not yet " +
        "reviewed by its Steward. Once the question has a judgment in force, the page marks it as " +
        "not yet reviewed until the Steward reviews it, and a note naming it goes to the " +
        "question's inbox (one note for all a run records on one question); while it has none, " +
        "neither, and the question's first assessing pass reviews it. Pass " +
        "instance_id instead of url and the passage to reclassify an instance already recorded " +
        "on the question: refused unless this run is the question's Steward, who owns which " +
        "instances its page carries and may correct or detach any of them. Returns the " +
        "instance_id.",
      input_schema: {
        type: "object" as const,
        properties: {
          question_id: { type: "string" },
          instance_id: { type: "string" },
          ...SOURCE_PROPERTIES,
          role: { type: "string", enum: ["asks", "answers"] },
          verbatim_text: { type: "string", description: "The passage, verbatim, under 2,000 characters. " + CUT_RULE },
          answer_id: { type: "string" },
        },
        required: ["question_id", "role"],
      },
    },
  ];
}

/** The most requests one list_requests call returns; offset pages past it. */
const LIST_REQUESTS_MAX = 50;

export function getRequestToolDefinitions(role: KindToolContext["role"]): Tool[] {
  const tools: Tool[] = [
    {
      name: "file_request",
      description:
        "File a request (Part VII): something that would improve what the graph knows and that " +
        "you are not doing in this run, beside your work, not in place of it. ask: what is " +
        "asked for. why: what your judgment would become under its possible outcomes. " +
        "satisfied_by: what would satisfy it. A request asks for what would decide the matter " +
        "either way, never a particular result. It bears on nodes (claim_ids), sources " +
        "(source_ids, or source_urls for one the graph may not hold), or something the graph " +
        "does not hold yet (bears_on_text). A request that bears on one document and on no node " +
        "asks for a review of that document for its own sake: whoever takes it up reads it " +
        "whole and records what it examined and found on the document's page, for every later " +
        "reader. Whether a document deserves that is your judgment (get_source_context shows " +
        "what the graph records about it); say in why what about the document makes it worth " +
        "the cost. Look at the open requests first (list_requests, by claim_id or source_id) " +
        "and join one that asks for the same thing. " +
        "budget_usd: what doing it should cost, if you can say (the costing skill says how to " +
        "estimate it); it is the price funders see and bounds the run that takes it up. Leave it " +
        "out when you cannot, and a cheap scoping pass will quote it before anyone pays for the work. " +
        "Filing also runs the request matcher, which names the accounts and mandates here well placed " +
        "to supply what it asks for. It is paid from this run's budget: at most the deployment's matching " +
        "cap (the setting budgets.cap_request_matching_owls, half a dollar unless changed) or what the run " +
        "has left, whichever is less, and the result says whom it named and what it spent.",
      input_schema: {
        type: "object" as const,
        properties: {
          ask: {
            type: "string",
            description:
              "What is asked for. Its first sentence is the request's title wherever it is listed, beside the node " +
              "and in the index, so it says the thing asked for on its own. Like why and satisfied_by, it is read by " +
              "the people who could take the request up, in the voice of the graph (§IV.5).",
          },
          why: { type: "string" },
          satisfied_by: { type: "string" },
          who_could: { type: "string", description: "Who could do it and what it would take, where you know." },
          addressed_to: {
            type: "string",
            description:
              "The name of a particular person or organization it is put to, where you know who is placed to do it. " +
              "Leave it out for a request open to anyone, which most are; words such as \"open to anyone\" are read as no party. " +
              "What kind of party could do it goes in who_could.",
          },
          addressee_account_id: {
            type: "string",
            description:
              "The account or organization on Minerval it is put to, by id where you have one (a contribution or a page names it), so that it reaches them here. " +
              "addressed_to defaults to its name.",
          },
          addressee_identifier: {
            type: "string",
            description:
              "Where the party is not on Minerval, an identifier that says which party it is: orcid:<id> for a person, ror:<id> or " +
              "domain:<domain> for an organization, doi:<doi> for a work's authors. Needs addressed_to. An organization that later " +
              "verifies that domain here receives the request.",
          },
          claim_ids: { type: "array", items: { type: "string" } },
          source_ids: {
            type: "array",
            items: { type: "string" },
            description: "Sources the graph holds, by id (from a provenance map, an instance, or get_source_context).",
          },
          source_urls: { type: "array", items: { type: "string" } },
          bears_on_text: { type: "string" },
          budget_usd: { type: "number", description: "What doing it should cost, in USD; omit to have it scoped first." },
        },
        required: ["ask", "why", "satisfied_by"],
      },
    },
    {
      name: "list_requests",
      description:
        "List requests, newest first, or by relevance with q. Each comes with its keeper and the " +
        "work done on it. Filters: claim_id (those bearing on a node), source_id (those bearing " +
        "on a document), live: true (only those " +
        "still open to work), keeper (curator: those bearing on several nodes or on none; " +
        "steward: those bearing on one node), and q, a search of what requests ask and why by " +
        "meaning and by keyword, which is how to find one that asks for the same thing wherever " +
        `it was filed. Up to ${LIST_REQUESTS_MAX} per call; total says how many match, and ` +
        "offset pages through the rest.",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string" },
          source_id: { type: "string" },
          live: { type: "boolean" },
          keeper: { type: "string", enum: ["curator", "steward"] },
          q: { type: "string", description: "What to look for, in words." },
          limit: { type: "number", description: `At most ${LIST_REQUESTS_MAX}; default 20.` },
          offset: { type: "number" },
        },
      },
    },
    {
      name: "revise_request",
      description:
        "Sharpen a request you keep: reword what it asks, why, or what would satisfy it, or put " +
        "it to a party. Keep its sense; a different ask is a different request. budget_usd sets " +
        "what doing it should cost: the full work is priced at it and opens for funding again, " +
        "so when work came back short, set it to what the rest would take.",
      input_schema: {
        type: "object" as const,
        properties: {
          request_id: { type: "string" },
          ask: { type: "string" },
          why: { type: "string" },
          satisfied_by: { type: "string" },
          who_could: { type: "string" },
          addressed_to: {
            type: "string",
            description:
              "A party's name. It replaces the whole address, with addressee_account_id or addressee_identifier if given; an empty string " +
              "withdraws it and opens the request to anyone.",
          },
          addressee_account_id: { type: "string", description: "The account or organization on Minerval it is put to." },
          addressee_identifier: { type: "string", description: "orcid:, ror:, domain: or doi: for a party not on Minerval." },
          budget_usd: { type: "number" },
        },
        required: ["request_id"],
      },
    },
    {
      name: "close_request",
      description:
        "Close a request you keep. met: the work returned meets it. declined: it asks for a " +
        "particular result, or could be met only by intrusion. moot: it no longer bears on " +
        "anything, or duplicates another (name it). The note says why, and is shown with it.",
      input_schema: {
        type: "object" as const,
        properties: {
          request_id: { type: "string" },
          state: { type: "string", enum: ["met", "declined", "moot"] },
          note: { type: "string" },
        },
        required: ["request_id", "state", "note"],
      },
    },
    {
      name: "get_source_context",
      description:
        "What the graph records about one document across all its uses: lineage (the documents " +
        "it draws on and that draw on it, by relation and fidelity, and where a use departs from " +
        "what it says), prominence (republished copies; the claims whose map it is in and where " +
        "it stands in them; what the Stewards found reading it), reviews (reviews of it for its " +
        "own sake, with the request each was asked in and how much of it each covered, " +
        "examinations commissioned for a claim, and the requests bearing on it), and a dated " +
        "history. The figures are inputs to judgment, not a score: read them when deciding " +
        "whether a document deserves a review of its own, and before asking for one. By " +
        "source_id, or url for a document the graph may hold.",
      input_schema: {
        type: "object" as const,
        properties: {
          source_id: { type: "string" },
          url: { type: "string" },
        },
      },
    },
  ];
  if (role === "curator") {
    tools.push({
      name: "list_documents_for_review",
      description:
        "The documents the graph rests on, with the figures a reader would weigh in deciding " +
        "whether one deserves a review for its own sake: how many documents draw on it and how " +
        "many of those uses depart from what it says, its republished copies, the claims whose " +
        "map it is in, its readings and whether they differ, how long its stored text is, the " +
        "reviews it has had, and any live request bearing on it. order chooses which figure to " +
        "sort by (drawn_on, divergent_uses, copies, claims, readings); each is a different reason " +
        "a document may matter, and none decides it. unreviewed: true leaves out documents " +
        "already reviewed. This lists; it files nothing. Read a document's context " +
        "(get_source_context) before asking for its review with file_request.",
      input_schema: {
        type: "object" as const,
        properties: {
          order: { type: "string", enum: [...DOCUMENT_REVIEW_ORDERS] },
          unreviewed: { type: "boolean" },
          limit: { type: "number", description: "At most 50; default 20." },
          offset: { type: "number" },
        },
      },
    });
    tools.push({
      name: "set_request_targets",
      description:
        "Set what a request bears on, as the graph comes to hold it. A request that comes to bear " +
        "on one node alone passes to that node's Steward; you keep the others.",
      input_schema: {
        type: "object" as const,
        properties: {
          request_id: { type: "string" },
          claim_ids: { type: "array", items: { type: "string" } },
          source_urls: { type: "array", items: { type: "string" } },
        },
        required: ["request_id", "claim_ids"],
      },
    });
  }
  return tools;
}

export function getChangeKindToolDefinition(): Tool {
  return {
    name: "change_node_kind",
    description:
      "Correct a node created as the wrong kind (§II.1, §II.5), keeping its identity: a question that " +
      "asks whether X is so becomes the claim X, one that asks for a value becomes the quantity, " +
      "a claim that names a value becomes the quantity. The old kind's verdict, estimate or " +
      "standing is retired to history, instance stances are mapped, and the node's Steward is " +
      "asked to re-judge. A quantity needs its definition. Logged; reversible with " +
      "reverse_reconciliation (the result carries the event_id).",
    input_schema: {
      type: "object" as const,
      properties: {
        claim_id: { type: "string" },
        to: { type: "string", enum: [...TEXT_NODE_KINDS] },
        definition: {
          type: "object",
          properties: DEFINITION_PROPERTIES,
          required: ["measures", "unit"],
        },
        reasoning: { type: "string" },
      },
      required: ["claim_id", "to", "reasoning"],
    },
  };
}

/** Every name this module executes. */
export const KIND_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...getQuantityToolDefinitions().map((t) => t.name),
  ...getQuestionToolDefinitions().map((t) => t.name),
  ...getRequestToolDefinitions("curator").map((t) => t.name),
  getChangeKindToolDefinition().name,
]);

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ok(message: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ success: true, message, ...extra });
}
function refuse(message: string): string {
  return JSON.stringify({ success: false, message });
}
function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
function optStr(v: unknown): string | undefined {
  const s = str(v);
  return s || undefined;
}
/** A 0..1 score clamped into range, or null when absent or not a number. */
function unitOrNull(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
}
function ids(v: unknown): string[] {
  return Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))] : [];
}
function zodMessage(err: ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ");
}

/** Bounce a text that links a node which does not exist (as update_claim_assessment does). */
async function unknownLinks(...texts: string[]): Promise<string[]> {
  const linked = [...new Set(texts.flatMap((t) => parseClaimLinks(t).map((l) => l.claimId)))];
  if (linked.length === 0) return [];
  const found = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = ANY($1::uuid[])`, [linked]);
  const have = new Set(found.map((r) => r.id));
  return linked.filter((id) => !have.has(id));
}

async function nodeKind(claimId: string): Promise<NodeKind | null> {
  if (!UUID_RE.test(claimId)) return null;
  const [row] = await rawQuery<{ kind: NodeKind }>(`SELECT kind FROM claims WHERE id = $1 AND state = 'active'`, [claimId]);
  return row?.kind ?? null;
}

/**
 * Mint a node of any kind as a dependency of `parentId`, embedded and
 * onboarded like a new subclaim. Returns its id. The definition of a new
 * quantity is validated before anything is written.
 */
async function mintNode(input: {
  text: string;
  kind: NodeKind;
  definition?: unknown;
  importance?: number;
  parentId: string;
  createdBy: string;
}): Promise<string> {
  const definition: QuantityDefinitionInput | null =
    input.kind === "quantity" ? quantityDefinitionSchema.parse(input.definition ?? undefined) : null;
  let embedding: number[] | undefined;
  try {
    embedding = await generateEmbedding(input.text);
  } catch {
    // Continue without an embedding, as subclaim creation does.
  }
  const [parent] = await rawQuery<{ claim_type: string; domains: string[] }>(
    `SELECT claim_type, domains FROM claims WHERE id = $1`,
    [input.parentId]
  );
  const { stewardEnqueueMinImportance, pipelineEpoch } = loadConfig();
  const importance = input.importance === undefined ? undefined : Math.min(1, Math.max(0, input.importance));
  const gated = stewardEnqueueMinImportance > 0 && (importance ?? 0.5) < stewardEnqueueMinImportance;
  const id = await withTransaction(async (tx) => {
    const [created] = await tx.db
      .insert(claims)
      .values({
        text: input.text,
        kind: input.kind,
        claimType: (parent?.claim_type ?? "empirical_derived") as "empirical_derived",
        embedding: embedding ?? undefined,
        ...(importance !== undefined ? { importance } : {}),
        ...(gated ? { stewardState: "deferred" } : {}),
        ...(parent?.domains?.length ? { domains: parent.domains, domainsSource: "inherited" } : {}),
        pipelineEpoch,
        createdBy: input.createdBy,
        // The node is the minting run's (src/labels.ts), not its parent's.
        sensitivityLabel: currentLabel(),
      })
      .returning({ id: claims.id });
    if (definition) {
      await tx.query(
        `INSERT INTO quantity_definitions (claim_id, measures, population, conditions, unit, created_by, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          created!.id,
          definition.measures,
          definition.population ?? null,
          definition.conditions ?? null,
          JSON.stringify(definition.unit),
          input.createdBy,
          currentLabel(),
        ]
      );
    }
    return created!.id;
  });
  if (!gated) await enqueueClaimPipeline({ claimId: id, jobId: "steward" });
  return id;
}

/** An existing node by id, or a new one minted from new_text. */
async function existingOrNew(
  input: Record<string, unknown>,
  idField: string,
  defaultKind: NodeKind,
  parentId: string,
  createdBy: string
): Promise<{ id: string; created: boolean } | { error: string }> {
  const existing = str(input[idField]);
  if (existing) {
    if (!(await nodeKind(existing))) {
      // A merged node names its survivor (#884).
      return { error: (await mergedAliasRefusal(existing))?.message ?? `No active node ${existing}.` };
    }
    return { id: existing, created: false };
  }
  const text = str(input.new_text);
  if (!text) return { error: `Pass ${idField} for an existing node, or new_text for a new one.` };
  const kindRaw = str(input.new_kind) || defaultKind;
  if (!(TEXT_NODE_KINDS as readonly string[]).includes(kindRaw)) return { error: `Unknown kind "${kindRaw}".` };
  const importance = typeof input.importance === "number" ? input.importance : undefined;
  const id = await mintNode({
    text,
    kind: kindRaw as NodeKind,
    definition: input.new_definition,
    importance,
    parentId,
    createdBy,
  });
  return { id, created: true };
}

async function sourceFor(
  input: Record<string, unknown>
): Promise<{ id: string; kind: SourceKindOutcome | Record<string, never> } | { error: string }> {
  const url = str(input.url);
  // An http(s) URL, or the address of a reading kept from a connection.
  const addressProblem = await sourceAddressProblem(url, "url must be the http(s) URL of the source you read.");
  if (addressProblem) return { error: addressProblem };
  const kindRefusal = sourceKindRefusal(input.source_kind);
  if (kindRefusal) return { error: kindRefusal };
  const source = await getOrCreateSource({ url, title: optStr(input.title) });
  // What kind of document it is, where the agent said; the result reports it back.
  return { id: source.id, kind: await applyStatedSourceKind(source.id, input.source_kind) };
}

/**
 * Record an instance on a question or a quantity. It is reviewed when the
 * node's own Steward records it; otherwise it is live but marked as not yet
 * reviewed, and the node's Steward is sent a note (instance-review-service.ts).
 */
async function insertInstance(input: {
  claimId: string;
  sourceId: string;
  verbatimText: string;
  stance: string;
  fields: Record<string, unknown>;
  createdBy: string;
  kind: "question" | "quantity";
}): Promise<string> {
  const review = reviewOnRecord(input.claimId);
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO claim_instances
       (claim_id, source_id, verbatim_text, stance, speaker, publication, source_date, created_by,
        sensitivity_label, reviewed_at, reviewed_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [
      input.claimId,
      input.sourceId,
      input.verbatimText,
      input.stance,
      optStr(input.fields.speaker) ?? null,
      optStr(input.fields.publication) ?? null,
      optStr(input.fields.source_date) ?? null,
      input.createdBy,
      currentLabel(),
      review.reviewedAt,
      review.reviewedBy,
    ]
  );
  if (!review.reviewedAt) {
    const [source] = await rawQuery<{ title: string | null; url: string | null }>(
      `SELECT title, url FROM sources WHERE id = $1`,
      [input.sourceId]
    );
    await noteInstanceRecorded({
      nodeId: input.claimId,
      instanceId: row!.id,
      kind: input.kind,
      sourceTitle: source?.title ?? null,
      sourceUrl: source?.url ?? null,
      passage: input.verbatimText,
      stance: input.stance,
      recordedBy: input.createdBy,
    });
  }
  return row!.id;
}

/** Whether this run may keep (revise, close) a request. */
async function mayKeep(requestId: string, ctx: KindToolContext): Promise<string | null> {
  const [req] = await rawQuery<{ keeper_kind: string; keeper_claim_id: string | null }>(
    `SELECT keeper_kind, keeper_claim_id FROM requests WHERE id = $1`,
    [requestId]
  );
  if (!req) return `Request ${requestId} not found.`;
  if (ctx.role === "curator") {
    return req.keeper_kind === "curator" ? null : "That request is kept by the Steward of the node it bears on.";
  }
  if (ctx.role !== "claim_steward" && ctx.role !== "question_steward" && ctx.role !== "artifact_steward") {
    return "Only a request's keeper revises or closes it.";
  }
  if (req.keeper_kind === "steward" && req.keeper_claim_id === ctx.claimId) return null;
  return req.keeper_kind === "curator"
    ? "That request bears on several nodes or on none, so the Curator keeps it."
    : "That request is kept by the Steward of another node.";
}

export async function executeKindTool(
  name: string,
  input: Record<string, unknown>,
  ctx: KindToolContext
): Promise<string | null> {
  if (!KIND_TOOL_NAMES.has(name)) return null;
  try {
    // A Steward writes only to its own node (Part VII; #757). Other roles
    // (Curator, Grantmaker, researcher) are bounded by their own toolsets.
    if (STEWARD_ROLES.has(ctx.role)) {
      const notOwn = await ownershipRefusal(name, input);
      if (notOwn) return notOwn;
    }
    // A mirrored quantity's definition is the public graph's, whatever the
    // run's label (services/mirrored-node-service.ts): the one refusal.
    if (name === "set_quantity_definition" && (await mirroredNode(str(input.claim_id)))) {
      return refuse(mirroredRowMessage("the quantity's definition"));
    }
    return await executeKindToolImpl(name, input, ctx);
  } catch (err) {
    if (err instanceof ZodError) return refuse(`Not recorded: ${zodMessage(err)}.`);
    if (err instanceof KindError || err instanceof RequestError) return refuse(err.message);
    const refusal = mirroredRefusalForAgent(err) ?? refusalForCaller(err);
    if (refusal) return refuse(refusal);
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function executeKindToolImpl(
  name: string,
  input: Record<string, unknown>,
  ctx: KindToolContext
): Promise<string> {
  const createdBy = ctx.role;
  const usage = getUsageContext();
  switch (name) {
    // ---- quantities --------------------------------------------------------
    case "set_quantity_definition": {
      const claimId = str(input.claim_id);
      const kind = await nodeKind(claimId);
      if (kind !== "quantity") {
        return refuse(
          kind
            ? `Node ${claimId} is a ${kind}. Whether it should be a quantity is the Curator's call: escalate_to_curator.`
            : `No active node ${claimId}.`
        );
      }
      await defineQuantity({
        claimId,
        definition: {
          measures: str(input.measures),
          population: optStr(input.population) ?? null,
          conditions: optStr(input.conditions) ?? null,
          unit: input.unit as QuantityDefinitionInput["unit"],
        },
        createdBy,
      });
      return ok(`Definition recorded for quantity ${claimId}.`);
    }

    case "record_estimate": {
      const quantityId = str(input.quantity_id);
      const kind = await nodeKind(quantityId);
      if (kind !== "quantity") {
        return refuse(
          kind
            ? `Node ${quantityId} is a ${kind}, not a quantity. A figure belongs on the quantity it is a value of: find it with match_claim.`
            : `No active node ${quantityId}.`
        );
      }
      const argumentId = optStr(input.argument_id) ?? null;
      let instanceId = optStr(input.instance_id);
      let sourceKind: SourceKindOutcome | Record<string, never> = {};
      if (!instanceId) {
        const source = await sourceFor(input);
        if ("error" in source) return refuse(source.error);
        sourceKind = source.kind;
        const verbatim = str(input.verbatim_text);
        if (verbatim.length > 2000) return refuse("verbatim_text must stay under 2000 characters: the passage, not the document.");
        // A quotation with cuts must hold piece by piece against the stored copy.
        const cutProblem = await recordedQuoteProblem(source.id, verbatim);
        if (cutProblem) return refuse(cutProblem);
        instanceId = await insertInstance({
          claimId: quantityId,
          sourceId: source.id,
          verbatimText: verbatim,
          stance: "states",
          fields: input,
          createdBy,
          kind: "quantity",
        });
      }
      await setStatedEstimate({ instanceId, stated: input.stated as never, argumentId });
      return ok(`Recorded the figure as an instance of quantity ${quantityId}.`, { instance_id: instanceId, ...sourceKind });
    }

    case "update_quantity_estimate": {
      const claimId = str(input.claim_id);
      const assessment = str(input.assessment);
      const work = str(input.work);
      if (!assessment || !work) return refuse("An estimate records both the reader-facing assessment and the work.");
      const unknown = await unknownLinks(assessment, work);
      if (unknown.length > 0) {
        return refuse(`These linked nodes do not exist: ${unknown.join(", ")}. Link only real nodes, or name them in plain text.`);
      }
      const { id } = await recordEstimate({
        claimId,
        estimate: input.estimate as never,
        summary: assessment,
        work,
        marginalYield: unitOrNull(input.marginal_yield),
        model: ctx.model ?? null,
        fundedByJobId: usage.jobId ?? null,
        trigger: ctx.trigger ?? "steward_reassessment",
        triggerContext: ctx.context?.trim() ? ctx.context : null,
      });
      // A fresh estimate makes every named argument's evaluation due, as a
      // fresh verdict does on a claim.
      const evals = await getEvaluationStateForClaim(claimId);
      const due = evals.filter((e) => e.content === null || e.stale).map((e) => `"${e.argument_name}"`);
      return ok(
        `Estimate recorded for quantity ${claimId}.` +
          (due.length
            ? ` These arguments' evaluations are missing or predate it: ${due.join(", ")}. Evaluate each with evaluate_argument, or re-record it unchanged to confirm it holds.`
            : ""),
        { estimate_id: id }
      );
    }

    case "record_quantity_reading": {
      const source = await sourceFor(input);
      if ("error" in source) return refuse(source.error);
      const { id } = await addReading({
        claimId: str(input.claim_id),
        sourceId: source.id,
        measured: str(input.measured),
        figure: str(input.figure),
        bearing: str(input.bearing),
        bearingClaimId: optStr(input.bearing_claim_id) ?? null,
        createdBy,
      });
      return ok("Reading recorded in the quantity's provenance.", { reading_id: id, ...source.kind });
    }

    case "set_argument_shows": {
      await setArgumentShows({ argumentId: str(input.argument_id), shows: input.shows as never });
      return ok("Recorded what the argument shows about the value.");
    }

    case "record_cut": {
      const claimId = str(input.claim_id);
      if (ctx.role === "claim_steward" && ctx.claimId && claimId !== ctx.claimId) {
        return refuse("Record a cut only for the claim you steward.");
      }
      await recordCut({
        claimId,
        quantityId: str(input.quantity_id),
        direction: str(input.direction) as "above" | "below",
        value: Number(input.value),
        createdBy,
      });
      return ok(`Recorded that claim ${claimId} cuts quantity ${str(input.quantity_id)}.`);
    }

    // ---- questions ---------------------------------------------------------
    case "add_presupposition": {
      const questionId = str(input.question_id);
      if ((await nodeKind(questionId)) !== "question") return refuse(`Node ${questionId} is not an active question.`);
      const node = await existingOrNew(input, "claim_id", "claim", questionId, createdBy);
      if ("error" in node) return refuse(node.error);
      await withTransaction(async (tx) => {
        await lockNodeKind(tx, questionId);
        await insertRelationshipEdge(
          { parentId: questionId, childId: node.id, relationType: "assumes", reasoning: str(input.reasoning), createdBy },
          tx
        );
      });
      return ok(`Presupposition ${node.id} attached${node.created ? " (new)" : ""}.`, { claim_id: node.id });
    }

    case "add_subquestion": {
      const questionId = str(input.question_id);
      if ((await nodeKind(questionId)) !== "question") return refuse(`Node ${questionId} is not an active question.`);
      const node = await existingOrNew({ ...input, new_kind: "question" }, "subquestion_id", "question", questionId, createdBy);
      if ("error" in node) return refuse(node.error);
      await addSubquestion({ questionId, subquestionId: node.id, reasoning: str(input.reasoning), createdBy });
      return ok(`Subquestion ${node.id} attached${node.created ? " (new)" : ""}.`, { subquestion_id: node.id });
    }

    case "add_answer": {
      const questionId = str(input.question_id);
      if ((await nodeKind(questionId)) !== "question") return refuse(`Node ${questionId} is not an active question.`);
      const node = await existingOrNew(input, "answer_id", "claim", questionId, createdBy);
      if ("error" in node) return refuse(node.error);
      await addAnswer({
        questionId,
        answerId: node.id,
        basis: str(input.basis) as never,
        reasoning: str(input.reasoning),
        createdBy,
      });
      return ok(`Answer ${node.id} is in the set${node.created ? " (new)" : ""}.`, { answer_id: node.id });
    }

    case "remove_answer": {
      const questionId = str(input.question_id);
      const answerId = str(input.answer_id);
      const reasoning = str(input.reasoning);
      // The answer set is the question's Steward's to keep (Part VII), and
      // the removal is logged with its reason (§II.9; #741).
      if (ctx.claimId && questionId !== ctx.claimId) {
        return refuse(
          `Question ${questionId} is not the node you steward. Its answer set is its own Steward's to ` +
            `keep: file a request (file_request) or escalate_to_curator.`
        );
      }
      if (!reasoning) return refuse("reasoning is required: say why the node leaves the answer set.");
      const deleted = await rawQuery<{ id: string; answer_basis: string | null; reasoning: string }>(
        `DELETE FROM claim_relationships
          WHERE parent_claim_id = $1 AND child_claim_id = $2 AND relation_type = 'answers'
          RETURNING id, answer_basis, reasoning`,
        [questionId, answerId]
      );
      if (deleted.length === 0) return refuse("That node is not in the question's answer set.");
      const edge = deleted[0]!;
      await rawQuery(
        `INSERT INTO audit_log (claim_id, action, reasoning, created_by, sensitivity_label) VALUES ($1, 'remove_answer', $2, $3, $4)`,
        [
          questionId,
          `Removed ${answerId} from the answer set (basis ${edge.answer_basis ?? "none"}; edge reasoning: ` +
            `"${edge.reasoning}"): ${reasoning}`,
          createdBy,
          currentLabel(),
        ]
      );
      return ok(`Removed ${answerId} from the answer set.`);
    }

    case "set_answer_relation": {
      await setAnswerRelation({
        questionId: str(input.question_id),
        answerA: str(input.answer_a),
        answerB: str(input.answer_b),
        relation: str(input.relation) as never,
        reasoning: optStr(input.reasoning) ?? null,
        createdBy,
      });
      return ok("Recorded how the two answers bear on each other.");
    }

    case "update_question_assessment": {
      const claimId = str(input.claim_id);
      const assessment = str(input.assessment);
      const trace = str(input.reasoning_trace);
      if (!assessment || !trace) return refuse("An assessment records both the reader-facing text and the reasoning_trace.");
      const unknown = await unknownLinks(assessment, trace);
      if (unknown.length > 0) {
        return refuse(`These linked nodes do not exist: ${unknown.join(", ")}. Link only real nodes, or name them in plain text.`);
      }
      const { id } = await recordQuestionAssessment({
        claimId,
        standing: str(input.standing).toLowerCase() as never,
        favoredClaimIds: ids(input.favored_answer_ids),
        summary: assessment,
        reasoningTrace: trace,
        incomplete: optStr(input.incomplete) ?? null,
        confidence: unitOrNull(input.confidence),
        marginalYield: unitOrNull(input.marginal_yield),
        model: ctx.model ?? null,
        fundedByJobId: usage.jobId ?? null,
        trigger: ctx.trigger ?? "steward_reassessment",
        triggerContext: ctx.context?.trim() ? ctx.context : null,
      });
      return ok(`Assessment recorded for question ${claimId}: ${str(input.standing)}.`, { assessment_id: id });
    }

    case "record_question_instance": {
      const questionId = str(input.question_id);
      if ((await nodeKind(questionId)) !== "question") return refuse(`Node ${questionId} is not an active question.`);
      const role = str(input.role) as "asks" | "answers";
      if (role !== "asks" && role !== "answers") return refuse('role must be "asks" or "answers".');
      const answerId = optStr(input.answer_id) ?? null;
      let instanceId = optStr(input.instance_id);
      // Checked before anything is written: setQuestionInstance enforces the
      // answer set too, but only after a new instance row is inserted, which
      // a refusal there would leave behind; and it reclassifies whatever
      // instance it is given, on whichever question that instance is.
      if (instanceId) {
        const [inst] = await rawQuery<{ claim_id: string }>(
          `SELECT claim_id FROM claim_instances WHERE id = $1`,
          [instanceId]
        );
        if (!inst) return refuse(`Instance ${instanceId} not found.`);
        if (inst.claim_id !== questionId) {
          return refuse(`Instance ${instanceId} is not an instance of question ${questionId}.`);
        }
        // Reclassifying a recorded instance is curating the question's
        // instance set, its Steward's alone; recording one is anyone's.
        const notSteward = instanceSetRefusal(questionId, `Instance ${instanceId}`);
        if (notSteward) return notSteward;
      }
      if (answerId) {
        if (role === "asks") return refuse("A source that asks the question matches no answer: omit answer_id.");
        const [inSet] = await rawQuery<{ child_claim_id: string }>(
          `SELECT child_claim_id FROM claim_relationships
            WHERE parent_claim_id = $1 AND child_claim_id = $2 AND relation_type = 'answers'`,
          [questionId, answerId]
        );
        if (!inSet) {
          return refuse(
            `Node ${answerId} is not in the answer set of question ${questionId}. Name the answer node the ` +
              `source's answer matches; if none does, record the instance without answer_id.`
          );
        }
      }
      let sourceKind: SourceKindOutcome | Record<string, never> = {};
      if (!instanceId) {
        const source = await sourceFor(input);
        if ("error" in source) return refuse(source.error);
        sourceKind = source.kind;
        const verbatim = str(input.verbatim_text);
        if (verbatim.length > 2000) return refuse("verbatim_text must stay under 2000 characters: the passage, not the document.");
        // A quotation with cuts must hold piece by piece against the stored copy.
        const cutProblem = await recordedQuoteProblem(source.id, verbatim);
        if (cutProblem) return refuse(cutProblem);
        instanceId = await insertInstance({
          claimId: questionId,
          sourceId: source.id,
          verbatimText: verbatim,
          stance: role,
          fields: input,
          // Who recorded it: the Steward's role, or the agent that read the source.
          createdBy: STEWARD_ROLES.has(ctx.role) ? createdBy : instanceRecorder(),
          kind: "question",
        });
      } else {
        // Reclassifying an instance is the Steward's review of it (§VII.4).
        await markClaimInstancesReviewed([instanceId]);
      }
      await setQuestionInstance({ instanceId, role, answerClaimId: answerId });
      return ok(`Recorded the source as one that ${role === "asks" ? "asks" : "answers"} the question.`, {
        instance_id: instanceId,
        ...sourceKind,
      });
    }

    // ---- requests ----------------------------------------------------------
    case "file_request": {
      const sourceIds: string[] = [];
      for (const id of ids(input.source_ids)) {
        if (!UUID_RE.test(id)) return refuse(`source_id "${id}" is not a source id.`);
        const [known] = await rawQuery<{ id: string }>(`SELECT id FROM sources WHERE id = $1`, [id]);
        if (!known) return refuse(`No source ${id} exists. Take source ids from a provenance map or get_source_context.`);
        sourceIds.push(id);
      }
      for (const url of ids(input.source_urls)) {
        const source = await sourceFor({ url });
        if ("error" in source) return refuse(source.error);
        if (!sourceIds.includes(source.id)) sourceIds.push(source.id);
      }
      const claimIds = ids(input.claim_ids);
      // Asked first, so a duplicate is visible before it is filed.
      const open = [
        ...(await Promise.all(claimIds.map((c) => listRequests({ claimId: c, live: true, limit: 20 })))).flatMap((r) => r.items),
        ...(await Promise.all(sourceIds.map((sid) => listRequests({ sourceId: sid, live: true, limit: 20 })))).flatMap((r) => r.items),
      ];
      const { id, matching } = await fileRequest({
        ask: str(input.ask),
        why: str(input.why),
        satisfiedBy: str(input.satisfied_by),
        whoCould: optStr(input.who_could) ?? null,
        addressedTo: optStr(input.addressed_to) ?? null,
        addressee: {
          accountId: optStr(input.addressee_account_id) ?? null,
          identifier: optStr(input.addressee_identifier) ?? null,
        },
        bearsOnText: optStr(input.bears_on_text) ?? null,
        claimIds,
        sourceIds,
        budgetUsd: input.budget_usd === undefined ? null : Number(input.budget_usd),
        filer: { kind: "admin", agent: ctx.role, runId: usage.runId ?? null },
      });
      const others = [...new Map(open.map((r) => [r.id, r])).values()];
      // Closing is the keeper's (close_request); the researcher has no such
      // tool, so it is asked to name the duplicate for the keeper (#746).
      const duplicateNote =
        ctx.role === "researcher"
          ? ` Other open requests already bear on these nodes or documents; if one asks for the same thing, name it in your report, and this request's keeper decides whether to close one of them.`
          : ` Other open requests already bear on these nodes or documents; if one asks for the same thing, close this one as moot and name it.`;
      const review =
        claimIds.length === 0 && sourceIds.length === 1
          ? " It bears on one document alone, so whoever takes it up reviews the document, and what they examine and find goes on its page."
          : "";
      return ok(
        `Request ${id} filed.` + review + (others.length ? duplicateNote : "") + matchingNote(matching),
        {
          request_id: id,
          ...(others.length ? { open_requests: others.map((r) => ({ id: r.id, ask: r.ask })) } : {}),
          ...(matching?.ran ? { matched_with: matching.matches.map((m) => ({ kind: m.kind, id: m.id, name: m.name })) } : {}),
        }
      );
    }

    case "list_requests": {
      const claimId = optStr(input.claim_id);
      const limit = Math.min(LIST_REQUESTS_MAX, Math.max(1, Number(input.limit) || 20));
      const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
      const keeper = input.keeper === "curator" || input.keeper === "steward" ? input.keeper : undefined;
      const sourceId = optStr(input.source_id);
      if (sourceId && !UUID_RE.test(sourceId)) return refuse(`source_id "${sourceId}" is not a source id.`);
      const { items, total } = await listRequests({
        claimId,
        sourceId,
        live: input.live === true,
        keeper,
        q: optStr(input.q),
        limit,
        offset,
      });
      return JSON.stringify({
        success: true,
        total,
        offset,
        ...(offset + items.length < total ? { next_offset: offset + items.length } : {}),
        requests: items.map((r) => ({
          id: r.id,
          ask: r.ask,
          why: r.why,
          satisfied_by: r.satisfied_by,
          state: r.state,
          state_note: r.state_note,
          keeper: r.keeper,
          filed_by: r.filed_by,
          bears_on: r.bears_on,
          bears_on_text: r.bears_on_text,
          // Without funded_by: the agents that judge a request see the work,
          // never whether it was paid for (the public page discloses that).
          work: r.work.map(({ funded_by: _funded, ...w }) => w),
        })),
      });
    }

    case "get_source_context": {
      let sourceId = str(input.source_id);
      if (!sourceId && str(input.url)) {
        const [row] = await rawQuery<{ id: string }>(
          `SELECT id FROM sources WHERE url = $1${oneSourceForAddressSql() || " ORDER BY retrieved_at LIMIT 1"}`,
          [str(input.url)]
        );
        if (!row) return refuse(`The graph holds no source at ${str(input.url)}.`);
        sourceId = row.id;
      }
      if (!UUID_RE.test(sourceId)) return refuse("Name the document: source_id, or url.");
      const context = await getSourceContext(sourceId);
      if (!context) return refuse(`No source ${sourceId} exists.`);
      const HISTORY = 30;
      return JSON.stringify({
        success: true,
        source_id: sourceId,
        ...context,
        history: context.history.slice(0, HISTORY),
        ...(context.history.length > HISTORY ? { history_total: context.history.length } : {}),
      });
    }

    case "list_documents_for_review": {
      if (ctx.role !== "curator") return refuse("Only the Curator lists documents for review.");
      const order = (DOCUMENT_REVIEW_ORDERS as readonly string[]).includes(str(input.order))
        ? (str(input.order) as DocumentReviewOrder)
        : "drawn_on";
      const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
      const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
      const { documents } = await listDocumentsForReview({ order, unreviewed: input.unreviewed === true, limit, offset });
      return JSON.stringify({
        success: true,
        order,
        offset,
        ...(documents.length === limit ? { next_offset: offset + limit } : {}),
        documents,
      });
    }

    case "revise_request": {
      // A request filed at a label below is that label's row. Its keeper
      // here keeps this label's take-up of it (request-adoption-service.ts).
      const denied = await mayKeep(str(input.request_id), ctx);
      if (denied) return refuse(denied);
      const rewords = ["ask", "why", "satisfied_by", "who_could", "addressed_to", "addressee_account_id", "addressee_identifier"].some(
        (k) => input[k] !== undefined
      );
      if (!rewords && input.budget_usd === undefined) return refuse("Nothing to revise.");
      const { id: requestId, note: takenUp } = await requestToActOn(str(input.request_id), {
        kind: "admin",
        agent: ctx.role,
        runId: usage.runId ?? null,
      });
      if (rewords) {
        await reviseRequest({
          requestId,
          ask: input.ask === undefined ? undefined : str(input.ask),
          why: input.why === undefined ? undefined : str(input.why),
          satisfiedBy: input.satisfied_by === undefined ? undefined : str(input.satisfied_by),
          whoCould: input.who_could === undefined ? undefined : str(input.who_could),
          addressedTo: input.addressed_to === undefined ? undefined : str(input.addressed_to),
          addressee: {
            accountId: optStr(input.addressee_account_id) ?? null,
            identifier: optStr(input.addressee_identifier) ?? null,
          },
        });
      }
      if (input.budget_usd !== undefined) {
        await setRequestBudget({ requestId, budgetUsd: Number(input.budget_usd) });
      }
      return ok(`Request ${requestId} revised.${takenUp ? ` ${takenUp}` : ""}`, takenUp ? { request_id: requestId } : {});
    }

    case "close_request": {
      const denied = await mayKeep(str(input.request_id), ctx);
      if (denied) return refuse(denied);
      const state = str(input.state);
      if (!["met", "declined", "moot"].includes(state)) return refuse("state must be met, declined, or moot.");
      if (!str(input.note).trim() && state !== "met") return refuse(`A request ${state} says why.`);
      // As for revise_request: what is closed is this label's own request.
      const { id: requestId, note: takenUp } = await requestToActOn(str(input.request_id), {
        kind: "admin",
        agent: ctx.role,
        runId: usage.runId ?? null,
      });
      await setRequestState({ requestId, state: state as never, note: str(input.note) });
      return ok(`Request ${requestId} closed as ${state}.${takenUp ? ` ${takenUp}` : ""}`, takenUp ? { request_id: requestId } : {});
    }

    case "set_request_targets": {
      if (ctx.role !== "curator") return refuse("Only the Curator sets what a request bears on.");
      const sourceIds: string[] = [];
      for (const url of ids(input.source_urls)) {
        const source = await sourceFor({ url });
        if ("error" in source) return refuse(source.error);
        sourceIds.push(source.id);
      }
      const requestId = str(input.request_id);
      const { keeper, keeperClaimId } = await setRequestTargets({
        requestId,
        claimIds: ids(input.claim_ids),
        sourceIds,
      });
      return ok(
        keeper === "steward"
          ? `Request ${requestId} now bears on one node alone and passes to its Steward (${keeperClaimId}).`
          : `Request ${requestId} retargeted; you keep it.`
      );
    }

    // ---- kinds -------------------------------------------------------------
    case "change_node_kind": {
      if (ctx.role !== "curator") return refuse("Changing a node's kind is the Curator's.");
      const claimId = str(input.claim_id);
      const to = str(input.to) as TextNodeKind;
      if (!(TEXT_NODE_KINDS as readonly string[]).includes(to)) return refuse(`Unknown kind "${to}".`);
      const result = await changeNodeKind({
        claimId,
        to,
        definition: (input.definition as QuantityDefinitionInput | undefined) ?? null,
        reasoning: str(input.reasoning),
      });
      if (!result.changed) return refuse(`Node ${claimId} is already a ${to}.`);
      await enqueueSteward({
        claimId,
        trigger: "curator_change",
        context: `The Curator changed this node from a ${result.from} to a ${to}: ${str(input.reasoning)}`,
      });
      return ok(`Node ${claimId} is now a ${to}; its Steward is asked to re-judge it.`, { event_id: result.eventId });
    }
  }
  return `Error: Unknown kind tool: ${name}`;
}

/** What file_request says of the matching run that followed the filing. */
function matchingNote(matching: MatchOutcome | undefined): string {
  if (!matching) return "";
  if (!matching.ran) return ` Not matched: ${matching.reason}`;
  const spent = ` Matching spent ${(matching.spentMicroUsd / 1_000_000).toFixed(2)} USD of this run's budget.`;
  if (matching.matches.length === 0) return ` The matcher found no account or mandate here well placed to supply it.${spent}`;
  return ` Matched with ${matching.matches.map((m) => `${m.name} (${m.kind})`).join(", ")}.${spent}`;
}
