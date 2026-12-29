/**
 * Grants — grantmaker mandates over the budget-job escrow machinery.
 *
 * A grant is an escrowed owl budget (budget_jobs, kind 'grant') + a mandate:
 * WHERE to spend attention (a claim's subtree and/or a topic query), HOW
 * (policy: deepen | cover | maintain | agent), and WHO to credit (the public
 * mandate name stamped on funded assessments via funded_by_job_id).
 *
 * Zero ceremony for small funders: pick a claim, a policy, and a budget —
 * three inputs — and the ledger does the rest. Large funders use the
 * 'agent' policy: a grantor agent surveys the scope, proposes an allocation
 * plan, and NOTHING runs until the funder approves it. The approved plan's
 * items run as commissions from the mandate (standing-order-service.ts).
 *
 * Money buys position and coverage, never epistemic standing: grant runs
 * are ordinary Steward runs under the same constitution, their funding is
 * disclosed on the assessments they produce, and grant stakes feed queue
 * priority only (§VI.3, "Allocating Attention and Paid Attention").
 */
import { createHash } from "node:crypto";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { getDb, rawQuery } from "../db/client.js";
import { budgetJobs, grants, type Grant } from "../db/schema.js";
import { owlsToMicroUsd, microUsdToOwls } from "./owl.js";
import { withOwlBalanceLock } from "./owl-ledger-service.js";
import type { PlanItemLedger } from "./action-service.js";
import {
  ARTIFACT_SUBTYPES,
  NODE_KINDS,
  proposedArtifactSchema,
  type ArtifactSubtype,
  type NodeKind,
} from "../schemas/kinds.js";
import { refundUnspentBudget } from "./budget-job-service.js";
import { grantEscrowBreakdown, grantEscrowBreakdowns } from "./regrant-service.js";
import { mergedAliasRefusal } from "./claim-alias-service.js";
import { currentLabel, getUsageContext } from "../llm/usage-context.js";
import { actionUnavailable } from "../llm/tools/feature-tools.js";
import type { FeaturesConfig } from "../features.js";
import { countStates, cutList, pagePlanItems, type DetailOptions } from "./read-detail.js";
import { describePlanItems } from "./plan-state.js";
import { mandateFunderUrl, mandatePageUrl } from "./mandate-urls.js";
import { DOCUMENT_MAX_DOWNLOAD_MB } from "./url-guard.js";

export const GRANT_POLICIES = ["deepen", "cover", "maintain", "agent"] as const;

/**
 * The longest a stewarding plan item waits for the ingests it names in
 * `after`, in hours, counted from when the item could first have been
 * placed. Not a spending limit: a bound on a dependency. An extraction can
 * queue for hours behind others (on 2026-11-13 a stopped drain left ingests
 * waiting twenty hours), and a pass that waits for sources that never land
 * is worse than one that reads without them, which a later pass can
 * correct. Money cannot serve here: nothing is being spent while the item
 * waits. Stated in the plan tools (PLAN_KIND_RULES, PLAN_ITEM_SCHEMA) and in
 * the waiting item's reason.
 */
export const AFTER_INGESTS_MAX_WAIT_HOURS = 12;

/** The most ingest URLs one item may wait for. */
const AFTER_MAX_URLS = 20;

/** The longest wording a proposal carries, at every door (contribution-service.ts). */
export const PROPOSAL_TEXT_MAX_CHARS = 2000;

/** A propose item's ref: a short label, the same shape as a slug. */
const REF_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * A propose item's rationale is filed as the contribution's content, which
 * the Reviewer's door holds to this length (submitGrantContribution).
 */
const PROPOSAL_RATIONALE_MIN_CHARS = 40;
export type GrantPolicy = (typeof GRANT_POLICIES)[number];

