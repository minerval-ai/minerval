/**
 * The lookout tools (docs/allocation.md, "Lookouts"): posting, reading,
 * changing and poking standing watches, and the feeds they follow. One set,
 * the same for every agent that has it: the lookouts a run acts on are its
 * poster's, the mandate a mandate's run works for or the node a Steward's
 * pass is on, and the executor is told which (LookoutPoster). A lookout
 * posted for one never answers to the other: a mandate's lookouts are its
 * Grantmaker's to change, and a node's are that node's own Steward's (Part
 * VII: only the owner writes), so a Steward is refused another node's
 * lookout and every mandate's, and a mandate's agents every node's.
 *
 * Money. A lookout's runs, and what it commissions within its limit, are
 * paid from its poster's money. A mandate's lookout is paid from the
 * mandate's escrow run by run, within its pace (fundGrantSelfActions), and
 * has no fund. A node's lookout is paid from a fund its Steward puts up
 * from the budget of the pass that posts it (services/lookout-fund.ts),
 * since a pass's budget ends with the pass and the watch outlives it. The
 * description says both, as facts about the money, and the result says
 * which happened. Nothing here names who pays a Steward's pass
 * (spend-tools.ts): the Steward knows its budget, never its mandate.
 *
 * Who has these tools:
 *  - The Grantmaker (management chat and review pass), for its mandate.
 *  - Every kind of Steward (claim-steward.ts: claims, quantities,
 *    questions, artifacts), for its node.
 *  - Program officers have the reads (list_lookouts, lookout_report,
 *    feed_report) on their mandate's lookouts and not the writes: Jackson's
 *    direction that only the Grantmaker changes its own mandate, of which
 *    its lookouts are part (§VI.3).
 * Left out, each because a lookout needs an inbox for what it raises and
 * does not pay for (a mandate's or a node's), and its run has neither:
 *  - the Curator, the Consistency Checker, Audit, the Contribution
 *    Reviewer, the Dispute Arbitrator, the Redactor, the Researcher, the
 *    Matcher, the Extractor and the Request Matcher;
 *  - a Correspondent, whose run is a mandate's but whose mandate's lookouts
 *    are its Grantmaker's;
 *  - a lookout itself, which is its poster's instrument and changes only
 *    its own feeds' rules (set_feed_rule, feed-tools.ts).
 * feed_items, which every agent has, reads any lookout's items by its id.
 *
 * Null-delegate convention: executeLookoutTool returns null for any other
 * tool name, so an agent wires it with one spread and one early return.
 */
import type Anthropic from "@anthropic-ai/sdk";
import {
  createLookout,
  updateLookout,
  summarizeLookouts,
  summarizeNodeLookouts,
  listLookoutFlags,
  listNodeLookouts,
  lookoutPrecision,
  queueLookoutEvent,
  getLookout,
  LOOKOUT_BOUNDS,
  LOOKOUT_TRIGGER_KINDS,
  type LookoutRow,
} from "../../services/lookout-service.js";
import {
  addFeed,
  feedReport,
  getFeed,
  updateFeed,
  FEED_BOUNDS,
  FEED_WAKE_RULES,
  type FeedRuleInput,
} from "../../services/feed-service.js";
import {
  addToLookoutFund,
  lookoutFundLeftMicroUsd,
  lookoutRunCostMicroUsd,
} from "../../services/lookout-fund.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import { executeReadListing, getReadListingToolDefinition } from "./feed-tools.js";
import { debitRunBudget, runBudgetLeft, runPayer } from "../run-funding.js";
import { STANDING_ORDER_RETRY_MINUTES } from "../../services/standing-order-service.js";
import { COMMISSION_WINDOW_MAX_HOURS } from "../../services/lookout-window.js";

type Tool = Anthropic.Tool;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whose lookouts a run acts on: the mandate it works for, or the node its pass is on. */
export type LookoutPoster = { kind: "mandate"; grantId: string } | { kind: "node"; nodeId: string };

export const LOOKOUT_TOOL_NAMES = [
  "post_lookout",
  "update_lookout",
  "add_feed",
  "update_feed",
  "feed_report",
  "read_listing",
  "list_lookouts",
  "lookout_report",
  "poke_lookout",
] as const;

