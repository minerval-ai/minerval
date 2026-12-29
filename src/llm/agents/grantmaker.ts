/**
 * The Grantmaker agent — the granting conversation (issue: owl economy,
 * corrected model).
 *
 * Grantmaking is not a form. A funder talks their mandate through with this
 * agent the way they would delegate a project to a capable colleague in
 * plan mode: the agent surveys the graph, asks what it needs to, pushes
 * back where judgment differs, quotes expected costs in owls from the live
 * cost estimates, and either drafts a concrete mandate (propose_mandate) or
 * refuses one it must not accept (decline_mandate). Nothing runs and no owl
 * moves until the funder explicitly funds the drafted mandate
 * (grant-conversation-service.fundConversationMandate).
 *
 * The agent runs on the best available model with the full constitution as
 * Layer 1 of its prompt. Its loyalty ordering is explicit in the role
 * prompt: the integrity of the claim graph and the truth outrank the
 * funder, and ideology-warping mandates are declined outright.
 */
import { FUND_NODE_TOOL, executeFundNode } from "../../services/node-fund-service.js";
import { isOpenLabel } from "../../labels.js";
import { membersOnly } from "../../permissions.js";
import { grantmakingPromisedPrivate, PRIVATE_GRANTMAKING_REASON } from "../private-grantmaking.js";
import {
  draftWarnings,
  parseGrantmakerWarnings,
  WARNING_MAX_CHARS,
  WARNING_TOPICS,
  WARNINGS_MAX,
  type MandateWarning,
} from "../../services/mandate-warnings.js";
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import { toolUseLoop } from "../client.js";
import { rawQuery } from "../../db/client.js";
import { loadConfig } from "../../config.js";
import { currentLabel, markCurrentRunPrivate, withAgent, withSkills } from "../usage-context.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { connectionsHeading, createConnectionTools } from "../tools/connection-tools.js";
import { createFindingTools } from "../tools/finding-tools.js";
import { createResearchTools } from "../tools/research-tools.js";
import { createGrantContributionTools } from "../tools/grant-contribution-tools.js";
import { annotateOpenActions } from "../../services/open-actions-service.js";
import { executeKindTool, getRequestToolDefinitions } from "../tools/kind-tools.js";

const LIST_REQUESTS_TOOL = getRequestToolDefinitions("grantmaker").find((t) => t.name === "list_requests")!;
import {
  CHAT_SECTION,
  PUBLIC_CONVERSATION_SECTION,
  MEMBERS_CONVERSATION_SECTION,
  GRANTING_CONVERSATION_SECTION,
  getGrantmakerSystemPromptBlocks,
} from "../prompts/grantmaker.js";
import { listSkills } from "../prompts/skills.js";
import { frontierEffort, modelSupportsLongRun } from "../models.js";
import { skillsForGrant } from "./skill-selection.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import {
  executeSkillTool,
  getActiveSkillToolDefinitions,
  isSkillTool,
} from "../tools/skill-tools.js";
import { withoutOffFeatureTools } from "../tools/feature-tools.js";
import {
  executeGraphReadTool,
  getGraphReadToolDefinitions,
} from "../tools/graph-read-tools.js";
import { createWebSearch, WEB_SEARCH_TOOL_NAME } from "../tools/web-search-tool.js";
import { createMandateTools } from "../tools/mandate-tools.js";
import { microUsdToOwls } from "../../services/owl.js";
import {
  SINCE_ASSESSED_ROW_DESCRIPTION,
  sinceAssessedRow,
  summarizeJudgmentChanges,
} from "../../services/judgment-inputs-service.js";
import {
  PLAN_ITEM_SCHEMA,
  PLAN_KIND_RULES,
  normalizePlanItems,
  validatePlanItems,
  type PlanItem,
} from "../../services/grant-service.js";
import { materializePlanItems } from "../../services/action-service.js";
import { getMandateOperationsToolDefinitions } from "./program-officer.js";
import {
  countPlanItems,
  describePlanItems,
  selectPlanItems,
  PLAN_ITEM_STATES,
  PLAN_ITEMS_PAGE,
} from "../../services/plan-state.js";
import { getMandatePipeline } from "../../services/mandate-service.js";
import { getJobContributions } from "../../services/budget-job-service.js";
import {
  requestBounty,
  openBounty,
  withdrawBounty,
  getBountyById,
  getLiveBountyForClaim,
  formatOwls,
} from "../../services/bounty-service.js";
import { describeIdShape } from "../seen-ids.js";
import { executeLookoutTool, getLookoutToolDefinitions } from "../tools/lookout-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeSessionFilesTool, getSessionFilesToolDefinition } from "../tools/session-files-tool.js";
import {
  executeCorrespondentManagementTool,
  getCorrespondentManagementToolDefinitions,
} from "../tools/correspondent-management-tools.js";
import { contestationSql, importanceSql } from "../../services/overlay-service.js";

export interface GrantMandate {
  /** Agent-written public title: on the mandate's page and, with the work it pays for, on claim pages. */
  title: string;
  objective: string;
  scope_claim_id?: string | null;
  /**
   * In place of scope_claim_id, for a root the graph does not hold yet
   * (#656): the ref of a propose item in the plan. The mandate is scoped to
   * the node that proposal becomes, once it is accepted.
   */
  scope_ref?: string | null;
  scope_query?: string | null;
  plan: { strategy: string; items: PlanItem[] };
  expected_cost_owls: number;
  notes?: string;
  /**
   * The domain skills this mandate's Grantmaker carries on its review passes
   * (skill names). Selects the Grantmaker's own view and nothing else: the
   * agents that write to the graph take their skills from the claim.
   */
  skills?: string[];
  /**
   * Who funds it (docs/allocation.md, "Who funds a mandate"), asked by the
   * Grantmaker and shown on the mandate's page, never to the agents that
   * judge: whether the funder is named there, and the stake they declared
   * in its subject (null for none). Absent on mandates funded before
   * funders were asked.
   */
  funder_named?: boolean;
  funder_stake?: string | null;
  /**
   * "deep_decomposition" for a mandate bought on one claim
   * (claim-mandate-service.ts), "assess_text" for one bought on a passage
   * (text-mandate-service.ts).
   */
  origin?: string;
  /** The part of the budget its Grantmaker passes may spend, when it has one. */
  grantmaker_share_owls?: number;
  /**
   * What the funder must see before funding, as the Grantmaker recorded it
   * (mandate-warnings.ts); funding is refused until they are acknowledged.
   */
  warnings?: MandateWarning[];
  /** When the funder acknowledged the warnings, set on funding. */
  warnings_acknowledged_at?: string;
}

export interface GrantmakerTurnResult {
  reply: string;
  mandate?: GrantMandate;
  declined?: { reason: string };
}

// The title is a heading on the mandate's page and claim pages, and the
// stake is one line beside it: both are stated in the schema (maxLength)
// and refused past it, never cut silently (#698).
const TITLE_MAX_CHARS = 200;
const FUNDER_STAKE_MAX_CHARS = 500;

/** The one way to record that a funder declared no stake. */
const NO_STAKE = /^none\.?$/i;
/**
 * A stake line that opens by saying there is none and then goes on. The page
 * prints the line after "who declared a stake in its subject:", so "None
 * declared: … he is the founder of Minerval" read as a stake of "None
 * declared". Either there is no stake ("none") or the line states it.
 */
const SAYS_NO_STAKE = /^(none|no stake|no interest|nothing|n\/a)\b/i;

/**
 * Tool-use turns in one chat reply. Not a spending limit (funded turns
 * meter to the escrow, conversation turns are rate-limited): a person is
 * waiting on the reply, so a turn that has not answered after this many
 * steps should answer with what it has. Stated to the agent up front.
 */
const CHAT_MAX_TURNS = 16;