export interface PlanItem {
  /**
   * assess        — one Steward pass on a node (first assessment). Any
   *                 kind: a claim's verdict, a quantity's estimate, a
   *                 question's standing. A standing order: the mandate
   *                 commissions the pass whole (standing-order-service.ts),
   *                 at `budget_owls` or the row's estimate, on `variant`
   *                 (stored as standard when its author names none).
   * reassess      — a fresh pass on an already-assessed node; a standing
   *                 order like assess.
   * deepen        — a pass on the node, and its direct deferred children
   *                 released into the queue (a question's subquestions,
   *                 answers, and presuppositions included) with a first
   *                 assessment commissioned on each direct child that has
   *                 none and is queued; one level.
   * ingest        — extract + match one source URL into the graph, metered
   *                 to the grant's escrow (the ingestion-pipeline primitive).
   * formalize     — write and publish the claim's formal statement
   *                 (docs/mathematics.md §5.4): two Steward passes, the
   *                 second in a fresh context.
   * attempt_proof — a solver attempt on the claim's published statement
   *                 (§7.2), `variant` standard or max; `is_calibration`
   *                 marks a run on a settled problem (§7.5), and
   *                 `lifetime_cap_owls` lets the Grantmaker raise this one
   *                 claim's lifetime attempt spend above the policy key,
   *                 bounded at twice it (§7.3).
   * sweep         — one Consistency Checker sweep of a partition of the
   *                 graph (#330, #831): `partition` is a topic tag's slug,
   *                 or "residual" for the claims no sweepable tag covers;
   *                 `variant` standard or strong, or absent for the
   *                 marginal-return rule the General mandate's own sweeps
   *                 follow. Funded from the mandate's escrow and day like
   *                 an ingest item; consumed by the first sweep of the
   *                 partition that finishes after the item opened its row.
   * propose       — a node the graph does not hold (#656): `kind` and
   *                 `text`, filed once the mandate is live as a contribution
   *                 through the Contribution Reviewer (§VI.3), its review paid
   *                 from the escrow. The Matcher settles its kind and
   *                 wording, or lands it on a node the graph already holds.
   *                 An artifact (§II.6) is proposed the same way, with
   *                 `artifact_subtype` and its specification in `text`,
   *                 and stays an artifact. `ref` names it so other items
   *                 (`claim_ref`) and the mandate's scope (`scope_ref`) can
   *                 bind to the node it becomes.
   */
  action:
    | "propose"
    | "assess"
    | "reassess"
    | "deepen"
    | "ingest"
    | "formalize"
    | "attempt_proof"
    | "sweep";
  claim_id?: string;
  /**
   * In place of claim_id on a claim item: the `ref` of a propose item in
   * the same plan. The materializer writes claim_id once the proposal is a
   * node, and the item is then an ordinary one.
   */
  claim_ref?: string;
  /** propose only: a label for the proposal, unique in the plan. */
  ref?: string;
  /** propose only: the kind proposed; the Matcher settles the node's kind, except that an artifact stays one. */
  kind?: NodeKind;
  /** propose only, for an artifact: which kind of artifact (§II.6). */
  artifact_subtype?: ArtifactSubtype;
  /** propose only, for an artifact, optional: parts of its kind's suggested structure (proposedArtifactSchema). */
  artifact_parts?: Record<string, unknown>;
  /** propose only: the wording proposed. */
  text?: string;
  /**
   * propose only: false to propose the node without assessing it. Absent
   * or true, normalizePlanItems gives the proposal an assess item when no
   * item in the plan assesses it.
   */
  assess?: boolean;
  /** propose only, written by the materializer: the contribution it filed. */
  contribution_id?: string;
  url?: string;
  /** sweep only: a topic tag's slug, or "residual". */
  partition?: string;
  rationale: string;
  /**
   * ingest only: read the document for this subject, in the mandate's
   * words, and extract only the claims bearing on it (a scoped ingest;
   * ingest-focus-service.ts). Absent = the whole document.
   */
  focus?: string;
  /**
   * attempt_proof: standard or max; sweep: standard or strong;
   * assess/reassess/deepen: the Steward's tier, standard or strong. Every
   * such item is stored with one (normalizePlanItems; standard when its
   * author names none). An item stored before that rule carries none and
   * commissions nothing until its Grantmaker names one (#956).
   */
  variant?: "standard" | "max" | "strong";
  /**
   * assess/reassess/deepen: the budget of each pass the item commissions,
   * in owls. Absent = the row's estimate for the tier.
   */
  budget_owls?: number;
  /**
   * assess/reassess/deepen: the URLs of ingest items in the same plan that
   * this pass should read. The item waits, unplaced, until each named
   * ingest has been read (its rows done or cancelled), or for at most
   * AFTER_INGESTS_MAX_WAIT_HOURS, so its pass weighs the sources the plan
   * bought for it rather than running before they land.
   */
  after?: string[];
  /**
   * assess/reassess/deepen: what the node's Steward should look at, sent to
   * it as a commission's brief is. Apart from `rationale`, which is the
   * mandate's reason for paying and never reaches the Steward (§VI.3).
   */
  brief?: string;
  is_calibration?: boolean;
  lifetime_cap_owls?: number;
  /**
   * assess/reassess/deepen: set when the Grantmaker withdrew the item
   * (amend_plan_items); it orders nothing more.
   */
  withdrawn?: { at: string; note?: string };
  /** assess/reassess/deepen: the last change of tier or budget (amend_plan_items). */
  amended?: { at: string; note?: string };
  /**
   * Who put the item in the plan, and when (PLAN_ITEM_AUTHORS): stamped by
   * the path that wrote it, never by the plan's author, so a reader can tell
   * the Grantmaker's own addition from one its funder asked for in the chat
   * or one a planning pass drafted. With the run that wrote it, when one was
   * open. Absent on items written before it was recorded.
   */
  added_by?: PlanItemAuthor;
  added_at?: string;
  added_run_id?: string;
  /**
   * The item's standing on the ledger, written by the plan-to-ledger
   * materializer (action-service.ts) on every sweep and on extend_plan:
   * the row it became, or why it could not (#416). Absent until the first
   * materialization.
   */
  ledger?: PlanItemLedger;
}

/**
 * What each plan kind needs before it becomes ledger work, in the words
 * the Grantmaker tools show. One text, so every agent reads the same rules
 * (#416: a plan item that quietly never became work is the failure this
 * exists to prevent).
 */