/** The ones that write nothing, for an agent that reads its poster's lookouts and changes none. */
export const LOOKOUT_READ_TOOL_NAMES = ["list_lookouts", "lookout_report", "feed_report", "read_listing"] as const;

const owls = (micro: number) => microUsdToOwls(micro);

const B = FEED_BOUNDS;
const FEED_RULE_PROPERTIES = {
  wake: { type: "string", enum: [...FEED_WAKE_RULES] },
  batch_size: { type: "number", description: `batch: wake after this many new items (${B.batchSize.min}–${B.batchSize.max}, default ${B.batchSize.dflt}).` },
  max_wait_hours: { type: "number", description: `batch: or once the oldest new item has waited this long (default ${B.maxWaitHours.dflt}).` },
  min_wake_hours: { type: "number", description: `Never wake more often than this (default ${B.minWakeHours.dflt}).` },
  poll_hours: { type: "number", description: `How often the feed is checked (${B.pollHours.min}–${B.pollHours.max}, default ${B.pollHours.dflt}).` },
  retain_days: { type: "number", description: `Untriaged items expire after this many days (default ${B.retainDays.dflt}).` },
  ingest_focus: {
    type: "string",
    description:
      "Optional: the subject this feed's items are ingested for, in your words " +
      "(e.g. \"the author's claims about housing policy\"). Every ingest from " +
      "the feed (auto_ingest, and the lookout's triage unless it gives its own) " +
      "then extracts only the claims bearing on it. \"\" clears it.",
  },
} as const;

const TRIGGERS_DESCRIPTION =
  "Inputs it also wakes on: 'retraction' (the daily Crossref poll matched a retraction, correction or " +
  "expression of concern to a source in the graph), 'graph' (the change stream has new entries in its " +
  "territory: work opened or finished, messages, verdicts moving, requests filed; read at most every 15 " +
  "minutes), 'manual' (a note queued with poke_lookout, or by a funder), 'feed' (a feed it follows has new " +
  "items; added for you with feeds).";

const TERRITORY_PROPERTY = {
  type: "object" as const,
  properties: {
    claim_ids: { type: "array", items: { type: "string" } },
    tags: { type: "array", items: { type: "string" } },
  },
  description:
    "For the graph feed: the part of the graph it follows, as node ids (each with everything beneath it) " +
    "and tag slugs. Empty, a node's lookout follows its node with everything beneath it, and a mandate's " +
    "follows the whole graph, which only a mandate whose scope is the whole graph may do.",
};

const money = (): string =>
  "Its runs, and what it commissions within its limit, are paid from your money. A lookout posted for a " +
  "mandate is paid from the mandate's escrow, run by run, within the mandate's pace; it has no fund, and " +
  "budget_owls is refused. A lookout posted for a node is paid from a fund: budget_owls leaves this run's " +
  "budget at once as the lookout's fund, the only money it has, because a pass's budget ends with the pass " +
  `and the watch outlives it. Each run is paid at ${owls(lookoutRunCostMicroUsd())} owls, the most a lookout ` +
  "run may spend, and what a run does not spend goes back to the fund; when the fund cannot pay for a run the " +
  "lookout pauses and the node's inbox is told. update_lookout tops a fund up, and retiring the lookout " +
  "returns what is left of it to whoever paid.";