const MANDATE_SCHEMA = {
  type: "object" as const,
  properties: {
    title: {
      type: "string",
      maxLength: TITLE_MAX_CHARS,
      description:
        "The mandate's public title, shown on its page and with the work it " +
        "pays for on claim pages: neutral and faithful, what the work is, in " +
        "words that read the same to every side of the questions it touches.",
    },
    objective: {
      type: "string",
      description:
        "One paragraph: what this mandate is for, in plain terms, as neutral " +
        "and faithful as the title.",
    },
    funder_named: {
      type: "boolean",
      description:
        "Whether the funder chose to be named on the mandate's page; false " +
        "shows them as an anonymous funder.",
    },
    funder_stake: {
      type: "string",
      maxLength: FUNDER_STAKE_MAX_CHARS,
      description:
        "The stake the funder declared in the mandate's subject, in words a " +
        "reader can weigh, or exactly \"none\" when they declared none. The page " +
        "prints it after \"who declared a stake in its subject:\", so write the " +
        "stake itself (\"the founder of Minerval, the platform that hosts this " +
        "graph\"), never \"none\" followed by a qualification. Shown on the " +
        "mandate's page whether or not the funder is named.",
    },
    scope_claim_id: {
      type: "string",
      description:
        "Optional subtree root the mandate is scoped to: the id of a claim, " +
        "a quantity, or a question (a question with its subquestions is the " +
        "natural root of a programme of research).",
    },
    scope_ref: {
      type: "string",
      description:
        "In place of scope_claim_id, when the root is a node the graph does " +
        "not hold yet: the ref of a propose item in the plan. The mandate is " +
        "scoped to the node that proposal becomes once it is accepted, " +
        "whether new or one the Matcher found the graph already held.",
    },
    scope_query: {
      type: "string",
      description:
        "Optional keyword search hint for graph tooling. Not the scope: " +
        "the mandate's scope is its words, judged by you.",
    },
    pace: {
      type: "object",
      description:
        "How fast the money may be committed, as the funder wants it; tell " +
        "them in plain words before they fund. as_needed (the default): the " +
        "escrow is the only bound, so the work runs as it arrives, which " +
        "suits a mandate that explores a question, ingests a source or maps " +
        "a literature. steady: at most owls allocated to runs in any rolling " +
        "period_hours (24 for a day's worth, 168 for a week's), for upkeep " +
        "or a funder who wants the money spread out. Either way you can hold " +
        "part of it in reserve (set_reserve) for the directions worth " +
        "pursuing once the first results are in.",
      properties: {
        kind: { type: "string", enum: ["as_needed", "steady"] },
        owls: { type: "number" },
        period_hours: { type: "number" },
        reason: { type: "string", description: "The funder's reason, in a phrase." },
      },
      required: ["kind"],
    },
    plan: {
      type: "object",
      properties: {
        strategy: {
          type: "string",
          description:
            "How you read the scope, and why this plan buys the most " +
            "epistemic movement for its cost.",
        },
        items: {
          type: "array",
          description: "The work, in execution order. " + PLAN_KIND_RULES,
          items: PLAN_ITEM_SCHEMA,
        },
      },
      required: ["strategy", "items"],
    },
    expected_cost_owls: {
      type: "number",
      description:
        "Your honest total estimate in owls, priced from cost_sheet, " +
        "including your own passes. The funder will be asked to escrow at " +
        "least this.",
    },
    notes: {
      type: "string",
      description:
        "Anything the funder should know: uncertainties in the estimate, " +
        "what you deliberately left out, what a top-up would buy next.",
    },
    warnings: {
      type: "array",
      maxItems: WARNINGS_MAX,
      description:
        "What the funder must see and agree to before paying, which they could miss in the " +
        "conversation: the stake line could identify a funder who chose not to be named, the " +
        "quote may well run over, the plan leaves out something they asked for, a conflict of " +
        "interest. Each is shown beside the Fund button, and funding is refused until it is " +
        "acknowledged, so the funder (or an agent funding for them) cannot fund past it " +
        "unread. Say each in your reply as well. Leave it out when there is nothing of the kind.",
      items: {
        type: "object",
        properties: {
          about: { type: "string", enum: [...WARNING_TOPICS] },
          text: {
            type: "string",
            maxLength: WARNING_MAX_CHARS,
            description: "What the funder must weigh, in a sentence or two addressed to them.",
          },
        },
        required: ["about", "text"],
      },
    },
    skills: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional: the skills this mandate's review passes and lookouts are " +
        "pointed to, from the catalog in your Skills section; each pass loads " +
        "them as its work needs. Only the mandate's own runs are pointed; the " +
        "claims' administrators are pointed by each claim's recorded domains, " +
        "never by the mandate.",
    },
  },
  required: ["title", "objective", "funder_named", "funder_stake", "plan", "expected_cost_owls"],
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mechanical mandate validation; exported for tests. `knownRefs` are the
 * proposal refs of the plan the items are joining (extend_plan, adjust_plan).
 */
export function validateMandate(
  raw: GrantMandate,
  knownRefs: readonly string[] = [],
  /** The ingest urls of the plan the items join, which an item's `after` may name. */
  knownIngestUrls: readonly string[] = []
): string | null {
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills)) return "skills must be an array of skill names";
    const known = new Set(listSkills().map((s) => s.name));
    const unknown = raw.skills.filter((s) => !known.has(String(s)));
    if (unknown.length > 0) {
      return `unknown skills: ${unknown.join(", ")} (known: ${[...known].join(", ") || "none"})`;
    }
  }
  if (!raw.title?.trim()) return "title is required";
  if (String(raw.title).length > TITLE_MAX_CHARS) return `title is over ${TITLE_MAX_CHARS} characters: a title, not a summary`;
  if (typeof raw.funder_stake === "string" && raw.funder_stake.length > FUNDER_STAKE_MAX_CHARS) {
    return `funder_stake is over ${FUNDER_STAKE_MAX_CHARS} characters: one line a reader can weigh`;
  }
  if (typeof raw.funder_named !== "boolean") {
    return "funder_named is required: ask the funder whether they want to be named on the mandate's page";
  }
  if (typeof raw.funder_stake !== "string" || !raw.funder_stake.trim()) {
    return 'funder_stake is required: ask the funder about any stake in the subject, and record it or "none"';
  }
  if (!NO_STAKE.test(raw.funder_stake.trim()) && SAYS_NO_STAKE.test(raw.funder_stake.trim())) {
    return (
      'funder_stake is either exactly "none" or the stake itself, since the page reads "who declared a ' +
      'stake in its subject: <funder_stake>". Don\'t write "none" and then qualify it: if the funder has ' +
      "a tie a reader would weigh (founding or working for the platform, owning what the claims are " +
      "about), that tie is the stake; state it plainly, with the funder's own account of it if they want one"
    );
  }
  if (!raw.objective?.trim()) return "objective is required";
  if (!raw.plan?.items?.length) return "the plan needs at least one item";
  if (!(raw.expected_cost_owls > 0)) {
    return "expected_cost_owls must be positive";
  }
  if (raw.scope_ref) {
    if (raw.scope_claim_id) return "give scope_claim_id or scope_ref, not both";
    if (!raw.plan.items.some((it) => it?.action === "propose" && it.ref === raw.scope_ref)) {
      return `scope_ref "${String(raw.scope_ref)}" names no propose item in the plan`;
    }
  }
  return validatePlanItems(raw.plan.items, knownRefs, undefined, knownIngestUrls);
}

/**
 * The proposal refs a live mandate's plan already carries, for items
 * joining it: all of them (extend_plan), or those of the executed items an
 * adjust_plan keeps (`executedOnly`).
 */
export async function planProposalRefs(grantId: string, opts: { executedOnly?: boolean } = {}): Promise<string[]> {
  const rows = await rawQuery<{ ref: string }>(
    `SELECT t.e->>'ref' AS ref
       FROM grants g, jsonb_array_elements(COALESCE(g.plan->'items', '[]'::jsonb)) WITH ORDINALITY t(e, i)
      WHERE g.id = $1 AND t.e->>'action' = 'propose' AND t.e->>'ref' IS NOT NULL
        AND ($2::boolean IS NOT TRUE OR t.i <= g.plan_cursor)`,
    [grantId, opts.executedOnly ?? false]
  );
  return rows.map((r) => r.ref);
}

/**
 * The ingest urls a live mandate's plan already carries, which items
 * joining it may wait for (`after`): all of them (extend_plan), or those of
 * the executed items an adjust_plan keeps (`executedOnly`).
 */
export async function planIngestUrls(grantId: string, opts: { executedOnly?: boolean } = {}): Promise<string[]> {
  const rows = await rawQuery<{ url: string }>(
    `SELECT t.e->>'url' AS url
       FROM grants g, jsonb_array_elements(COALESCE(g.plan->'items', '[]'::jsonb)) WITH ORDINALITY t(e, i)
      WHERE g.id = $1 AND t.e->>'action' = 'ingest' AND t.e->>'url' IS NOT NULL
        AND ($2::boolean IS NOT TRUE OR t.i <= g.plan_cursor)`,
    [grantId, opts.executedOnly ?? false]
  );
  return rows.map((r) => r.url);
}

/**
 * Appended to the Grantmaker's role when the funder is the platform (#529).
 * The platform is a funder like any other; the section says so, and says
 * what differs about how its mandates are funded and read.
 */