export const PLAN_KIND_RULES =
  "What each kind needs to become a priced ledger row (the tool result " +
  "and grant_overview report each item's standing as open, running, " +
  "done, cancelled, waiting, or blocked, with the reason): " +
  "propose: a node the graph does not hold in any wording (search first): " +
  "kind, text (the wording, neutral; a quantity's says what is measured, in " +
  "which population and unit) and a rationale " +
  "saying why the graph needs the node, in at least " +
  `${PROPOSAL_RATIONALE_MIN_CHARS} characters, since it is filed with the ` +
  "proposal as the mandate's public record. Nothing is filed until the mandate is live; " +
  "then it goes to the Contribution Reviewer as a contribution like " +
  "anyone's, shown as from a funded mandate, and its review is paid from " +
  "your escrow (cost_sheet: contribution_review_usd), so price it in. The " +
  "item waits while the review is pending, and is done when the proposal " +
  "is accepted: the Matcher settles the node's kind and canonical wording, " +
  "or lands it on a node the graph already holds under other words, and " +
  "the result names the node either way. An artifact (a list, a safety " +
  "case, a model, or one of another kind: knowledge not best held as " +
  "one claim, quantity or question) is proposed the same way, with kind " +
  "artifact, artifact_subtype list, timeline, safety_case, view, model or other, and in " +
  "text its specification: what it is for and what it covers. Give artifact_parts where you have " +
  "them; its Steward writes out the rest. The Matcher lands it on an " +
  "artifact the graph holds with the same specification, or it is minted, " +
  "and it stays an artifact. A rejected proposal is cancelled with the " +
  "Reviewer's reasons, as are the items that name it by claim_ref, and " +
  "your inbox carries the decision; a reworded proposal is a new item. Give the item a ref and other items may name it " +
  "as claim_ref in place of claim_id (and the mandate as scope_ref): they " +
  "wait for the review, take the node's id when it is accepted, and are " +
  "priced and run like any other item from then on. A proposed node is " +
  "assessed once accepted, as anyone's is: a propose item that no " +
  "assess, reassess or deepen item names gets a standard assess item for " +
  "its ref when the plan is stored, priced from your escrow like any " +
  "other. Give the propose item assess: false to propose a node without " +
  "assessing it (another mandate or the graph's own allocation may). " +
  "assess/reassess/deepen: an active node of any kind (claim, quantity, " +
  "question, or artifact; claim_id is the node's id, or claim_ref a proposal's ref). The item is a standing " +
  "order for one Steward pass: your mandate commissions it whole, like a " +
  "commission you make yourself, at budget_owls or, naming none, the " +
  "pass's current estimate on its tier (cost_sheet), on the variant you " +
  "name, standard or strong. Name it: an item that names none is stored " +
  "and commissioned as standard, and strong, which costs several times as " +
  "much, is bought only where you ask for it. " +
  "The budget is held against your mandate's pace and escrow while the pass " +
  "waits and runs, and what it does not spend comes back. Unlike " +
  "`commission`, which is placed now or refused, an order waits for " +
  "room: one the pace's window or your reserve leaves no room for reads " +
  "waiting, with its tier and the figures, and is placed by the first look " +
  "that finds room for it whole. Each look goes through the plan in order " +
  "and places every order the room covers: earlier items have first claim " +
  "on the pace's room, and an order that does not fit never holds the ones " +
  "after it. So a large order can be passed over while smaller ones after " +
  "it take the room, until room returns, you lower your reserve, give it a " +
  "smaller budget, or withdraw what is taking the room. One the " +
  "escrow cannot cover beside the budgets running work holds waits the " +
  "same way. One that could never fit, a budget above a steady pace's whole " +
  "window or above what the escrow could cover with every running budget " +
  "returned, reads blocked with the figures until you change the budget " +
  "or the variant, or the escrow is topped up. An item's work has " +
  "started once its pass is running; until then, whether it is waiting, " +
  "blocked, or commissioned and waiting its turn, and wherever it sits in " +
  "the plan, you can change its variant or budget_owls or withdraw it " +
  "(amend_plan_items, by the index the tool result and grant_overview " +
  "give), and a budget it already holds comes straight back. A pass that " +
  "is running or has run stays as it is. A node that " +
  "already has a pass paid for, by anyone, is not paid for twice: the " +
  "item is met when that pass finishes. Once per item: a finished pass " +
  "stays finished, whoever paid for it; add another item for another " +
  "pass. The pass records the kind's assessment: a " +
  "claim's verdict, a quantity's estimate, a question's standing and best " +
  "answer, an artifact's fidelity. assess on a node that already carries one reads done: reassess " +
  "is the ask for a fresh pass. deepen also releases the node's deferred " +
  "children into the queue (a claim's subclaims, a question's " +
  "subquestions, candidate answers and presuppositions) and orders a " +
  "first assessment for each direct child that carries no assessment and " +
  "is queued for a pass, at the same budget and variant, under the same " +
  "pace and escrow, including such children the node's own pass mints. A " +
  "child that already carries an assessment is never ordered a fresh pass " +
  "by a deepen item, however it came to be queued: that is a reassess " +
  "item on the child. The item's standing names the children it ordered " +
  "(children) and those it could not commission yet (children_waiting). " +
  "So price a deepen item as the node's pass plus one per unassessed " +
  "child. It goes one level. If the Steward parks a node after repeated " +
  "failures, the item reads cancelled and its budget is back in your escrow. " +
  "Order of work: ingests take far longer than passes (an extraction can " +
  "take hours, more when others queue ahead of it), so a pass placed at " +
  "once runs before the plan's sources are in the graph and judges without " +
  "them. Give an assess, reassess or deepen item after: the urls of the " +
  "plan's ingest items its node should be judged with. The item then waits, " +
  "placing nothing and holding no money, until every ingest it names has " +
  "been read, and is placed at the next look after (within minutes); its " +
  "standing says which ingests it is waiting for and until when. It waits " +
  `at most ${AFTER_INGESTS_MAX_WAIT_HOURS} hours from when it could first ` +
  "have been placed, so a stuck extraction cannot hold it forever: past " +
  "that its pass is placed without them, and a reassess item later is the " +
  "way to weigh them. Leave after off a pass whose node the sources do not " +
  "bear on, or that should run now regardless. " +
  "ingest: an http(s) url; executes in plan order from your escrow. It " +
  "extracts the document's claims and matches them to the graph, and " +
  "assesses none of the nodes it brings in: assess items buy that. A " +
  `document over ${DOCUMENT_MAX_DOWNLOAD_MB} MB is not fetched and the item fails (it ` +
  "would be held whole in the memory of the server every agent runs on, " +
  "which no budget bounds); read_page meets the same limit, so a URL it " +
  "reads is one an ingest can fetch. For a larger document, plan its " +
  "smaller forms instead: an HTML version, or its parts published " +
  "separately. An " +
  "optional focus scopes it: the extractor reads the whole document but " +
  "proposes only the claims bearing on the focus (premises those claims " +
  "rest on come in later, through their Stewards' decompositions). Use it " +
  "when the mandate wants one subject from documents that range wider; the " +
  "same URL can be ingested again later for another focus, or whole. " +
  "An item for a URL whose ingest already ran reads done, unless no reading " +
  "on record covers the document (one left proposals undecided, the " +
  "Extractor reported a problem with the document, or, at an arXiv abs " +
  "address, the abstract page was read rather than the paper): then the " +
  "item reads it again, once. " +
  "formalize and attempt_proof: mathematical claims; the mathematics " +
  "skill says when each becomes work. " +
  "sweep: a partition, the slug of a topic tag carrying enough live " +
  "claims to be swept on its own, or \"residual\" for the claims no such " +
  "tag covers; the item opens (or keeps) the partition's two sweep rows " +
  "(standard and strong readers, priced by the partition's assessed " +
  "nodes) and funds one from your escrow within the pace: the variant you " +
  "name, or without one the same marginal-return rule the platform's own " +
  "sweeps follow. The item is done when a sweep of the partition finishes " +
  "after it opened, whoever funded it; add another item for a re-sweep. A " +
  "sweep raises flags, and the passes the flags ask for are separate " +
  "rows, valued and funded like any other. Blocked when the deployment " +
  "runs no sweeps, or when the tag is too small to be its own partition.";

/**
 * The JSON schema of one plan item, as the Grantmaker's tools show it
 * (propose_mandate, adjust_plan, extend_plan, submit_plan). One schema, so
 * every mode of the mandate's agent proposes the same shape. PLAN_KIND_RULES
 * is not in it: each tool carries those rules once, on its own description
 * or its items array (#692).
 */