export function getLookoutToolDefinitions(): Tool[] {
  return [
    {
      name: "post_lookout",
      description:
        "Post a lookout: a standing agent that keeps watch after this run ends, for the mandate this run " +
        "works for or for the node this pass is on. It runs on a heartbeat and on its triggers. It can look " +
        "outward (the retraction record, feeds, the open web) and inward: with the graph feed it reads the " +
        "change stream for its territory from where it last stopped (new and reopened work on the ledger, " +
        "messages arriving on nodes, accepted contributions, rulings, finished runs and what they changed, " +
        "verdicts moving, requests filed), and queries the graph with SQL. It writes no assessment. Within " +
        "the limits set here it commissions work itself (a pass on a node, an ingest); what it raises above " +
        "them, or without a budget, goes to the mandate's program officers, or to the node's inbox for its " +
        "next pass, with its reasons, and so does every note it leaves.\n\n" +
        `${money()}\n\n` +
        "The brief is its whole instruction set. Its limits are the fields set here, not figures in the " +
        "brief: commission_limit_owls is the most it may commission alone for one item; " +
        "commission_window_owls, if set, the most it may commit alone across items in any " +
        "commission_window_hours (24 by default); without a window, what it commissions is bounded by the " +
        "per-item limit and the money behind it. Every run is told these figures as the ones it is held to, " +
        "with what of its window is used; a different figure in the brief is not what binds it. Its first " +
        `run opens at once and is paid at the next tick; later ones within about ${STANDING_ORDER_RETRY_MINUTES} ` +
        "minutes of falling due. list_lookouts, lookout_report and feed_report read back what it did.",
      input_schema: {
        type: "object" as const,
        properties: {
          title: { type: "string", description: "A few words naming the watch." },
          brief: {
            type: "string",
            description:
              `The lookout's whole instruction set, in your words (at least ${LOOKOUT_BOUNDS.briefChars.min} ` +
              "characters): what it watches, where to look, what warrants work, what to leave alone.",
          },
          budget_owls: {
            type: "number",
            description:
              "A node's lookout: its fund, from this run's budget, at least one run's worth; the most it will " +
              "ever spend unless topped up. Refused for a mandate's lookout, which is paid from the escrow.",
          },
          heartbeat_hours: {
            type: "number",
            description:
              `How often it runs on its own (default 24; 0 = only on its triggers; at most ` +
              `${LOOKOUT_BOUNDS.heartbeatHours.max}).`,
          },
          triggers: {
            type: "array",
            items: { type: "string", enum: [...LOOKOUT_TRIGGER_KINDS] },
            description: TRIGGERS_DESCRIPTION,
          },
          territory: TERRITORY_PROPERTY,
          commission_limit_owls: {
            type: "number",
            description:
              "The most it may commission on its own for one item (one pass, one ingest): a per-item limit, " +
              "not a daily one. Above it, or at 0 (the default), it raises the item. This stored figure is " +
              "the one it is told and held to.",
          },
          commission_window_owls: {
            type: "number",
            description:
              "The most it may commit on its own across items within any commission_window_hours (default 0: " +
              "no window, the per-item limit alone). Counted as a pace is: running work holds its budget, " +
              "settled work its spend. An item past it is raised, as one past the per-item limit is.",
          },
          commission_window_hours: {
            type: "number",
            description: `The window's length in hours (default 24; 1 to ${COMMISSION_WINDOW_MAX_HOURS}).`,
          },
          model: {
            type: "string",
            description:
              "Optional model id, any the deployment serves (Opus or Fable for a harder watch); default " +
              "LOOKOUT_MODEL. Every model has web search.",
          },
          feeds: {
            type: "array",
            items: { type: "string" },
            description:
              "URLs to follow: a feed, or any page that leads to one (a Substack, a LessWrong user or tag " +
              "page, a blog, an arXiv listing). Each is added with the default wake rule (batch), as add_feed " +
              "adds one; update_feed tunes it.",
          },
        },
        required: ["title", "brief"],
      },
    },
    {
      name: "update_lookout",
      description:
        "Change one of your lookouts: its brief, title, cadence, triggers, territory, limits, model or " +
        "status. Only the fields given change. status 'paused' keeps it, its workspace and any fund for " +
        "later; 'active' resumes it; 'retired' is final and returns what is left of a fund to whoever paid. " +
        "add_budget_owls moves more of this run's budget into a node's lookout's fund and resumes it if it " +
        "paused for want of money; a mandate's lookout has no fund and it is refused there. The limits " +
        "changed here are the ones its runs are told and held to.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          add_budget_owls: { type: "number", description: "More for a node's lookout's fund, from this run's budget." },
          status: { type: "string", enum: ["active", "paused", "retired"] },
          title: { type: "string" },
          brief: { type: "string", description: "Replaces the whole brief." },
          heartbeat_hours: { type: "number" },
          triggers: {
            type: "array",
            items: { type: "string", enum: [...LOOKOUT_TRIGGER_KINDS] },
            description: "Replaces the list. " + TRIGGERS_DESCRIPTION,
          },
          territory: TERRITORY_PROPERTY,
          commission_limit_owls: {
            type: "number",
            description: "The most it may commission alone for one item, in owls.",
          },
          commission_window_owls: {
            type: "number",
            description: "The most it may commit alone across items within any commission_window_hours, in owls; 0 removes the window.",
          },
          commission_window_hours: {
            type: "number",
            description: `The window's length in hours (1 to ${COMMISSION_WINDOW_MAX_HOURS}); given alone, the owls stay as they are.`,
          },
          model: { type: "string", description: "\"\" returns it to the default (LOOKOUT_MODEL)." },
        },
        required: ["lookout_id"],
      },
    },
    {
      name: "add_feed",
      description:
        "Have one of your lookouts follow an RSS or Atom feed. url is the feed or a page that advertises one, " +
        "which is discovered. The feed is polled at once and then every poll_hours, at no charge; new items " +
        "land in the lookout's inbox. The wake rule says when they wake the lookout for a paid run: batch " +
        "(default: batch_size new items, or the oldest has waited max_wait_hours), each (any new item), " +
        "heartbeat (they wait for its heartbeat), paused (polled, never wakes), or auto_ingest (no run: each " +
        "new item is an ingest, commissioned within the lookout's limits and otherwise raised as the " +
        "lookout's own raises are). min_wake_hours spaces wakes out. The first poll records the items the " +
        "feed carries now as seen, without queueing them; with queue_current they go in the inbox as new. " +
        "ingest_focus has every ingest from the feed extract only the claims bearing on that subject. " +
        "https://commonnotes.net is a feed too, on the public graph: the posts Common Notes lists for notes " +
        "(articles, not videos), each with its full text. The result gives the feed's id, how many items it " +
        "carries now and how many were queued.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          url: { type: "string" },
          queue_current: {
            type: "boolean",
            description:
              "Put the items the feed carries now in the lookout's inbox as new, so the wake rule (or " +
              "auto_ingest) takes them up with what arrives later. Default false: they are recorded as seen.",
          },
          ...FEED_RULE_PROPERTIES,
        },
        required: ["lookout_id", "url"],
      },
    },
    {
      name: "update_feed",
      description:
        "Change a feed of one of your lookouts: its wake rule, cadence, retention or default focus; remove it " +
        "(status=removed) or bring it back (status=active). Only the fields given change. queue_seen puts the " +
        "items recorded as seen when the feed was first followed in the lookout's inbox as new, worked under " +
        "the feed's rule as it stands after this change; the result says how many were queued.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          feed_id: { type: "string" },
          status: { type: "string", enum: ["active", "removed"] },
          queue_seen: { type: "boolean" },
          ...FEED_RULE_PROPERTIES,
        },
        required: ["lookout_id", "feed_id"],
      },
    },
    {
      name: "feed_report",
      description:
        "One of your lookouts' feeds, one row each: the wake rule, poll health, how many items stand at each " +
        "status (seen at subscription, waiting, deferred, ingested, auto-ingested, skipped, expired unread), " +
        "and what the feed's ingests produced in the graph (sources, claims).",
      input_schema: {
        type: "object" as const,
        properties: { lookout_id: { type: "string" } },
        required: ["lookout_id"],
      },
    },
    getReadListingToolDefinition(),
    {
      name: "list_lookouts",
      description:
        "Your lookouts (the mandate's, on a mandate's run; the node's, on a pass on a node): brief, cadence, " +
        "triggers, limits, any fund and what it holds, runs so far, pending inputs, feeds, the last note, and " +
        "each one's precision: of the passes it asked for, how many ran and how many changed a verdict or " +
        "moved credence.",
      input_schema: { type: "object" as const, properties: {}, required: [] },
    },
    {
      name: "lookout_report",
      description:
        "One of your lookouts' recent flags in full: what it raised, the rationale, and what became of each " +
        "(waiting, ran and moved, ran and unchanged), with its workspace.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          limit: { type: "number", description: "Default 30, at most 100." },
        },
        required: ["lookout_id"],
      },
    },
    {
      name: "poke_lookout",
      description:
        "Queue an input for one of your lookouts, so that it runs and reads it: something to check, a source " +
        "to look at, a question. The run is paid as its other runs are. The note is data to the lookout, " +
        "weighed under its brief.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          note: { type: "string" },
        },
        required: ["lookout_id", "note"],
      },
    },
  ];
}