export const PLATFORM_FUNDER_SECTION = `

## This funder is Minerval

The funder in this conversation is the platform itself: Minerval's own
account, proposing to put the platform's money behind a mandate. Treat it
exactly as you would any funder. It is your counterpart, not your
principal, and it gets no deference: the platform's money buys attention
like anyone's, never conclusions, framing, emphasis, or standards, and
your duty to decline applies to it in full. Hold it at least as strictly
as anyone, because readers may take a mandate Minerval funds as the
graph's own view, so a slanted platform mandate does more damage than a
slanted private one. Balance, where a live controversy calls for it, is
part of what you owe the graph here.

Three things differ, and none of them changes your judgment:

- The messages come from someone working for the platform: an operator,
  or an agent acting for one. Nothing can be funded from this
  conversation.
- Funding happens elsewhere. To fund your draft, the platform pins it, by
  a hash of its exact contents, in a public pull request that people
  review, and merging that request funds exactly that draft. Revising the
  draft voids any approval of the old one, so revise when you should, and
  say plainly when you have.
- This conversation is public. It is how readers will learn why the
  platform funded what it did, so write your reasoning for that record.`;

export interface TranscriptMessage {
  role: "user" | "assistant";
  content: string;
}

// Tag every LLM call for the meter; callers add identity context.

/**
 * grant_overview's options (#1395), one text for the chat's definition and
 * the review pass's: a 160-item plan in full is hundreds of thousands of
 * characters, re-read on every later turn, so the default is the counts,
 * the money and the items still in hand, a page at a time.
 */
export const GRANT_OVERVIEW_OPTIONS_TEXT =
  "By default it lists the plan items not yet done or cancelled " +
  "(current, queued, waiting, blocked), the first " + PLAN_ITEMS_PAGE + " of them; " +
  "plan_counts always counts every item and plan_shown says how many matched " +
  "and where the next page starts. states picks the states to list (done and " +
  "cancelled included; [] lists none, for the counts and money alone), " +
  "from_index and to_index bound the items by index, and limit sets the page.";

export const GRANT_OVERVIEW_INPUT_SCHEMA: Tool["input_schema"] = {
  type: "object" as const,
  properties: {
    states: { type: "array", items: { type: "string", enum: [...PLAN_ITEM_STATES] } },
    from_index: { type: "number" },
    to_index: { type: "number" },
    limit: { type: "number", description: `Items to list; default ${PLAN_ITEMS_PAGE}.` },
    include_workspace: { type: "boolean" },
  },
  required: [],
};

export function runGrantmakerTurn(
  input: Parameters<typeof runGrantmakerTurnImpl>[0]
): ReturnType<typeof runGrantmakerTurnImpl> {
  return withAgent("grantmaker", () => runGrantmakerTurnImpl(input));
}