export const PLAN_ITEM_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [
        "propose",
        "assess",
        "reassess",
        "deepen",
        "ingest",
        "formalize",
        "attempt_proof",
        "sweep",
      ],
    },
    claim_id: {
      type: "string",
      description:
        "Required for every kind but propose, ingest and sweep, unless claim_ref is given: " +
        "the node's id, as a tool result gave it.",
    },
    claim_ref: {
      type: "string",
      description:
        "In place of claim_id, for a node the graph does not hold yet: the ref of a propose item in this plan.",
    },
    ref: {
      type: "string",
      description:
        "propose only, optional: a short label for the proposal (lowercase letters, digits, hyphens; " +
        "at most 40 characters), unique in the plan, for claim_ref and scope_ref to name.",
    },
    kind: {
      type: "string",
      enum: [...NODE_KINDS],
      description:
        "Required for propose: the kind you propose. The Matcher settles the kind of a claim, quantity or question; " +
        "an artifact stays an artifact.",
    },
    artifact_subtype: {
      type: "string",
      enum: [...ARTIFACT_SUBTYPES],
      description:
        "Required for propose with kind artifact: which kind of artifact, list, timeline, safety_case, view (content in a stated form, for another program to read), model, or other (any other kind).",
    },
    artifact_parts: {
      type: "object",
      additionalProperties: true,
      description:
        "propose with kind artifact, optional, for a list, a timeline, a safety case or a view: parts of the artifact's suggested structure, where you have them; its Steward " +
        "writes what you leave out. A list: purpose and inclusion together, with exclusion, ordering, entry_description and entry_fields optional. " +
        "A timeline: purpose, span and inclusion together, with exclusion and entry_description optional. " +
        "A safety case: conclusion_claim_id, framework, not_covered, and system, deployment, standard and standard_of together. " +
        "A view: json_schema, the JSON Schema its content is to match. " +
        "A model or other is proposed by its title alone, with no parts.",
    },
    assess: {
      type: "boolean",
      description:
        "propose only, optional: false to propose the node without assessing it. By default a proposal " +
        "no other item assesses gets a standard assess item when the plan is stored.",
    },
    text: {
      type: "string",
      maxLength: PROPOSAL_TEXT_MAX_CHARS,
      description:
        "Required for propose: the wording you propose, neutral, presupposing no more than it must. For an artifact, its " +
        "specification: what it is for and what it covers.",
    },
    partition: {
      type: "string",
      description:
        "Required for sweep: the topic tag's slug, as graph reads return " +
        "it, or \"residual\".",
    },
    url: {
      type: "string",
      description: "Required for ingest; the source URL to extract and match.",
    },
    focus: {
      type: "string",
      description:
        "ingest only, optional: the subject to read the document for, in " +
        "your words (e.g. \"the author's claims about grid reliability and " +
        "electricity prices\"). Omit to extract the whole document.",
    },
    rationale: { type: "string" },
    variant: {
      type: "string",
      enum: ["standard", "max", "strong"],
      description:
        "attempt_proof: the solver's effort variant, standard or max. " +
        "sweep, optional: the reader, standard or strong; omit for the " +
        "marginal-return rule. assess, reassess, deepen: the Steward's " +
        "model, standard or strong; an item that names none is stored and " +
        "commissioned as standard.",
    },
    after: {
      type: "array",
      items: { type: "string" },
      description:
        "assess, reassess, deepen, optional: the urls of ingest items in " +
        "this plan (this call's items or the plan's existing ones) that " +
        "this pass should read. The item waits until each has been read, " +
        `or for at most ${AFTER_INGESTS_MAX_WAIT_HOURS} hours, before its ` +
        "pass is placed.",
    },
    brief: {
      type: "string",
      description:
        "assess, reassess, deepen, optional: what the Steward should look " +
        "at: the question, never the answer wanted, and never the mandate " +
        "or its mission. It reaches the node's Steward as a message, as a " +
        "commission's brief does, and joins the node's inbox where a pass " +
        "is already paid for. It is public with the plan. A deepen item's " +
        "goes to the node, not to the children it orders. The rationale is " +
        "the plan's public reason and is not sent to the Steward.",
    },
    budget_owls: {
      type: "number",
      description:
        "assess, reassess, deepen, optional: the budget of each pass the " +
        "item commissions, in owls, held against your mandate's pace and " +
        "escrow until the pass settles. Omit for the pass's current " +
        "estimate on its variant (cost_sheet). A deepen item's budget is " +
        "per pass: the node's, and each child's it orders.",
    },
    is_calibration: {
      type: "boolean",
      description:
        "attempt_proof only: a calibration run on a settled problem.",
    },
    lifetime_cap_owls: {
      type: "number",
      description:
        "attempt_proof only: raise this claim's lifetime attempt spend " +
        "above the policy key (bounded at twice it).",
    },
  },
  required: ["action", "rationale"],
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PLAN_ACTIONS = new Set<PlanItem["action"]>([
  "propose",
  "assess",
  "reassess",
  "deepen",
  "ingest",
  "formalize",
  "attempt_proof",
  "sweep",
]);

/** A sweep item's partition: a tag slug's shape, or the residual bucket. */
const PARTITION_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The mechanical check every plan goes through before it is recorded: a
 * known action, an http(s) url for an ingest, a claim id for everything
 * else. Returns the problem in the agent's words, or null when the items
 * are well-formed. Whether the ids are REAL is the ledger's business (a
 * missing claim blocks the item there, with the reason). A claim_ref must
 * name a propose item among `items` or in `knownRefs`, the refs of the plan
 * these items are joining (extend_plan, adjust_plan).
 *
 * An item whose kind belongs to a feature this deployment has switched off
 * (llm/tools/feature-tools.ts, ACTION_FEATURES) is refused here, with the
 * reason: nothing could carry the work out, and a plan that held it would
 * open a row that spends on a pass that cannot proceed. `config` is the
 * deployment's unless a test passes one.
 */