const fail = (problem: string, code?: string) => JSON.stringify({ success: false, ...(code ? { code } : {}), problem });

const owner = (p: LookoutPoster) => (p.kind === "mandate" ? { grantId: p.grantId } : { nodeId: p.nodeId });

const NOT_YOURS = (p: LookoutPoster) =>
  p.kind === "mandate"
    ? "No lookout with that id was posted for this mandate; list_lookouts lists the ones that were."
    : "No lookout with that id was posted for this node; list_lookouts lists the ones that were.";

const NO_FUND_ON_MANDATE =
  "A mandate's lookout has no fund: its runs and commissions are paid from the mandate's escrow, run by run, " +
  "within its pace. Leave budget_owls out.";

/** The poster's own lookout by id, or null. */
async function ownLookout(id: unknown, p: LookoutPoster): Promise<LookoutRow | null> {
  const lookoutId = String(id ?? "");
  const l = UUID_RE.test(lookoutId) ? await getLookout(lookoutId) : null;
  if (!l) return null;
  return (p.kind === "mandate" ? l.grant_id === p.grantId : l.node_id === p.nodeId) ? l : null;
}

/** Move `budget` of this run's money into a node's lookout's fund, after checking this run holds it. */
async function fundFromRun(
  lookoutId: string,
  nodeId: string,
  budget: number,
  title: string
): Promise<{ ok: true; leftMicroUsd: number } | { ok: false; message: string }> {
  const payer = runPayer();
  if (!payer) return { ok: false, message: "This run isn't paid in a way that can pay for other work, so it cannot fund a lookout." };
  const left = runBudgetLeft();
  if (left !== null && budget > left) {
    return {
      ok: false,
      message:
        `A fund of ${owls(budget)} owls is more than this run has left (${owls(left)}). ` +
        `Fund it with less, or petition for more and fund it once it is granted.`,
    };
  }
  const res = await addToLookoutFund({
    lookoutId,
    nodeId,
    payer,
    budgetMicroUsd: budget,
    reason: `The fund of the lookout "${title}", posted by this node's Steward.`,
  });
  if (!res.ok) return { ok: false, message: res.message };
  debitRunBudget(budget);
  return res;
}