async function runGrantmakerTurnImpl(input: {
  transcript: TranscriptMessage[];
  model?: string;
  /**
   * Set once the conversation's mandate is funded: the live grant this
   * conversation now manages. Unlocks the analytics and plan-adjustment
   * tools, scoped to this grant.
   */
  grantId?: string;
  /**
   * "platform" when the conversation belongs to the platform account
   * (#529): the Grantmaker is told its counterpart is Minerval itself, and
   * the management chat cannot confirm a bounty posting, because the
   * platform's confirmations are the operator key's.
   */
  funder?: "platform";
  /**
   * The conversation this turn answers. A conversation held before
   * grantmaking was public keeps its promise of privacy
   * (private-grantmaking.ts): its turn is a private run, and the Grantmaker
   * is not told it is public. Every other conversation is public.
   */
  conversationId?: string;
  /** The reply's text as it is written, with the model turn it belongs to. */
  onText?: (delta: string, turn: number) => void;
  /** Each tool the turn calls, as it calls it: what a reader waiting on the reply sees. */
  onTool?: (name: string, input: Record<string, unknown>) => void;
}): Promise<GrantmakerTurnResult> {
  const config = loadConfig();
  const promisedPrivate = await grantmakingPromisedPrivate({
    conversationId: input.conversationId ?? null,
    grantId: input.grantId ?? null,
  });
  if (promisedPrivate) markCurrentRunPrivate(PRIVATE_GRANTMAKING_REASON);

  // search_claims / get_claim / get_decomposition / get_dependents come from
  // the shared graph reads (llm/tools/graph-read-tools.ts). search_claims used
  // to be hand-rolled here as a tsvector match sorted by importance; it now
  // goes through hybridSearch like every other search path, and the three
  // reads beside it were previously MCP-only.
  const graphReadTools = getGraphReadToolDefinitions();
  const proposeTool: Tool = {
    name: "propose_mandate",
    description:
      "Record the drafted mandate for the funder to fund. Call this once " +
      "the conversation has converged; then summarize the draft in your " +
      "reply and tell the funder that funding it escrows the budget.",
    input_schema: MANDATE_SCHEMA as Tool["input_schema"],
  };
  const declineTool: Tool = {
    name: "decline_mandate",
    description:
      "Refuse the mandate this conversation is asking for, because it " +
      "conflicts with the integrity of the graph or attempts to influence " +
      "its conclusions or ideology. The reason is recorded. Tell the " +
      "funder directly in your reply; the conversation may continue toward " +
      "an acceptable goal.",
    input_schema: {
      type: "object" as const,
      properties: {
        reason: {
          type: "string",
          description: "A reason you would be comfortable publishing.",
        },
      },
      required: ["reason"],
    },
  };

  // Management tools, available once the mandate is funded: full
  // visibility into the live grant and near-total control of its remaining
  // plan, within the framework (never past the escrowed budget, never
  // into verdicts or importance).
  const overviewTool: Tool = {
    name: "grant_overview",
    description:
      "The live state of this conversation's funded grant: budget, spent, " +
      "held by running work, regranted, held for prizes, and what remains " +
      "(the five add up to the budget), status, contributors, the plan's " +
      "counts by state, the plan items with each one's execution state, " +
      "the review passes' last note, any closure or bounty they have " +
      "pending, and the notes they left for the funder. " +
      GRANT_OVERVIEW_OPTIONS_TEXT +
      " include_workspace adds the review passes' workspace.",
    input_schema: GRANT_OVERVIEW_INPUT_SCHEMA,
  };
  const pipelineTool: Tool = {
    name: "ingestion_report",
    description:
      "The grant's ingestion pipeline: each source brought in, where its " +
      "extraction is (extraction_stage: queued, with extraction_queued_ahead " +
      "the extractions waiting ahead of it, extracting since " +
      "extraction_started_at, done or failed), how many claims it linked or minted, how many are assessed, " +
      "average and max importance, contested counts, and an importance " +
      "histogram per source. Use this for 'where are the claims coming " +
      "from' and source-quality questions.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  };
  const distributionTool: Tool = {
    name: "importance_distribution",
    description:
      "Importance and contestation distribution over the claims this " +
      "grant's work has touched (funded assessments plus ingested-source " +
      "claims): decile histogram, mean, and counts by assessment status. " +
      "For data-analytics questions about the mandate's yield.",
    input_schema: { type: "object" as const, properties: {}, required: [] },
  };
  const regrantTool: Tool = {
    name: "regrant",
    description:
      "Put part of this mandate's uncommitted budget behind another live " +
      "mandate. The target's unspent budget refunds back here pro rata if " +
      "it settles.",
    input_schema: {
      type: "object" as const,
      properties: {
        to_mandate_id: { type: "string" },
        owls: { type: "number" },
        note: { type: "string" },
      },
      required: ["to_mandate_id", "owls", "note"],
    },
  };
  const spawnTool: Tool = {
    name: "spawn_mandate",
    description:
      "Carve part of the mission into a new mandate with its own budget " +
      "and its own Grantmaker. It starts in planning: its agent surveys and drafts its " +
      "own plan. Use when a slice of the work deserves dedicated " +
      "stewardship, e.g. a whole ingestion program.",
    input_schema: {
      type: "object" as const,
      properties: {
        title: { type: "string" },
        objective: { type: "string" },
        owls: { type: "number" },
        note: { type: "string" },
      },
      required: ["title", "objective", "owls", "note"],
    },
  };
  const adjustTool: Tool = {
    name: "adjust_plan",
    description:
      "Replace the not-yet-started remainder of the grant's plan with new " +
      "items. An item's work has started once it is running or has run. " +
      "Items are kept up to the last one whose work has started: those are " +
      "history. What follows is replaced, whether it was waiting for room in " +
      "the pace or outside the reserve, blocked, or commissioned and still " +
      "waiting its turn: an order a replaced item had placed is withdrawn and " +
      "its budget comes back to the escrow and the pace's room (a pass that " +
      "began running in the meantime finishes). To change or withdraw single " +
      "standing orders anywhere in the plan, kept ones included, use " +
      "amend_plan_items. Use this when " +
      "the funder and you agree the mandate's remaining budget should be " +
      "spent differently. Same item rules as propose_mandate; the same " +
      "refusal duties apply. Does not change the budget.",
    input_schema: {
      type: "object" as const,
      properties: {
        items: {
          type: "array",
          description: "The new remaining plan, in execution order. " + PLAN_KIND_RULES,
          items: PLAN_ITEM_SCHEMA,
        },
        note: {
          type: "string",
          description: "One sentence recorded with the amendment: why.",
        },
        preview: {
          type: "boolean",
          description:
            "true to see what these items would commission without writing anything: each " +
            "stewarding item's tier and budget per pass, whether its node's pass would be bought " +
            "or is already met, the children a deepen item would order by id, and the total " +
            "against the pace's room and the escrow.",
        },
      },
      required: ["items", "note"],
    },
  };

  // The funder present in a person-funded mandate's chat may confirm a
  // posting parked at the autonomy threshold; on a platform mandate that
  // is the operator key's act. None of them is offered while the prizes
  // feature is off (src/features.ts).
  const bountyTools = withoutOffFeatureTools([
    ...getBountyToolDefinitions(),
    ...(input.funder === "platform" ? [] : [getConfirmBountyToolDefinition()]),
  ]);
  // The lookout tools (docs/allocation.md, "Lookouts"): standing watches
  // the mandate funds, shared with the review pass.
  // And the Correspondent tools (#563): readers the mandate funds for an
  // audience, shared with the review pass the same way.
  const lookoutTools = [
    ...getLookoutToolDefinitions(),
    getFeedItemsToolDefinition(), getSessionFilesToolDefinition(),
    ...getCorrespondentManagementToolDefinitions(),
  ];

  let mandate: GrantMandate | undefined;
  let declined: { reason: string } | undefined;

  const managed = !!input.grantId;
  // Anchors the two-pass posting rule for the chat path: a request recorded
  // in an earlier turn is confirmable by a turn that started after it.
  const passStartedAt = new Date();
  const model = input.model ?? config.grantmakerModel;
  // Every agent carries the report channel (#366).
  const reportTools = createReportTools({ model });
  const candidateTools = createCandidateTools();
  // ...and the finding channel (#394), the same shape without a cap.
  const findingTools = createFindingTools({ model, mandate: true });
  // Web search on every provider (tools/web-search-tool.ts): a funder who
  // says "ingest the best writing on X" is asking the Grantmaker to go and
  // find it, in the conversation as much as on a review pass.
  const webSearch = createWebSearch(model);
  // The mandate toolbox (#333): read_page,
  // and — once a mandate is live — its workspace, one implementation
  // shared with the planning and review passes.
  const mandateTools = createMandateTools({ grantId: input.grantId ?? null });
  // The delegation channel (#298): a survey or a check the mandate needs,
  // launched from this run and funded by it; a claim may be named per call.
  // Only a funded mandate carries it: a conversation that has not yet
  // proposed one has no budget for the researcher's spend to ride on.
  const researchTools = createResearchTools({ grantId: input.grantId ?? null });
  // Contributions are paid from the escrow: a live mandate only (§VI.3).
  const contributionTools = managed ? createGrantContributionTools(input.grantId!) : null;
  // What the review passes left for the funder (#701), newest last: the
  // chat is where the funder hears it.
  const [notesRow] = managed
    ? await rawQuery<{ notes: Array<{ at: string; note: string }> | null }>(
        `SELECT mandate->'funder_notes' AS notes FROM grants WHERE id = $1`,
        [input.grantId]
      ).catch(() => [])
    : [];
  const funderNotes = (notesRow?.notes ?? []).slice(-5);
  // The systems this deployment is connected to, where an administrator
  // offered them to Grantmakers: a mandate is planned over what the label's
  // systems hold, and a Grantmaker that cannot look cannot scope it. It
  // reads and keeps nothing: what it reads informs the plan, and the agents
  // the mandate pays record the sources (tools/connection-tools.ts).
  const connectionTools = await createConnectionTools({ config: loadConfig(), role: "grantmaker", keeps: false });
  const tools: Tool[] = [
    ...graphReadTools,
    ...connectionTools.definitions,
    ...reportTools.definitions, ...candidateTools.definitions, ...findingTools.definitions,
    ...mandateTools.definitions,
    ...(managed ? researchTools.definitions : []),
    ...(contributionTools ? contributionTools.definitions : []),
    // The open requests a funded mandate's money may be able to meet
    // (fund_request); reading them commits nothing.
    ...(managed && researchTools.definitions.length > 0 ? [LIST_REQUESTS_TOOL] : []),
    ...(managed
      ? [
          overviewTool,
          pipelineTool,
          distributionTool,
          ...getManagementReadToolDefinitions(),
          ...getMandateOperationsToolDefinitions({ chat: true }),
          adjustTool,
          regrantTool,
          FUND_NODE_TOOL,
          spawnTool,
          ...bountyTools,
          ...lookoutTools,
        ]
      : [proposeTool, declineTool]),
  ];

  // Skills load on demand. A funded mandate's grants.skills points the
  // Grantmaker to the skills its work needs; a conversation with no mandate
  // yet has nothing to point to. The conversation has no task message, so
  // the pointer rides on the role block.
  const pointedSkills = input.grantId ? await skillsForGrant(input.grantId) : [];
  const skillLoader = createSkillLoadTools("grantmaker", {
    names: pointedSkills.map((s) => s.name),
  });
  const blocks = getGrantmakerSystemPromptBlocks();
  if (skillLoader.pointerNote) blocks[0] = blocks[0] + skillLoader.pointerNote;
  if (connectionTools.note) blocks[0] = blocks[0] + `\n\n## ${connectionsHeading(connectionTools)}\n\n${connectionTools.note}`;
  if (managed) {
    blocks[0] =
      blocks[0] +
      `\n\n## Management mode\n\n` +
      `This conversation's mandate is funded and live. You have full ` +
      `visibility into its execution through your grant tools and ` +
      `near-total control of the remaining plan through adjust_plan ` +
      `(replace what has not started) and amend_plan_items (change the tier ` +
      `or budget of single standing orders, or withdraw them, until their ` +
      `pass is running), ` +
      `and of its spending: the operating policy its program officers carry ` +
      `out (write_operating_policy), direct commissions (commission), and, ` +
      `when the funder asks for it or agrees, its terms (amend_objective), ` +
      `within the framework: you cannot spend past the escrowed budget, ` +
      `cannot touch verdicts or importance, and the refusal duties that ` +
      `govern new mandates govern adjustments equally. Answer data ` +
      `questions from tool results, never from memory; give real numbers. ` +
      `Discuss the technical setup as deeply as the funder wants: you can ` +
      `see the pipeline, the sources, the claims, and the spend. The ` +
      `workspace is your review passes' working memory: read it ` +
      `(grant_overview with include_workspace) before you write it, and prefer update_workspace's ` +
      `append or replace_section to a whole rewrite.` +
      (funderNotes.length > 0
        ? `\n\nYour review passes left these notes for the funder (newest last); raise ` +
          `them when they bear on the conversation:\n` +
          funderNotes.map((n) => `- ${n.at}: ${n.note}`).join("\n")
        : ``);
  }
  if (input.funder === "platform") {
    blocks[0] = blocks[0] + PLATFORM_FUNDER_SECTION;
  } else if (!promisedPrivate && membersOnly()) {
    // Inside a private graph the conversation is open to the members who
    // read the mandate's label, at whichever label it works: at the base
    // label too, which every member reads and nobody outside does (#1120).
    // "Anyone may read this" would be false.
    blocks[0] = blocks[0] + MEMBERS_CONVERSATION_SECTION;
  } else if (!promisedPrivate && isOpenLabel(currentLabel())) {
    blocks[0] = blocks[0] + PUBLIC_CONVERSATION_SECTION;
  }
  // The chat's own rules (#692): the planning and review passes share the
  // role prompt but have nobody to talk to and no propose/decline tools.
  blocks[0] =
    blocks[0] +
    CHAT_SECTION +
    ` Each reply may take up to ${CHAT_MAX_TURNS} tool-use turns, because ` +
    `the funder is waiting on it; if the work needs more, answer with what ` +
    `you have and say what you would look at next.` +
    (managed ? `` : GRANTING_CONVERSATION_SECTION);
  // One cached block for the constitution and role (management mode appended
  // to it).
  const system = blocks;

  const result = await withSkills([], () => toolUseLoop({
    initialMessages: input.transcript.map((m) => ({
      role: m.role,
      content: m.content,
    })),
    tools: [webSearch.tool, ...tools, ...skillLoader.definitions, ...getActiveSkillToolDefinitions(listSkills(), "grantmaker")],
    system,
    model,
    ...frontierEffort(model),
    // A drafted mandate is one propose_mandate call carrying the whole plan,
    // and thinking draws on the same allowance. Streamed, a turn takes the
    // model's full output: nothing here is a spending limit (conversation
    // turns are rate-limited, funded turns meter to the escrow), and the
    // turn runs in the background, so no caller is waiting on a request. A
    // model below the long-run tier keeps 16384, inside its own output limit
    // and, on a provider with no streaming path, inside the request timeout
    // (LLM_REQUEST_TIMEOUT_MS).
    stream: true,
    ...(modelSupportsLongRun(model) ? {} : { maxTokens: 16384 }),
    ...(input.onText ? { onText: input.onText } : {}),
    maxIterations: CHAT_MAX_TURNS,
    executeTool: async (name, toolInput) => {
      // A progress report only: what the turn is doing, for whoever waits on it.
      try {
        input.onTool?.(name, toolInput);
      } catch {
        // never a reason to fail the tool call
      }
      if (name === WEB_SEARCH_TOOL_NAME && webSearch.execute) return webSearch.execute(toolInput);
      const loaded = await skillLoader.execute(name, toolInput);
      if (loaded !== null) return loaded;
      if (isSkillTool(name)) return executeSkillTool(name, toolInput, { role: "grantmaker" });
      // The report channel first (#366): null means "not my tool".
      const report = await reportTools.execute(name, toolInput);
      if (report !== null) return report;
      const candidate = await candidateTools.execute(name, toolInput);
      if (candidate !== null) return candidate;
      const finding = await findingTools.execute(name, toolInput);
      if (finding !== null) return finding;
      const connection = await connectionTools.execute(name, toolInput);
      if (connection !== null) return connection;
      if (contributionTools) {
        const contributed = await contributionTools.execute(name, toolInput);
        if (contributed !== null) return contributed;
      }
      if (managed) {
        const research = await researchTools.execute(name, toolInput);
        if (research !== null) return research;
        if (name === LIST_REQUESTS_TOOL.name) {
          return (await executeKindTool(name, toolInput, { role: "grantmaker", model }))!;
        }
      }
      // Shared graph reads first; returns null for anything it doesn't own,
      // so the mandate-specific handlers below still get their turn.
      // Each node a read returns carries its open actions (executeGraphReadTool).
      const graphRead = await executeGraphReadTool(name, toolInput);
      if (graphRead !== null) return graphRead;
      const mandateTool = await mandateTools.execute(name, toolInput);
      if (mandateTool !== null) return input.grantId ? annotateOpenActions(name, mandateTool, input.grantId) : mandateTool;
      if (name === "propose_mandate") {
        const raw = toolInput as unknown as GrantMandate;
        const problem = validateMandate(raw);
        if (problem) return JSON.stringify({ success: false, problem });
        const warned = parseGrantmakerWarnings((toolInput as { warnings?: unknown }).warnings);
        if (!warned.ok) return JSON.stringify({ success: false, problem: warned.problem });
        mandate = {
          title: String(raw.title).trim(),
          objective: String(raw.objective),
          scope_claim_id: raw.scope_claim_id || null,
          ...(raw.scope_ref ? { scope_ref: String(raw.scope_ref) } : {}),
          scope_query: raw.scope_query || null,
          // The one stored form every plan path writes (#684).
          plan: { ...raw.plan, items: normalizePlanItems(raw.plan.items, { by: "grantmaker_draft" }) },
          expected_cost_owls: raw.expected_cost_owls,
          funder_named: raw.funder_named,
          funder_stake: NO_STAKE.test(String(raw.funder_stake).trim())
            ? null
            : String(raw.funder_stake).trim(),
          ...(raw.notes ? { notes: String(raw.notes) } : {}),
          ...(raw.skills && raw.skills.length > 0
            ? { skills: [...new Set(raw.skills.map(String))].sort() }
            : {}),
          ...(warned.warnings.length > 0 ? { warnings: warned.warnings } : {}),
        };
        // Every warning the funder will be asked to acknowledge, the ones
        // the draft implies included, so the reply can say them all.
        const warnings = draftWarnings(mandate);
        return JSON.stringify({
          success: true,
          recorded_items: mandate.plan.items.length,
          ...(warnings.length > 0
            ? {
                warnings: warnings.map((w) => ({ about: w.about, text: w.text, raised_by: w.raised_by })),
                warnings_note:
                  "Funding is refused until the funder acknowledges these; say each in your reply.",
              }
            : {}),
        });
      }
      if (name === "decline_mandate") {
        declined = { reason: String(toolInput.reason ?? "") };
        return JSON.stringify({ success: true });
      }
      if (managed && input.grantId) {
        const out = await executeManagementTool(input.grantId, name, toolInput, {
          passStartedAt,
          // The funder in the management chat is the person who can confirm
          // a posting at or above the autonomy threshold (§8.1). On a
          // platform mandate that is the operator key's act, never the
          // conversation's: whoever holds the platform's conversation key
          // cannot open a large prize from here.
          ...(input.funder === "platform"
            ? { actor: "grantmaker:chat" }
            : { confirmedBy: "founder:management_chat" }),
        });
        if (out != null) {
          return out;
        }
      }
      return `Unknown tool: ${name}`;
    },
  }));

  const reply = (result?.content ?? "").trim();
  return {
    reply:
      reply ||
      "I recorded that. Tell me more about what you want this mandate to do.",
    ...(mandate ? { mandate } : {}),
    ...(declined ? { declined } : {}),
  };
}

/**
 * The bounty tools (docs/mathematics.md §8.1), shared by the review pass
 * and the management chat. Every bound the posting service enforces is
 * stated here with its configured value (#698): an agent is never refused
 * by a number it was not told.
 */
export function getBountyToolDefinitions(): Tool[] {
  const c = loadConfig();
  return [
    {
      name: "post_bounty",
      description:
        "Post a bounty, from this mandate's escrow, for a Lean proof or " +
        "disproof of a mathematical claim's published formal statement. " +
        "Only for mathematical claims with a published Lean statement; the " +
        "mathematics skill says when and how. Otherwise do not use. Bounds: " +
        `${c.minBountyPerClaimOwls} to ${c.maxBountyPerClaimOwls} owls per claim, one live bounty per claim, ` +
        `covered by the mandate's headroom (budget less committed money), and at most ` +
        `${c.bountyEscrowFractionPerPass} of the escrow posted in one pass and ` +
        `${c.bountyEscrowFractionPerDay} in one day. Posting is two-pass: the first call records ` +
        `the request, and a call from a later pass, within ${BOUNTY_CONFIRM_WINDOW_DAYS} days, opens it ` +
        `(after that the request is stale and starts over). At or above ` +
        `${c.bountyAutonomyThresholdOwls} owls it then waits for a person's confirmation, because a ` +
        `public reward offer binds the company.`,
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string" },
          owls: { type: "number", description: "The amount, in owls." },
          expires_in_days: { type: "number" },
          rationale: { type: "string" },
        },
        required: ["claim_id", "owls", "rationale"],
      },
    },
    {
      name: "withdraw_bounty",
      description:
        "Give notice that a bounty is withdrawn: prospective only, with " +
        `${c.bountyNoticeDays} days' public notice on the claim page and the prize ` +
        "listing; submissions received before the effective time are judged " +
        "under the prior terms, and the withdrawal waits while any prize " +
        "claim is live. A bounty not yet open withdraws at once.",
      input_schema: {
        type: "object" as const,
        properties: {
          bounty_id: { type: "string" },
          rationale: { type: "string" },
        },
        required: ["bounty_id", "rationale"],
      },
    },
  ];
}