export function validatePlanItems(
  items: readonly PlanItem[],
  knownRefs: readonly string[] = [],
  config?: FeaturesConfig,
  /** The ingest urls of the plan these items join, which `after` may name. */
  knownIngestUrls: readonly string[] = []
): string | null {
  const refs = new Set(knownRefs);
  const ingestUrls = new Set(knownIngestUrls);
  for (const item of items) {
    if (item && typeof item === "object" && item.action === "ingest" && typeof item.url === "string") {
      ingestUrls.add(item.url);
    }
  }
  for (const item of items) {
    if (!item || typeof item !== "object" || item.action !== "propose" || item.ref == null) continue;
    if (typeof item.ref !== "string" || !REF_RE.test(item.ref)) {
      return `a propose item's ref is a label of at most 40 lowercase letters, digits and hyphens (got: ${String(item.ref)})`;
    }
    if (refs.has(item.ref)) return `the ref "${item.ref}" is already used by another propose item in this plan`;
    refs.add(item.ref);
  }
  for (const item of items) {
    if (!item || typeof item !== "object") return "each plan item must be an object";
    if (!PLAN_ACTIONS.has(item.action)) {
      return `unknown plan action "${String(item.action)}" (one of ${[...PLAN_ACTIONS].join(", ")})`;
    }
    const unavailable = actionUnavailable(item.action, config);
    if (unavailable) return `${unavailable}. Leave it out of the plan.`;
    if (typeof item.rationale !== "string" || !item.rationale.trim()) {
      return `${item.action} item needs a rationale`;
    }
    if (item.action === "propose") {
      if (!(NODE_KINDS as readonly unknown[]).includes(item.kind)) {
        return `propose item needs a kind: ${NODE_KINDS.join(", ")} (got: ${String(item.kind ?? "none")})`;
      }
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) return "propose item needs text: the wording you propose, an artifact's specification, or a model's or other artifact's title";
      if (text.length > PROPOSAL_TEXT_MAX_CHARS) {
        return `a propose item's text is over ${PROPOSAL_TEXT_MAX_CHARS} characters: a node's wording or an artifact's specification, not an essay`;
      }
      if (item.kind === "artifact") {
        const parsed = proposedArtifactSchema.safeParse({
          subtype: item.artifact_subtype,
          ...(item.artifact_parts != null ? { parts: item.artifact_parts } : {}),
        });
        if (!parsed.success) {
          return (
            `a propose item for an artifact needs artifact_subtype (${ARTIFACT_SUBTYPES.join(" or ")}), and artifact_parts, ` +
            `where given, in that kind's shape: ` +
            parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")
          );
        }
      } else if (item.artifact_subtype !== undefined || item.artifact_parts !== undefined) {
        return "artifact_subtype and artifact_parts belong to a propose item for an artifact (kind artifact)";
      }
      if (item.rationale.trim().length < PROPOSAL_RATIONALE_MIN_CHARS) {
        return (
          `a propose item's rationale is filed with the proposal as its public record: say why the ` +
          `graph needs the node, in at least ${PROPOSAL_RATIONALE_MIN_CHARS} characters`
        );
      }
    } else if (item.action === "ingest") {
      if (!item.url || !/^https?:\/\//.test(item.url)) {
        return `ingest item needs an http(s) url (got: ${item.url ?? "none"})`;
      }
      if (item.focus !== undefined && item.focus !== null && typeof item.focus !== "string") {
        return "an ingest item's focus must be text";
      }
    } else if (item.action === "sweep") {
      const partition = typeof item.partition === "string" ? item.partition.trim().toLowerCase() : "";
      if (!partition || !PARTITION_RE.test(partition)) {
        return (
          `sweep item needs a partition: a topic tag's slug or "residual" ` +
          `(got: ${item.partition ?? "none"})`
        );
      }
      if (item.variant !== undefined && item.variant !== null && item.variant !== "standard" && item.variant !== "strong") {
        return `a sweep item's variant is standard or strong (got: ${String(item.variant)})`;
      }
    }
    if (item.action === "assess" || item.action === "reassess" || item.action === "deepen") {
      if (item.variant !== undefined && item.variant !== null && item.variant !== "standard" && item.variant !== "strong") {
        return `${item.action === "assess" ? "an" : "a"} ${item.action} item's variant is standard or strong (got: ${String(item.variant)})`;
      }
      if (
        item.budget_owls !== undefined && item.budget_owls !== null &&
        !(typeof item.budget_owls === "number" && Number.isFinite(item.budget_owls) && item.budget_owls > 0)
      ) {
        return `${item.action === "assess" ? "an" : "a"} ${item.action} item's budget_owls is a number of owls above zero (got: ${String(item.budget_owls)}); omit it for the pass's estimate`;
      }
      if (item.after !== undefined && item.after !== null) {
        if (!Array.isArray(item.after) || item.after.length > AFTER_MAX_URLS) {
          return `an item's after is a list of at most ${AFTER_MAX_URLS} urls of ingest items in the plan`;
        }
        for (const url of item.after) {
          if (typeof url !== "string" || !ingestUrls.has(url.trim())) {
            return (
              `${item.action === "assess" ? "an" : "a"} ${item.action} item's after names ${String(url)}, which is ` +
              `not the url of an ingest item in this plan: after waits for the plan's own ingests, by their exact url`
            );
          }
        }
      }
      if (item.brief !== undefined && item.brief !== null && typeof item.brief !== "string") {
        return `${item.action === "assess" ? "an" : "a"} ${item.action} item's brief must be text`;
      }
    } else if (item.after !== undefined && item.after !== null) {
      return `after is for assess, reassess and deepen items: a ${item.action} item does not wait for ingests`;
    } else if (item.brief !== undefined && item.brief !== null) {
      return `brief is for assess, reassess and deepen items: a ${item.action} item sends no message to a Steward`;
    }
    if (item.action === "propose" || item.action === "ingest" || item.action === "sweep") {
      // Checked above.
    } else if (item.claim_ref && !item.claim_id) {
      if (!refs.has(item.claim_ref)) {
        return `${item.action} item's claim_ref "${String(item.claim_ref)}" names no propose item in this plan`;
      }
      if (item.action === "attempt_proof" && item.variant === "strong") {
        return "an attempt_proof item's variant is standard or max";
      }
    } else if (!item.claim_id || !UUID_RE.test(item.claim_id)) {
      return (
        `${item.action} item needs a claim_id from your survey results, or the claim_ref of a ` +
        `propose item for a node the graph does not hold yet`
      );
    } else if (item.action === "attempt_proof" && item.variant === "strong") {
      return "an attempt_proof item's variant is standard or max";
    }
  }
  return null;
}

/**
 * The stored form of validated plan items: every field PlanItem defines
 * and nothing else (#684). One function on every path that writes a plan
 * (submit_plan, extend_plan, adjust_plan), so a field the schema offers is
 * never dropped on one of them: an ingest's focus was, on two, and a scoped
 * ingest silently became a whole-document one. A blank focus is no focus.
 */
/**
 * Who adds items to a plan, by the path that wrote them:
 *   grantmaker_draft     the Grantmaker's draft in the granting conversation
 *                        (propose_mandate), funded as drafted
 *   grantmaker_planning  the planning pass that drafts a plan for approval
 *                        (submit_plan)
 *   grantmaker_chat      the Grantmaker in the funder's management chat
 *                        (adjust_plan), with the funder present
 *   grantmaker_review    the Grantmaker's own review pass (extend_plan,
 *                        adjust_plan), whatever woke it: a lookout's flag, a
 *                        check-in, a settled run
 */
export const PLAN_ITEM_AUTHORS = [
  "grantmaker_draft",
  "grantmaker_planning",
  "grantmaker_chat",
  "grantmaker_review",
] as const;
export type PlanItemAuthor = (typeof PLAN_ITEM_AUTHORS)[number];

const ASSESSING_ACTIONS = new Set(["assess", "reassess", "deepen"]);

/**
 * A proposed node is assessed once accepted, by default, wherever it was
 * proposed (docs/accounts.md, "Proposing a node"; docs/allocation.md). For
 * each propose item with a ref that no assessing item in `items` names (by
 * claim_ref, or by the node id the proposal already became), and that does
 * not say assess: false, an assess item for the ref is added after it,
 * standard tier, priced from the escrow like any other. Items are judged as
 * the author passed them, before normalization drops what is the
 * materializer's to write.
 */