function feedRuleFrom(input: Record<string, unknown>): FeedRuleInput {
  return {
    wake: input.wake,
    batchSize: input.batch_size,
    maxWaitHours: input.max_wait_hours,
    minWakeHours: input.min_wake_hours,
    pollHours: input.poll_hours,
    retainDays: input.retain_days,
  };
}

/** The commission window from a post or update input; undefined when neither part is given. */
function windowOf(toolInput: Record<string, unknown>): { owls?: number; hours?: number } | undefined {
  const o = toolInput.commission_window_owls;
  const hours = toolInput.commission_window_hours;
  if (o === undefined && hours === undefined) return undefined;
  return {
    ...(o !== undefined ? { owls: Number(o) } : {}),
    ...(hours !== undefined ? { hours: Number(hours) } : {}),
  };
}

function territoryOf(raw: unknown): { claimIds?: unknown; tagSlugs?: unknown } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const t = raw as { claim_ids?: unknown; tags?: unknown };
  return { claimIds: t.claim_ids, tagSlugs: t.tags };
}

/** The limits a lookout is held to, as stored: what its every run is told. */
function heldTo(l: LookoutRow) {
  return {
    heartbeat_hours: l.heartbeat_hours,
    commission_limit_owls_per_item: owls(Number(l.commission_limit_micro_usd ?? 0)),
    commission_window:
      Number(l.commission_window_micro_usd ?? 0) > 0
        ? { owls: owls(Number(l.commission_window_micro_usd)), hours: Number(l.commission_window_hours ?? 24) }
        : "none: the per-item limit alone, within the money behind it",
  };
}

/**
 * Execute one of the lookout tools for `poster`; null for any other tool
 * name. `createdBy` records which agent and path stood a lookout or feed up.
 */