/**
 * confirm_bounty, for the funder in the management chat of a mandate a
 * person funds (§8.1): a posting at or above the autonomy threshold waits
 * on a person, and the funder present in the chat is one. Not offered on
 * the review pass (nobody is there) or on a platform mandate (the
 * operator key confirms those).
 */
export function getConfirmBountyToolDefinition(): Tool {
  return {
    name: "confirm_bounty",
    description:
      "Open a bounty that waits at confirm_pending, on the funder's explicit " +
      "say-so in this conversation: ask them first, quote the amount and " +
      "the claim, and call this only when they confirm.",
    input_schema: {
      type: "object" as const,
      properties: { bounty_id: { type: "string" } },
      required: ["bounty_id"],
    },
  };
}

/**
 * The read tools both the management chat and the autonomous review pass
 * carry (#683): what the mandate's money bought (list_funded_assessments),
 * what one source carries (claims_from_source), and the mandate's
 * operations: its policy, commissions and decisions (allocation_report). One definition and
 * one handler (executeManagementTool), so the two paths read the same.
 */
export function getManagementReadToolDefinitions(): Tool[] {
  return [
    {
      name: "list_funded_assessments",
      description:
        "The assessments this grant has paid for so far, newest first, with " +
        "status, credence, importance, and cost attribution.",
      input_schema: {
        type: "object" as const,
        properties: {
          status: {
            type: "string",
            description: "Optional status filter (supported, contradicted, …).",
          },
          limit: { type: "number", description: "Max rows, default 30." },
        },
        required: [],
      },
    },
    {
      name: "claims_from_source",
      description:
        "The nodes linked to one source by its source_id, whichever mandate or " +
        "person had it ingested, with kind, importance, contestation, stance, " +
        "when each was last assessed, and `since_assessed` (" +
        SINCE_ASSESSED_ROW_DESCRIPTION +
        "; get_claim has every count, and with include " +
        "`judgment_inputs` says which nodes and sources). Pages through every node the " +
        "source carries: the result gives the total and the next offset.",
      input_schema: {
        type: "object" as const,
        properties: {
          source_id: { type: "string" },
          assessed: {
            type: "string",
            enum: ["any", "assessed", "unassessed"],
            description: "Only nodes with, or without, a current assessment. Default any.",
          },
          order: {
            type: "string",
            enum: ["importance", "contestation", "recent"],
            description: "Default importance; recent is by when the node was last assessed.",
          },
          offset: { type: "number", description: "Rows to skip, default 0." },
          limit: { type: "number", description: "Rows per page, default 40, at most 100." },
        },
        required: ["source_id"],
      },
    },
    {
      name: "allocation_report",
      description:
        "This mandate's operations, the same data its public page renders: " +
        "the operating policy in force and the officers' limit, the escrow " +
        "(spent, held by running work, regranted, held for prizes, and what " +
        "remains; the five add up to the escrow, counted as grant_overview " +
        "counts them) and where the pace stands (its window, if steady, and your reserve), what the mandate paid for in " +
        "the last 30 days by kind (kinds: one row per kind and funding, " +
        "commissioned for the runs you, your officers, your lookouts or a " +
        "plan item chose and budgeted, self_funded for the mandate's own " +
        "upkeep covered at its estimate: review and planning passes, " +
        "lookout and correspondent runs, planned ingests and sweeps), its " +
        "commissions run by run (budget, spent, state, reason; a plan " +
        "item's reads commissioned_by plan), outside_ledger_owls (the part " +
        "of spent metered to the mandate outside the ledger, mostly this " +
        "chat with the funder: in no kind's row and not held to the pace), " +
        "its officers' and your recent decisions, the petitions it " +
        "heard, and what waits in its inbox. Use this for 'where is the " +
        "money going and why' questions; query_sql reaches further back.",
      input_schema: {
        type: "object" as const,
        properties: {
          kind: {
            type: "string",
            description:
              "Optional filter on the run list by kind: assess, reassess, " +
              "ingest, curate, audit, request, and so on.",
          },
          limit: { type: "number", description: "Max runs listed, default 10." },
        },
        required: [],
      },
    },
  ];
}