export function withProposalsAssessed(items: readonly PlanItem[]): PlanItem[] {
  const assessed = new Set<string>();
  for (const it of items) {
    if (!ASSESSING_ACTIONS.has(it.action)) continue;
    if (it.claim_ref) assessed.add(`ref:${it.claim_ref}`);
    if (it.claim_id) assessed.add(`id:${it.claim_id}`);
  }
  const out: PlanItem[] = [];
  for (const original of items) {
    // A proposal with no ref is given one from its wording, so the item that
    // assesses it can name it.
    const it =
      original.action === "propose" && !original.ref && original.assess !== false && original.text
        ? { ...original, ref: `p-${createHash("sha256").update(String(original.text).trim()).digest("hex").slice(0, 12)}` }
        : original;
    out.push(it);
    if (it.action !== "propose" || !it.ref || it.assess === false) continue;
    if (assessed.has(`ref:${it.ref}`) || (it.claim_id && assessed.has(`id:${it.claim_id}`))) continue;
    assessed.add(`ref:${it.ref}`);
    out.push({
      action: "assess",
      claim_ref: it.ref,
      variant: "standard",
      rationale:
        "The proposed node's first assessment, which a proposal gets once it is accepted unless the propose " +
        "item says assess: false.",
    });
  }
  return out;
}

/** Who wrote a set of items, when, and in which run (normalizePlanItems). */
export interface PlanItemStamp {
  by: PlanItemAuthor;
  /** Defaults to now. */
  at?: Date;
  /** Defaults to the run open in the usage context, if any. */
  runId?: string | null;
}

export function normalizePlanItems(items: readonly PlanItem[], stamp?: PlanItemStamp): PlanItem[] {
  const at = stamp ? (stamp.at ?? new Date()).toISOString() : null;
  const runId = stamp ? (stamp.runId !== undefined ? stamp.runId : getUsageContext().runId ?? null) : null;
  return withProposalsAssessed(items).map((it) => {
    const focus = it.action === "ingest" && typeof it.focus === "string" ? it.focus.trim() : "";
    const partition =
      it.action === "sweep" && typeof it.partition === "string" ? it.partition.trim().toLowerCase() : "";
    const propose = it.action === "propose";
    return {
      action: it.action,
      rationale: String(it.rationale ?? ""),
      // A propose item's claim_id and contribution_id are the materializer's
      // to write, never the plan's author's.
      ...(it.claim_id && !propose ? { claim_id: it.claim_id } : {}),
      ...(it.claim_ref && !it.claim_id && !propose ? { claim_ref: it.claim_ref } : {}),
      ...(propose
        ? {
            kind: it.kind,
            text: String(it.text).trim(),
            // An artifact's kind of artifact and any parts it gave (§II.6).
            ...(it.kind === "artifact" && it.artifact_subtype ? { artifact_subtype: it.artifact_subtype } : {}),
            ...(it.kind === "artifact" && it.artifact_parts ? { artifact_parts: it.artifact_parts } : {}),
            ...(it.ref ? { ref: it.ref } : {}),
            ...(it.assess === false ? { assess: false } : {}),
          }
        : {}),
      ...(it.url ? { url: it.url } : {}),
      ...(focus ? { focus } : {}),
      ...(partition ? { partition } : {}),
      // A stewarding item always says its tier (#956): standard when its
      // author names none, written here so nothing later has to guess.
      ...(["assess", "reassess", "deepen"].includes(it.action)
        ? { variant: it.variant === "strong" ? "strong" : "standard" }
        : it.variant
          ? { variant: it.variant }
          : {}),
      ...(["assess", "reassess", "deepen"].includes(it.action) && Number(it.budget_owls) > 0
        ? { budget_owls: Number(it.budget_owls) }
        : {}),
      ...(["assess", "reassess", "deepen"].includes(it.action) && Array.isArray(it.after) && it.after.length > 0
        ? { after: [...new Set(it.after.map((u) => String(u).trim()).filter(Boolean))] }
        : {}),
      ...(["assess", "reassess", "deepen"].includes(it.action) && typeof it.brief === "string" && it.brief.trim()
        ? { brief: it.brief.trim() }
        : {}),
      ...(it.is_calibration !== undefined ? { is_calibration: !!it.is_calibration } : {}),
      ...(it.lifetime_cap_owls !== undefined ? { lifetime_cap_owls: Number(it.lifetime_cap_owls) } : {}),
      // The writer's stamp; whatever the author put in these fields is dropped.
      ...(stamp ? { added_by: stamp.by, added_at: at!, ...(runId ? { added_run_id: runId } : {}) } : {}),
    };
  });
}

export type CreateGrantResult =
  | { ok: true; grant: Grant }
  | {
      ok: false;
      code: "INSUFFICIENT_OWLS" | "SCOPE_REQUIRED" | "CLAIM_NOT_FOUND" | "BAD_POLICY";
      message: string;
    };

/** Create and fund a grant. The escrow happens here — funding is the act. */
export async function createGrant(input: {
  funderUserId: string;
  name: string;
  policy: string;
  budgetOwls: number;
  scopeClaimId?: string | null;
  scopeQuery?: string | null;
}): Promise<CreateGrantResult> {
  if (!GRANT_POLICIES.includes(input.policy as GrantPolicy)) {
    return {
      ok: false,
      code: "BAD_POLICY",
      message: `Policy must be one of: ${GRANT_POLICIES.join(", ")}`,
    };
  }
  if (!input.scopeClaimId && !input.scopeQuery?.trim()) {
    return {
      ok: false,
      code: "SCOPE_REQUIRED",
      message: "A grant needs a scope: a claim (subtree) and/or a topic query",
    };
  }
  if (input.scopeClaimId) {
    const [claim] = await rawQuery<{ id: string }>(
      `SELECT id FROM claims WHERE id = $1 AND state = 'active'`,
      [input.scopeClaimId]
    );
    if (!claim) {
      // A merged node names its survivor (#884).
      const merged = await mergedAliasRefusal(input.scopeClaimId);
      return {
        ok: false,
        code: "CLAIM_NOT_FOUND",
        message: merged?.message ?? "Scope claim not found or not active",
      };
    }
  }

  const db = getDb();
  const budgetMicro = owlsToMicroUsd(input.budgetOwls);
  const [job] = await db
    .insert(budgetJobs)
    .values({
      userId: input.funderUserId,
      kind: "grant",
      claimId: input.scopeClaimId ?? null,
      budgetMicroUsd: 0,
      status: "running",
      sensitivityLabel: currentLabel(),
    })
    .returning();

  // Escrow behind the balance guard, under the owl-balance lock (same
  // shape as chargeOwls).
  const held = await withOwlBalanceLock(input.funderUserId, (tx) =>
    tx.query<{ id: string }>(
      `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, job_id)
       SELECT $1, $2, 'escrow_hold', $3
        WHERE (SELECT COALESCE(SUM(amount_micro_usd), 0)
                 FROM owl_ledger WHERE user_id = $1) >= $4
       RETURNING id`,
      [input.funderUserId, -budgetMicro, job!.id, budgetMicro]
    )
  );
  if (held.length === 0) {
    await db.delete(budgetJobs).where(eq(budgetJobs.id, job!.id));
    return {
      ok: false,
      code: "INSUFFICIENT_OWLS",
      message: `Funding this grant takes ${input.budgetOwls} owls and your balance can't cover it`,
    };
  }
  await db
    .update(budgetJobs)
    .set({ budgetMicroUsd: budgetMicro })
    .where(eq(budgetJobs.id, job!.id));

  const [grant] = await db
    .insert(grants)
    .values({
      funderUserId: input.funderUserId,
      // The label of the request that creates the mandate (src/labels.ts).
      sensitivityLabel: currentLabel(),
      budgetJobId: job!.id,
      name: input.name,
      scopeClaimId: input.scopeClaimId ?? null,
      scopeQuery: input.scopeQuery?.trim() || null,
      policy: input.policy,
      // The agent policy plans first and spends nothing until approval.
      status: input.policy === "agent" ? "planning" : "active",
    })
    .returning();
  // Its first sitting (the planning pass, or an active mandate's first
  // review) opens now, not at the next sweep (never throws).
  const { openMandateFirstSitting } = await import("./action-service.js");
  await openMandateFirstSitting(grant!.id);
  return { ok: true, grant: grant! };
}