export async function executeLookoutTool(
  name: string,
  toolInput: Record<string, unknown>,
  ctx: { poster: LookoutPoster; createdBy: string }
): Promise<string | null> {
  const listing = await executeReadListing(name, toolInput);
  if (listing !== null) return listing;
  if (!(LOOKOUT_TOOL_NAMES as readonly string[]).includes(name)) return null;
  const p = ctx.poster;

  if (name === "post_lookout") {
    const fund = toolInput.budget_owls === undefined || toolInput.budget_owls === null ? 0 : owlsToMicroUsd(Number(toolInput.budget_owls));
    const runCost = lookoutRunCostMicroUsd();
    if (p.kind === "mandate" && fund !== 0) return fail(NO_FUND_ON_MANDATE, "NO_FUND");
    if (p.kind === "node") {
      if (!(fund >= runCost)) {
        return fail(
          `budget_owls must pay for at least one run (${owls(runCost)} owls): a node's lookout runs on its fund ` +
            "and nothing else. Nothing was posted.",
          "FUND"
        );
      }
      if (!runPayer()) return fail("This run isn't paid in a way that can pay for other work, so it cannot fund a lookout.", "FUND");
      const left = runBudgetLeft();
      if (left !== null && fund > left) {
        return fail(`A fund of ${owls(fund)} owls is more than this run has left (${owls(left)}). Nothing was posted.`, "FUND");
      }
    }
    const feedUrls = Array.isArray(toolInput.feeds)
      ? toolInput.feeds.map(String).filter(Boolean).slice(0, FEED_BOUNDS.feedsPerLookout)
      : [];
    const triggers =
      feedUrls.length > 0
        ? [...new Set([...(Array.isArray(toolInput.triggers) ? toolInput.triggers.map(String) : []), "feed"])]
        : toolInput.triggers;
    const title = String(toolInput.title ?? "");
    const created = await createLookout({
      ...owner(p),
      title,
      brief: String(toolInput.brief ?? ""),
      heartbeatHours: toolInput.heartbeat_hours === undefined ? undefined : Number(toolInput.heartbeat_hours),
      triggers,
      model: typeof toolInput.model === "string" ? toolInput.model : null,
      commissionLimitOwls:
        toolInput.commission_limit_owls === undefined ? undefined : Number(toolInput.commission_limit_owls),
      commissionWindow: windowOf(toolInput),
      territory: territoryOf(toolInput.territory),
      createdBy: ctx.createdBy,
    });
    if (!created.ok) return fail(created.message, created.code);
    let fundNote = "";
    if (p.kind === "node") {
      const funded = await fundFromRun(created.lookoutId, p.nodeId, fund, title);
      if (!funded.ok) {
        // Never leave a watch with no money behind it.
        await updateLookout({ nodeId: p.nodeId, lookoutId: created.lookoutId, status: "retired" });
        return fail(`${funded.message} Nothing was posted.`, "FUND");
      }
      const after = runBudgetLeft();
      fundNote =
        ` Its fund holds ${owls(funded.leftMicroUsd)} owls, from your budget` +
        (after !== null ? ` (you have ${owls(after)} left)` : "") +
        `; a run costs ${owls(runCost)} owls, so it pays for about ${Math.floor(funded.leftMicroUsd / runCost)} runs ` +
        "less whatever it commissions.";
    }
    const feeds = [];
    for (const url of feedUrls) {
      const f = await addFeed({ ...owner(p), lookoutId: created.lookoutId, url, createdBy: ctx.createdBy });
      feeds.push(
        f.ok
          ? { url, success: true, feed_id: f.feed_id, feed_url: f.feed_url, title: f.title, items_now: f.items_now }
          : { url, success: false, code: f.code, problem: f.problem }
      );
    }
    // Its first run is due now: its row opens at once, and the executor's
    // next tick pays for it, rather than waiting for the scheduler.
    const { openDueAgentRuns } = await import("../../services/action-service.js");
    await openDueAgentRuns().catch((err: unknown) =>
      console.warn(`[lookouts] opening the first run failed: ${err instanceof Error ? err.message : String(err)}`)
    );
    const posted = await getLookout(created.lookoutId);
    return JSON.stringify({
      success: true,
      lookout_id: created.lookoutId,
      ...(posted ? heldTo(posted) : {}),
      ...(feeds.length > 0 ? { feeds } : {}),
      note:
        "Posted." +
        fundNote +
        (p.kind === "mandate"
          ? " Its runs are paid from the mandate's escrow within its pace."
          : "") +
        " Its first run is open now and is paid at the executor's next tick; after that it runs at its " +
        `heartbeat, within about ${STANDING_ORDER_RETRY_MINUTES} minutes of each falling due, and when a ` +
        "trigger fires. Its runs are told the heartbeat, the per-item limit and the window above as the " +
        "figures they are held to, whatever the brief says. What it raises and does not pay for goes to " +
        (p.kind === "mandate" ? "the mandate's program officers." : "this node's inbox.") +
        (feeds.length > 0 ? " Each feed's current items are recorded as already seen; new ones wake it by the feed's rule." : ""),
    });
  }

  if (name === "list_lookouts") {
    const rows = p.kind === "mandate" ? await summarizeLookouts(p.grantId) : await summarizeNodeLookouts(p.nodeId);
    return JSON.stringify({ lookouts: rows.length, rows });
  }

  // Every other tool acts on one of the poster's own lookouts.
  const lookout = await ownLookout(toolInput.lookout_id, p);
  if (!lookout) return fail(NOT_YOURS(p), "NOT_FOUND");

  if (name === "lookout_report") {
    const flags = await listLookoutFlags(lookout.id, {
      limit: Math.min(100, Math.max(1, Number(toolInput.limit ?? 30) || 30)),
    });
    return JSON.stringify({
      lookout: {
        id: lookout.id,
        title: lookout.title,
        status: lookout.status,
        workspace: lookout.workspace,
        ...(lookout.node_id ? { fund_owls: owls(await lookoutFundLeftMicroUsd(lookout.id)) } : {}),
        precision: await lookoutPrecision(lookout.id),
      },
      flags: flags.length,
      rows: flags,
    });
  }

  if (name === "update_lookout") {
    if (lookout.status === "retired") return fail("That lookout is retired; post a new one.", "RETIRED");
    const add =
      toolInput.add_budget_owls === undefined || toolInput.add_budget_owls === null
        ? 0
        : owlsToMicroUsd(Number(toolInput.add_budget_owls));
    if (add < 0 || Number.isNaN(add)) return fail("add_budget_owls must be above zero.", "FUND");
    if (add > 0 && p.kind === "mandate") return fail(NO_FUND_ON_MANDATE, "NO_FUND");
    const retiring = toolInput.status === "retired";
    if (retiring && add > 0) return fail("A lookout being retired takes no more money.", "FUND");
    // The fields first, then the money, then the status: a refused top-up
    // changes nothing it was not asked to, and a retirement returns what is
    // left only after the rest is recorded.
    const changes = {
      ...(toolInput.title !== undefined ? { title: String(toolInput.title) } : {}),
      ...(toolInput.brief !== undefined ? { brief: String(toolInput.brief) } : {}),
      ...(toolInput.heartbeat_hours !== undefined ? { heartbeatHours: Number(toolInput.heartbeat_hours) } : {}),
      ...(toolInput.triggers !== undefined ? { triggers: toolInput.triggers } : {}),
      ...(toolInput.commission_limit_owls !== undefined
        ? { commissionLimitOwls: Number(toolInput.commission_limit_owls) }
        : {}),
      ...(windowOf(toolInput) ? { commissionWindow: windowOf(toolInput) } : {}),
      ...(toolInput.territory !== undefined ? { territory: territoryOf(toolInput.territory) } : {}),
      ...(toolInput.model !== undefined ? { model: String(toolInput.model) } : {}),
    };
    if (Object.keys(changes).length > 0) {
      const amended = await updateLookout({ ...owner(p), lookoutId: lookout.id, ...changes });
      if (!amended.ok) return fail(amended.message, amended.code);
    }
    let topUp = "";
    if (add > 0 && p.kind === "node") {
      const funded = await fundFromRun(lookout.id, p.nodeId, add, lookout.title);
      if (!funded.ok) return fail(`${funded.message} Its other changes were recorded.`, "FUND");
      topUp = ` Its fund now holds ${owls(funded.leftMicroUsd)} owls.`;
    }
    let statusNote = "";
    if (typeof toolInput.status === "string") {
      const before = retiring && lookout.node_id ? await lookoutFundLeftMicroUsd(lookout.id) : 0;
      const set = await updateLookout({ ...owner(p), lookoutId: lookout.id, status: toolInput.status });
      if (!set.ok) return fail(set.message, set.code);
      statusNote = retiring
        ? lookout.node_id
          ? ` Retired; ${owls(before)} owls left in its fund went back to whoever put them up.`
          : " Retired."
        : ` It is ${toolInput.status}.`;
    }
    const now = await getLookout(lookout.id);
    return JSON.stringify({
      success: true,
      lookout_id: lookout.id,
      ...(now && now.status !== "retired" ? heldTo(now) : {}),
      message: `Updated.${topUp}${statusNote}`,
    });
  }

  if (name === "add_feed") {
    const res = await addFeed({
      ...owner(p),
      lookoutId: lookout.id,
      url: String(toolInput.url ?? ""),
      rule: feedRuleFrom(toolInput),
      ...(typeof toolInput.ingest_focus === "string" ? { ingestFocus: toolInput.ingest_focus } : {}),
      ...(toolInput.queue_current === true ? { queueCurrent: true } : {}),
      createdBy: ctx.createdBy,
    });
    return JSON.stringify(res.ok ? { success: true, ...res } : { success: false, code: res.code, problem: res.problem });
  }

  if (name === "feed_report") {
    const rows = await feedReport(lookout.id);
    return JSON.stringify({ lookout: { id: lookout.id, title: lookout.title }, feeds: rows.length, rows });
  }

  if (name === "update_feed") {
    const feed = await getFeed(String(toolInput.feed_id ?? ""));
    if (!feed || feed.lookout_id !== lookout.id) return fail("No such feed on this lookout.", "NOT_FOUND");
    const res = await updateFeed({
      lookoutId: lookout.id,
      feedId: feed.id,
      rule: feedRuleFrom(toolInput),
      ...(toolInput.status !== undefined ? { status: String(toolInput.status) } : {}),
      ...(typeof toolInput.ingest_focus === "string" ? { ingestFocus: toolInput.ingest_focus } : {}),
      ...(toolInput.queue_seen === true ? { queueSeen: true } : {}),
    });
    return JSON.stringify(
      res.ok
        ? { success: true, feed_id: res.feed_id, ...(res.queued !== undefined ? { queued: res.queued } : {}) }
        : { success: false, code: res.code, problem: res.problem }
    );
  }

  if (name === "poke_lookout") {
    const note = String(toolInput.note ?? "").trim().slice(0, LOOKOUT_BOUNDS.noteChars);
    if (!note) return fail("say something", "EMPTY");
    const res = await queueLookoutEvent({
      lookoutId: lookout.id,
      kind: "manual",
      payload: { note, from: ctx.createdBy },
    });
    return JSON.stringify(
      res.queued
        ? { success: true, note: "Queued; the lookout reads it on its next paid run." }
        : { success: false, problem: "the lookout is not active" }
    );
  }
  return null;
}