export interface ManagementToolOptions {
  /** When this pass (review pass or chat turn) started: the two-pass anchor. */
  passStartedAt?: Date;
  /** A person present who can confirm a posting at or above the threshold. */
  confirmedBy?: string | null;
  /** Which path is acting, recorded on lookouts it stands up. */
  actor?: string;
}

/** How long a recorded bounty request stays confirmable by a later pass. */
const BOUNTY_CONFIRM_WINDOW_DAYS = 7;

/**
 * post_bounty (§8.1): the first call records the request on the mandate
 * and creates the `requested` bounty; a call from a later pass opens it
 * (or parks it at confirm_pending). One implementation for the review
 * pass and the management chat.
 */
async function executePostBounty(
  grantId: string,
  toolInput: Record<string, unknown>,
  opts: ManagementToolOptions
): Promise<string> {
  const claimId = String(toolInput.claim_id ?? "");
  const owls = Number(toolInput.owls ?? 0);
  const rationale = String(toolInput.rationale ?? "").trim();
  if (!UUID_RE.test(claimId)) return JSON.stringify({ success: false, problem: "claim_id must be a claim id from your survey" });
  if (!rationale) return JSON.stringify({ success: false, problem: "rationale is required; it is the public reasoning for the posting" });
  const passStartedAt = opts.passStartedAt ?? new Date();
  const [pending] = await rawQuery<{ at: string | null; bounty_id: string | null }>(
    `SELECT mandate->'bounty_requests'->$2->>'at' AS at,
            mandate->'bounty_requests'->$2->>'bounty_id' AS bounty_id
       FROM grants WHERE id = $1`,
    [grantId, claimId]
  );
  const requestedAt = pending?.at ? Date.parse(pending.at) : null;
  const live = await getLiveBountyForClaim(claimId);
  const confirmable =
    requestedAt !== null &&
    requestedAt < passStartedAt.getTime() &&
    requestedAt > Date.now() - BOUNTY_CONFIRM_WINDOW_DAYS * 86_400_000 &&
    live !== null &&
    live.id === pending?.bounty_id &&
    (live.status === "requested" || live.status === "confirm_pending");
  if (!confirmable) {
    const res = await requestBounty({ claimId, owls, expiresInDays: Number(toolInput.expires_in_days) || null, rationale, grantId, passStartedAt });
    if (!res.ok) return JSON.stringify({ success: false, code: res.code, problem: res.message });
    await rawQuery(
      `UPDATE grants
          SET mandate = jsonb_set(
                COALESCE(mandate, '{}'::jsonb),
                ARRAY['bounty_requests', $2::text],
                jsonb_build_object('at', to_jsonb(now()), 'bounty_id', $3::text,
                                   'owls', $4::numeric, 'rationale', $5::text),
                true),
              updated_at = now()
        WHERE id = $1`,
      [grantId, claimId, res.bounty_id, owls, rationale]
    );
    return JSON.stringify({
      success: true,
      opened: false,
      bounty_id: res.bounty_id,
      status: res.status,
      note:
        "Bounty requested and recorded on the mandate. Nothing is offered yet; if a later pass " +
        "still judges the posting right, calling post_bounty again for this claim opens it " +
        "(or waits for a person's confirmation at or above the autonomy threshold). Note the " +
        "pending request in your workspace.",
    });
  }
  const opened = await openBounty({ bountyId: live!.id, passStartedAt, confirmedBy: null });
  if (!opened.ok) return JSON.stringify({ success: false, code: opened.code, problem: opened.message });
  await rawQuery(
    `UPDATE grants SET mandate = COALESCE(mandate, '{}'::jsonb) #- ARRAY['bounty_requests', $2::text], updated_at = now() WHERE id = $1`,
    [grantId, claimId]
  );
  if (opened.status === "confirm_pending") {
    return JSON.stringify({
      success: true,
      opened: false,
      bounty_id: opened.bounty_id,
      status: "confirm_pending",
      note:
        `${formatOwls(live!.amount_micro_usd)} is at or above the autonomy threshold; the posting waits for a ` +
        `person's confirmation (POST /bounties/${opened.bounty_id}/confirm with the operator key` +
        (opts.confirmedBy ? ", or the funder here with confirm_bounty once they say so" : "") +
        `). Say so in your note.`,
    });
  }
  return JSON.stringify({
    success: true,
    opened: true,
    bounty_id: opened.bounty_id,
    status: "open",
    amount: formatOwls(live!.amount_micro_usd),
    note: "Bounty open: the offer is public on the claim page and the prize listing under the rules in force, and its amount is held against this mandate's escrow until it resolves.",
  });
}

/**
 * The funded-grant tool surface: live analytics over exactly the data the
 * public dashboard shows, and the writes a live mandate's steward holds
 * (the plan's remainder, the operating policy and commissions, pacing,
 * money moves, bounties, lookouts). Returns null for tool names it doesn't own.
 *
 * Shared with the autonomous review pass (mandate-review.ts): one
 * implementation, so a guard added here holds on both paths rather than
 * being reasoned about twice.
 */