/** Approve a grantor agent's proposed plan; its work is commissioned at once. */
export async function approveGrantPlan(input: {
  grantId: string;
  funderUserId: string;
}): Promise<
  | { ok: true; grant: Grant }
  | { ok: false; code: "NOT_FOUND" | "NOT_PENDING"; message: string }
> {
  const db = getDb();
  const [grant] = await db
    .select()
    .from(grants)
    .where(eq(grants.id, input.grantId))
    .limit(1);
  if (!grant || grant.funderUserId !== input.funderUserId) {
    return { ok: false, code: "NOT_FOUND", message: "Grant not found" };
  }
  if (grant.status !== "pending_approval") {
    return {
      ok: false,
      code: "NOT_PENDING",
      message: `Grant is ${grant.status}; only a proposed plan can be approved`,
    };
  }
  const [updated] = await db
    .update(grants)
    .set({ status: "active", updatedAt: new Date() })
    .where(eq(grants.id, grant.id))
    .returning();
  // The plan is live: its proposals are filed and its standing orders placed
  // now, not a sweep later (never throws; the sweep retries).
  const { materializeLivePlan, openMandateFirstSitting } = await import("./action-service.js");
  await materializeLivePlan(grant.id);
  // And its Grantmaker's first sitting opens now, not at the next sweep.
  await openMandateFirstSitting(grant.id);
  return { ok: true, grant: updated! };
}

/** Cancel a grant: stop the mandate and refund the unspent budget. */
export async function cancelGrant(input: {
  grantId: string;
  funderUserId: string;
}): Promise<
  | { ok: true; refundedMicroUsd: number }
  | { ok: false; code: "NOT_FOUND" | "NOT_CANCELLABLE"; message: string }
> {
  const db = getDb();
  const [grant] = await db
    .select()
    .from(grants)
    .where(eq(grants.id, input.grantId))
    .limit(1);
  if (!grant || grant.funderUserId !== input.funderUserId) {
    return { ok: false, code: "NOT_FOUND", message: "Grant not found" };
  }
  if (grant.status === "completed" || grant.status === "cancelled") {
    return {
      ok: false,
      code: "NOT_CANCELLABLE",
      message: `Grant is ${grant.status}`,
    };
  }
  await db
    .update(grants)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(eq(grants.id, grant.id));
  const [job] = await db
    .select()
    .from(budgetJobs)
    .where(eq(budgetJobs.id, grant.budgetJobId))
    .limit(1);
  let refunded = 0;
  if (job) {
    await db
      .update(budgetJobs)
      .set({ status: "cancelled", completedAt: new Date() })
      .where(eq(budgetJobs.id, job.id));
    refunded = await refundUnspentBudget({
      id: job.id,
      userId: job.userId,
      budgetMicroUsd: Number(job.budgetMicroUsd),
    });
  }
  await (await import("./gate-handoff.js")).offerMandateBelow(grant.id);
  return { ok: true, refundedMicroUsd: refunded };
}

export async function listGrants(
  funderUserId: string,
  opts: { status?: string; offset?: number; limit?: number } = {}
): Promise<{ rows: Grant[]; total: number }> {
  const db = getDb();
  const where = opts.status
    ? and(eq(grants.funderUserId, funderUserId), eq(grants.status, opts.status))
    : eq(grants.funderUserId, funderUserId);
  const [rows, counted] = await Promise.all([
    db
      .select()
      .from(grants)
      .where(where)
      .orderBy(desc(grants.createdAt))
      .limit(Math.min(100, Math.max(1, opts.limit ?? 50)))
      .offset(Math.max(0, opts.offset ?? 0)),
    db.select({ n: count() }).from(grants).where(where),
  ]);
  return { rows, total: Number(counted[0]?.n ?? 0) };
}

export async function getGrant(grantId: string): Promise<Grant | null> {
  const db = getDb();
  const [grant] = await db
    .select()
    .from(grants)
    .where(eq(grants.id, grantId))
    .limit(1);
  return grant ?? null;
}

/**
 * The funding behind a funded assessment, for the §VI.3 disclosure on public
 * surfaces. A mandate is named by its title and linked, so a reader can see
 * who funded it, what they declared, and what else it bought: the title is
 * the Grantmaker's, held to be neutral and faithful (docs/allocation.md,
 * "Who funds a mandate"), never the funder's message. A reader's order is
 * described, not named. Never shown to the agents that judge.
 */
export async function getFundingLabelForJob(
  jobId: string
): Promise<{
  type: "grant" | "user_order" | "job";
  label: string;
  mandate?: { id: string; title: string };
  /** The stake a private graph's owner declared in the answer, where a mandate there paid (constitution §VIII.5). */
  stake?: string;
} | null> {
  const [grant] = await rawQuery<{ id: string; title: string; public: boolean }>(
    `SELECT id, COALESCE(mandate->>'title', name) AS title,
            (directed_in_public
             OR status IN ('active', 'completed', 'cancelled')
             OR mandate->>'origin' IN ('deep_decomposition', 'assess_text')) AS public
       FROM grants WHERE budget_job_id = $1`,
    [jobId]
  );
  if (grant) {
    return {
      type: "grant",
      label: "a funded mandate",
      ...(grant.public ? { mandate: { id: grant.id, title: grant.title } } : {}),
    };
  }
  const [order] = await rawQuery<{ id: string }>(
    `SELECT id FROM assessment_orders WHERE id = $1`,
    [jobId]
  );
  if (order) return { type: "user_order", label: "a reader's assessment order" };
  const [job] = await rawQuery<{ kind: string }>(
    `SELECT kind FROM budget_jobs WHERE id = $1`,
    [jobId]
  );
  if (job) return { type: "job", label: `a funded ${job.kind.replace(/_/g, " ")} job` };
  // A job this reader cannot read. Where a private graph paid, it is shown as its owner chose.
  const { privateFunderOfJob } = await import("./public-funding-service.js");
  const funder = await privateFunderOfJob(jobId);
  return funder && { type: "grant", label: `a mandate in ${funder.shown_as}`, ...(funder.stake ? { stake: funder.stake } : {}) };
}