/**
 * The lookouts posted for a node, for its Steward's task message: each with
 * its state, its fund, its feeds and what its flags came to. "" when there
 * are none.
 */
export async function nodeLookoutNote(nodeId: string): Promise<string> {
  const rows = (await listNodeLookouts(nodeId)).filter((l) => l.status !== "retired");
  if (rows.length === 0) return "";
  const lines = await Promise.all(
    rows.map(async (l) => {
      const [left, pr] = await Promise.all([lookoutFundLeftMicroUsd(l.id), lookoutPrecision(l.id)]);
      const state = l.status === "paused" ? (l.paused_for_fund ? "paused: its fund cannot pay for a run" : "paused") : "active";
      return (
        `- ${l.id} "${l.title}" (${state}): fund ${owls(left)} owls; heartbeat ` +
        `${l.heartbeat_hours > 0 ? `${l.heartbeat_hours}h` : "none"}; triggers ${(l.triggers ?? []).join(", ") || "none"}; ` +
        `commission limit ${owls(Number(l.commission_limit_micro_usd ?? 0))} owls; ${l.runs} run${l.runs === 1 ? "" : "s"}` +
        (l.last_run_at ? `, last ${new Date(l.last_run_at).toISOString().slice(0, 10)}` : "") +
        `. Raised ${pr.flagged} pass${pr.flagged === 1 ? "" : "es"} (${pr.ran} ran, ${pr.moved} moved a verdict), ` +
        `${pr.ingests} ingest${pr.ingests === 1 ? "" : "s"}, ${pr.notes} note${pr.notes === 1 ? "" : "s"}.` +
        (l.last_note ? ` Its last note: ${l.last_note.slice(0, 400)}` : "")
      );
    })
  );
  return (
    `Lookouts posted for this node (update_lookout changes, tops up, pauses or retires one; list_lookouts, ` +
    `lookout_report and feed_report read them; a run costs ${owls(lookoutRunCostMicroUsd())} owls from its fund):\n` +
    lines.join("\n")
  );
}