export async function executeManagementTool(
  grantId: string,
  name: string,
  toolInput: Record<string, unknown>,
  opts: ManagementToolOptions = {}
): Promise<string | null> {
  // The lookout tools (lookout-tools.ts), for this mandate's lookouts;
  // null means "not one of them". feed_items reads any lookout's items.
  const lookout = await executeLookoutTool(name, toolInput, {
    poster: { kind: "mandate", grantId },
    createdBy: opts.actor ?? (opts.confirmedBy ? "grantmaker:chat" : "grantmaker:review"),
  });
  if (lookout !== null) return lookout;
  const feedItems = await executeFeedItemsTool(name, toolInput);
  if (feedItems !== null) return feedItems;
  const sessionFiles = await executeSessionFilesTool(name, toolInput);
  if (sessionFiles !== null) return sessionFiles;
  // The Correspondent tools (#563): spawn_correspondent, list_correspondents,
  // correspondent_report, update_correspondent, poke_correspondent.
  const correspondent = await executeCorrespondentManagementTool(grantId, name, toolInput, {
    createdBy: opts.actor ?? (opts.confirmedBy ? "grantmaker:chat" : "grantmaker:review"),
  });
  if (correspondent !== null) return correspondent;
  if (name === "post_bounty") {
    return executePostBounty(grantId, toolInput, opts);
  }
  if (name === "confirm_bounty") {
    // The funder in the management chat confirming a parked posting (§8.1).
    if (!opts.confirmedBy) return JSON.stringify({ success: false, problem: "confirmation is a person's act; not available on this path" });
    const bountyId = String(toolInput.bounty_id ?? "");
    const bounty = await getBountyById(bountyId);
    if (!bounty || bounty.posted_by_grant_id !== grantId) return JSON.stringify({ success: false, problem: "no such bounty on this mandate" });
    const res = await openBounty({ bountyId, passStartedAt: opts.passStartedAt ?? null, confirmedBy: opts.confirmedBy });
    return JSON.stringify(res.ok ? { success: true, ...res } : { success: false, code: res.code, problem: res.message });
  }
  if (name === "withdraw_bounty") {
    const bountyId = String(toolInput.bounty_id ?? "");
    const bounty = await getBountyById(bountyId);
    if (!bounty || bounty.posted_by_grant_id !== grantId) {
      return JSON.stringify({ success: false, problem: "no such bounty on this mandate" });
    }
    const res = await withdrawBounty({ bountyId, rationale: String(toolInput.rationale ?? ""), actor: `grantmaker:${grantId}` });
    return JSON.stringify(
      res.ok
        ? { success: true, status: res.status, effective_at: res.effective_at, note: res.effective_at ? "Notice given; the withdrawal takes effect at effective_at unless a prize claim is live." : "Withdrawn before opening." }
        : { success: false, code: res.code, problem: res.message }
    );
  }
  if (name === "grant_overview") {
    const [grant] = await rawQuery<{
      status: string;
      plan: { strategy?: string; items?: PlanItem[] } | null;
      plan_cursor: number;
      budget_job_id: string;
      budget_micro_usd: number;
      job_status: string;
      funder_notes: Array<{ at: string; note: string }> | null;
      workspace: string | null;
      last_review: unknown;
      close_requested: unknown;
      bounty_requests: unknown;
    }>(
      `SELECT g.status, g.plan, g.plan_cursor, g.budget_job_id,
              j.budget_micro_usd, j.status AS job_status,
              g.mandate->'funder_notes' AS funder_notes, g.workspace,
              g.mandate->'last_review' AS last_review,
              g.mandate->'close_requested' AS close_requested,
              g.mandate->'bounty_requests' AS bounty_requests
         FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
        WHERE g.id = $1`,
      [grantId]
    );
    if (!grant) return JSON.stringify({ error: "grant not found" });
    // The escrow term by term, as allocation_report and the briefing count
    // it (#849): spent + held + regranted + prizes + remaining = budget.
    const { grantEscrowBreakdown } = await import("../../services/regrant-service.js");
    const money = await grantEscrowBreakdown({ id: grantId, budgetJobId: grant.budget_job_id });
    const contributions = await getJobContributions(grant.budget_job_id);
    const planItems = grant.plan?.items ?? [];
    const shown = selectPlanItems(describePlanItems(planItems, grant.plan_cursor), toolInput);
    return JSON.stringify({
      status: grant.status,
      budget_status: grant.job_status,
      budget_owls: microUsdToOwls(Number(grant.budget_micro_usd)),
      spent_owls: microUsdToOwls(money.spent),
      held_owls: microUsdToOwls(money.held),
      regranted_owls: microUsdToOwls(money.regrants),
      prizes_owls: microUsdToOwls(money.prizes),
      remaining_owls: microUsdToOwls(
        Math.max(0, Number(grant.budget_micro_usd) - money.committed)
      ),
      contributors: contributions.length,
      strategy: grant.plan?.strategy ?? null,
      // Each item's standing on the ledger (plan-state.ts): a blocked or
      // waiting item says why, so a slow queue and a dead one read
      // differently (#416). The counts are the executed tally: "done" is
      // the items whose work ran, not the cursor's position (#427).
      plan_counts: countPlanItems(planItems, grant.plan_cursor),
      // The items asked for (#1395): by default those not yet done or
      // cancelled, a page at a time; the result says how to read the rest.
      plan: shown.items,
      plan_shown: shown.shown,
      // What the review passes asked of the funder (note_to_funder, #701).
      funder_notes: grant.funder_notes ?? [],
      // The review passes' working memory and record (#690): what the
      // last pass did, a closure or bounty it has pending, and, when asked
      // for, the workspace itself. The review pass's briefing carries the
      // workspace already; the chat reads it here before writing it.
      last_review: grant.last_review ?? null,
      close_requested: grant.close_requested ?? null,
      bounty_requests: grant.bounty_requests ?? null,
      ...(toolInput.include_workspace === true ? { workspace: grant.workspace ?? "" } : {}),
    });
  }
  if (name === "list_funded_assessments") {
    const limit = Math.min(100, Math.max(1, Number(toolInput.limit ?? 30)));
    const status =
      typeof toolInput.status === "string" && toolInput.status
        ? toolInput.status
        : null;
    const rows = await rawQuery(
      `SELECT a.claim_id, c.text, a.status, a.claim_credence, ${importanceSql("c")} AS importance,
              ${contestationSql("c")} AS contestation, a.assessed_at
         FROM assessments a
         JOIN grants g ON g.id = $1
         JOIN claims c ON c.id = a.claim_id
        WHERE a.funded_by_job_id = g.budget_job_id
          AND ($2::text IS NULL OR a.status = $2)
        ORDER BY a.assessed_at DESC
        LIMIT $3`,
      [grantId, status, limit]
    );
    return JSON.stringify({ count: rows.length, assessments: rows });
  }
  if (name === "ingestion_report") {
    const pipeline = await getMandatePipeline(grantId);
    return JSON.stringify({ sources: pipeline.length, pipeline });
  }
  if (name === "claims_from_source") {
    // Any source, not only this mandate's ingests: every agent's
    // get_source_nodes reads the same, and an empty list for a source
    // another mandate ingested read as a source that states nothing.
    const sourceId = String(toolInput.source_id ?? "").trim();
    const malformed = describeIdShape(sourceId);
    if (malformed) return JSON.stringify({ error: `source_id ${JSON.stringify(sourceId)} is not a well-formed id: ${malformed}.` });
    const [source] = await rawQuery(`SELECT 1 FROM sources WHERE id = $1`, [sourceId]);
    if (!source) return JSON.stringify({ error: `No source ${sourceId} exists.` });
    const limit = Math.min(100, Math.max(1, Math.floor(Number(toolInput.limit ?? 40)) || 40));
    const offset = Math.max(0, Math.floor(Number(toolInput.offset ?? 0)) || 0);
    const assessed = ["assessed", "unassessed"].includes(String(toolInput.assessed))
      ? String(toolInput.assessed)
      : "any";
    const orderBy =
      toolInput.order === "contestation"
        ? "contestation DESC NULLS LAST, importance DESC NULLS LAST"
        : toolInput.order === "recent"
          ? "assessed_at DESC NULLS LAST, importance DESC NULLS LAST"
          : "importance DESC NULLS LAST, contestation DESC NULLS LAST";
    const page = (lim: number, off: number) =>
      rawQuery<Record<string, unknown> & { total: number }>(
        `WITH linked AS (
         SELECT ci.claim_id, cl.kind, cl.text, ${importanceSql("cl")} AS importance, ${contestationSql("cl")} AS contestation,
                cl.steward_state, ci.stance,
                a.status AS assessment_status,
                -- Each kind keeps its current assessment in its own table.
                GREATEST(
                  a.assessed_at,
                  (SELECT MAX(q.assessed_at) FROM quantity_estimates_in_force q
                    WHERE q.claim_id = cl.id),
                  (SELECT MAX(qa.assessed_at) FROM question_assessments_in_force qa
                    WHERE qa.claim_id = cl.id)
                ) AS assessed_at
           FROM claim_instances ci
           JOIN claims cl ON cl.id = ci.claim_id AND cl.state = 'active'
           LEFT JOIN assessments_in_force a
             ON a.claim_id = ci.claim_id
          WHERE ci.source_id = $1 AND ci.detached_at IS NULL
       )
       SELECT *, COUNT(*) OVER()::int AS total FROM linked
        WHERE ($2 = 'any'
               OR ($2 = 'assessed' AND assessed_at IS NOT NULL)
               OR ($2 = 'unassessed' AND assessed_at IS NULL))
        ORDER BY ${orderBy}
        LIMIT $3 OFFSET $4`,
        [sourceId, assessed, lim, off]
      );
    const rows = await page(limit, offset);
    // An offset past the end returns no rows to carry the window count.
    const total = rows[0]?.total ?? (offset > 0 ? ((await page(1, 0))[0]?.total ?? 0) : 0);
    const next = offset + rows.length < total ? offset + rows.length : null;
    // What has changed under each node's assessment (#566), for the page in
    // one query, in the short form a list row carries. A failed read costs
    // the field, never the list.
    const changes = await summarizeJudgmentChanges(rows.map((r) => String(r.claim_id))).catch(() => null);
    return JSON.stringify({
      total,
      offset,
      returned: rows.length,
      next_offset: next,
      claims: rows.map(({ total: _t, ...r }) => {
        const since = sinceAssessedRow(changes?.get(String(r.claim_id)));
        return since ? { ...r, since_assessed: since } : r;
      }),
    });
  }
  if (name === "importance_distribution") {
    const [row] = await rawQuery<Record<string, unknown>>(
      `WITH touched AS (
         SELECT DISTINCT cl.id, ${importanceSql("cl")} AS importance, ${contestationSql("cl")} AS contestation,
                a.status AS assessment_status
           FROM grants g
           LEFT JOIN assessments fa ON fa.funded_by_job_id = g.budget_job_id
           LEFT JOIN grant_sources gs ON gs.grant_id = g.id
           LEFT JOIN claim_instances ci ON ci.source_id = gs.source_id AND ci.detached_at IS NULL
           JOIN claims cl
             ON cl.id = COALESCE(fa.claim_id, ci.claim_id)
            AND cl.state = 'active'
           LEFT JOIN assessments_in_force a
             ON a.claim_id = cl.id
          WHERE g.id = $1
       )
       SELECT COUNT(*)::int AS claims,
              ROUND(AVG(importance)::numeric, 3) AS mean_importance,
              ROUND(AVG(contestation)::numeric, 3) AS mean_contestation,
              array_agg_hist AS importance_deciles,
              statuses
         FROM touched,
       LATERAL (
         SELECT array_agg(n ORDER BY bucket) AS array_agg_hist FROM (
           SELECT width_bucket(importance, 0, 1.0001, 10) AS bucket,
                  COUNT(*)::int AS n
             FROM touched GROUP BY 1) h
       ) hist,
       LATERAL (
         SELECT jsonb_object_agg(COALESCE(assessment_status, 'unassessed'), n)
                AS statuses
           FROM (SELECT assessment_status, COUNT(*)::int AS n
                   FROM touched GROUP BY 1) s
       ) st
       GROUP BY array_agg_hist, statuses`,
      [grantId]
    );
    return JSON.stringify(row ?? { claims: 0 });
  }
  if (name === "fund_node") {
    return executeFundNode(grantId, toolInput);
  }
  if (name === "regrant") {
    if (toolInput.public === true) {
      const { payAPublicMandate } = await import("../tools/public-payments.js");
      return payAPublicMandate(grantId, "regrant", toolInput);
    }
    const { createRegrant } = await import(
      "../../services/regrant-service.js"
    );
    const res = await createRegrant({
      fromGrantId: grantId,
      toGrantId: String(toolInput.to_mandate_id ?? ""),
      owls: Number(toolInput.owls ?? 0),
      note: String(toolInput.note ?? ""),
    });
    return JSON.stringify(res);
  }
  if (name === "spawn_mandate") {
    if (toolInput.public === true) {
      const { payAPublicMandate } = await import("../tools/public-payments.js");
      return payAPublicMandate(grantId, "spawn_mandate", toolInput);
    }
    const { spawnFundedMandate } = await import(
      "../../services/regrant-service.js"
    );
    const res = await spawnFundedMandate({
      fromGrantId: grantId,
      title: String(toolInput.title ?? ""),
      objective: String(toolInput.objective ?? ""),
      owls: Number(toolInput.owls ?? 0),
      note: String(toolInput.note ?? ""),
    });
    return JSON.stringify(res);
  }
  if (name === "allocation_report") {
    const { getMandateAllocationView } = await import(
      "../../services/mandate-service.js"
    );
    const view = await getMandateAllocationView(grantId, {
      kind: toolInput.kind ? String(toolInput.kind) : undefined,
      limit: toolInput.limit ? Number(toolInput.limit) : undefined,
    });
    return JSON.stringify(view ?? { error: "mandate not active" });
  }
  // The Grantmaker's spending tools: the operating policy its program
  // officers carry out, direct commissions, SQL over the public views,
  // regrant withdrawals, and (in the funder's chat only) the terms.
  {
    const chat = (opts.actor ?? "").includes("chat") || Boolean(opts.confirmedBy);
    const { executeMandateOperationsTool } = await import("./program-officer.js");
    const out = await executeMandateOperationsTool(grantId, name, toolInput, { chat });
    if (out !== null) return out;
  }
  if (name === "adjust_plan") {
    const items = (toolInput.items ?? []) as PlanItem[];
    const note = String(toolInput.note ?? "").trim();
    if (!note) return JSON.stringify({ success: false, problem: "note required" });
    const probe: GrantMandate = {
      title: "x",
      objective: "x",
      plan: { strategy: "x", items },
      expected_cost_owls: 1,
      funder_named: true,
      funder_stake: "none",
    };
    const problem = validateMandate(
      probe,
      await planProposalRefs(grantId, { executedOnly: true }),
      await planIngestUrls(grantId, { executedOnly: true })
    );
    if (problem) return JSON.stringify({ success: false, problem });
    // Stored in the one plan-item form every path writes (#684), stamped
    // with who added it: the chat, with the funder present, or the review
    // pass on its own.
    const inChat = (opts.actor ?? "").includes("chat") || Boolean(opts.confirmedBy);
    const stored = normalizePlanItems(items, { by: inChat ? "grantmaker_chat" : "grantmaker_review" });
    if (toolInput.preview === true) {
      const { previewPlanOrders } = await import("../../services/standing-order-service.js");
      return JSON.stringify({ success: true, preview: true, ...(await previewPlanOrders(grantId, stored)) });
    }
    const rows = await rawQuery<{ plan_cursor: number; old_plan: { items?: PlanItem[] } | null }>(
      `WITH old AS (SELECT plan FROM grants WHERE id = $1 AND status = 'active' FOR UPDATE)
       UPDATE grants g
          SET plan = jsonb_set(
                COALESCE(g.plan, '{}'::jsonb), '{items}',
                (SELECT COALESCE(jsonb_agg(e ORDER BY i), '[]'::jsonb)
                   FROM jsonb_array_elements(
                     COALESCE(g.plan->'items', '[]'::jsonb)) WITH ORDINALITY t(e, i)
                  WHERE t.i <= g.plan_cursor) || $2::jsonb),
              updated_at = now()
         FROM old
        WHERE g.id = $1 AND g.status = 'active'
        RETURNING g.plan_cursor, old.plan AS old_plan`,
      [grantId, JSON.stringify(stored)]
    );
    if (rows.length === 0) {
      return JSON.stringify({
        success: false,
        problem: "grant is not active; the plan can no longer be amended",
      });
    }
    // An order a replaced item had placed and not started is withdrawn with
    // the item: its budget would otherwise stay held with nothing in the
    // plan to answer for it (#956).
    let withdrawnMicroUsd = 0;
    {
      const { releaseUnstartedOrders } = await import("../../services/plan-amend-service.js");
      const old = (rows[0]!.old_plan?.items ?? []) as never[];
      for (let i = Number(rows[0]!.plan_cursor); i < old.length; i++) {
        const res = await releaseUnstartedOrders(grantId, i, old).catch(() => ({ releasedMicroUsd: 0 }));
        withdrawnMicroUsd += res.releasedMicroUsd;
      }
    }
    // The new items materialize now, so the owner's chat sees each one's
    // standing in the same turn (#416); a failure here never loses the
    // amendment, the sweep retries on cadence.
    const kept = Number(rows[0]!.plan_cursor);
    let materialized: unknown[] = [];
    let materializeProblem: string | null = null;
    try {
      materialized = await materializePlanItems(
        grantId,
        items.map((_, i) => kept + i)
      );
    } catch (err) {
      materializeProblem = err instanceof Error ? err.message : String(err);
    }
    return JSON.stringify({
      success: true,
      executed_items_kept: kept,
      new_remaining_items: items.length,
      ...(withdrawnMicroUsd > 0
        ? { orders_withdrawn_owls: microUsdToOwls(withdrawnMicroUsd), orders_withdrawn_note: "Budgets the replaced items' orders held, back in the escrow and the pace's room." }
        : {}),
      items: materialized,
      ...(materializeProblem
        ? { note: `amended, but not yet materialized onto the ledger: ${materializeProblem}` }
        : {}),
      note_recorded: note,
    });
  }
  return null;
}