/**
 * A grant's money as every mandate report counts it (grantEscrowBreakdown,
 * #849): get_grant, get_mandate and get_mandate_allocation all read it from
 * here, so the three cannot disagree. `held` is what running or waiting work
 * has committed and not yet spent.
 */
async function grantMoney(grant: Grant): Promise<{ budget: number; spent: number; held: number; jobStatus: string | null }> {
  const db = getDb();
  const [job] = await db
    .select()
    .from(budgetJobs)
    .where(eq(budgetJobs.id, grant.budgetJobId))
    .limit(1);
  if (!job) return { budget: 0, spent: 0, held: 0, jobStatus: null };
  const escrow = await grantEscrowBreakdown({ id: grant.id, budgetJobId: job.id });
  return { budget: Number(job.budgetMicroUsd), spent: escrow.spent, held: escrow.held, jobStatus: job.status };
}

/**
 * One grant in the funder's list: enough to choose it. get_grant has the
 * plan and the assessments it bought.
 */
export async function serializeGrantRow(grant: Grant) {
  return grantRow(grant, await grantMoney(grant));
}

function grantRow(grant: Grant, money: { budget: number; spent: number; held: number; jobStatus: string | null }) {
  const items = ((grant.plan as { items?: unknown[] } | null)?.items ?? []).length;
  return {
    id: grant.id,
    name: grant.name,
    title: (grant.mandate as { title?: string } | null)?.title ?? grant.name,
    policy: grant.policy,
    status: grant.status,
    budget_owls: microUsdToOwls(money.budget),
    spent_owls: microUsdToOwls(Math.min(money.spent, money.budget)),
    held_owls: microUsdToOwls(money.held),
    budget_status: money.jobStatus,
    budget_job_id: grant.budgetJobId,
    plan_items: items,
    page_url: mandatePageUrl(grant.id),
    funder_url: mandateFunderUrl(grant.id),
    created_at: grant.createdAt?.toISOString(),
    updated_at: grant.updatedAt?.toISOString(),
  };
}

/**
 * serializeGrantRow for a list, in two statements whatever its length: the
 * jobs and their escrows (grantEscrowBreakdowns). GET /grants used to read
 * three statements per grant, and the Ask section's sidebar reads it on
 * every page.
 */
export async function serializeGrantRows(list: Grant[]) {
  if (list.length === 0) return [];
  const [jobs, escrows] = await Promise.all([
    getDb().select().from(budgetJobs).where(inArray(budgetJobs.id, list.map((g) => g.budgetJobId))),
    // Spent as every mandate report counts it (grantEscrowBreakdown, #849).
    grantEscrowBreakdowns(list.map((g) => ({ id: g.id, budgetJobId: g.budgetJobId }))),
  ]);
  const jobOf = new Map(jobs.map((j) => [j.id, j]));
  return list.map((grant) => {
    const job = jobOf.get(grant.budgetJobId);
    const escrow = escrows.get(grant.id);
    return grantRow(
      grant,
      job && escrow
        ? { budget: Number(job.budgetMicroUsd), spent: escrow.spent, held: escrow.held, jobStatus: job.status }
        : { budget: 0, spent: 0, held: 0, jobStatus: null }
    );
  });
}

/**
 * Dashboard payload: live spend, progress, and the claims this grant
 * touched. By default a summary (mandate-service.ts, shapeMandateDetail):
 * the plan's items a page at a time, each with its index, state and who
 * added it, and the funded assessments cut to list_limit, with
 * `collections` giving each whole length; `detail: "full"` is everything.
 */
export async function serializeGrant(grant: Grant, opts: DetailOptions = {}) {
  const money = await grantMoney(grant);
  const { spent, budget } = money;

  // What the grant actually bought: assessments stamped with its job id.
  const funded = await rawQuery<{
    claim_id: string;
    text: string;
    status: string;
    assessed_at: Date;
  }>(
    `SELECT a.claim_id, c.text, a.status, a.assessed_at
       FROM assessments a JOIN claims c ON c.id = a.claim_id
      WHERE a.funded_by_job_id = $1
      ORDER BY a.assessed_at DESC
      LIMIT 50`,
    [grant.budgetJobId]
  );

  const plan = grant.plan as { strategy?: string; items?: PlanItem[] } | null;
  const described = describePlanItems(plan?.items ?? [], grant.planCursor);
  const page = pagePlanItems(described, opts);
  const assessments = cutList(funded, opts);
  const detail = opts.detail ?? "summary";

  return {
    id: grant.id,
    name: grant.name,
    policy: grant.policy,
    status: grant.status,
    scope_claim_id: grant.scopeClaimId,
    scope_query: grant.scopeQuery,
    budget_owls: microUsdToOwls(budget),
    // Counted as get_mandate and get_mandate_allocation count them.
    spent_owls: microUsdToOwls(Math.min(spent, budget)),
    held_owls: microUsdToOwls(money.held),
    budget_status: money.jobStatus,
    budget_job_id: grant.budgetJobId,
    page_url: mandatePageUrl(grant.id),
    funder_url: mandateFunderUrl(grant.id),
    plan: plan ? { ...plan, items: page.items } : null,
    plan_cursor: grant.planCursor,
    plan_item_counts: countStates(described),
    funded_assessments: assessments.list.map((f) => ({
      claim_id: f.claim_id,
      text: f.text,
      status: f.status,
      assessed_at: f.assessed_at?.toISOString(),
    })),
    detail,
    collections: { plan_items: page.size, funded_assessments: assessments.size },
    ...(detail === "summary"
      ? {
          detail_note:
            "Summary: the plan's items a page at a time (items_offset, items_limit, items_state), " +
            "the funded assessments cut to list_limit; detail=full for everything. get_mandate " +
            "and get_mandate_work read the same mandate in more ways.",
        }
      : {}),
    created_at: grant.createdAt?.toISOString(),
    updated_at: grant.updatedAt?.toISOString(),
  };
}
