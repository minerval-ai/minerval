/**
 * The lookout tools (docs/allocation.md, "Lookouts"): posting, reading,
 * changing and poking standing watches, and the feeds they follow. One set,
 * the same for every agent that has it, with the same inputs whoever calls
 * it: the lookouts a run acts on are its poster's, the mandate a mandate's
 * run works for or the node a Steward's pass is on, and the executor is told
 * which (LookoutPoster). A lookout posted for one never answers to the
 * other: a mandate's lookouts are its own agents' to change, and a node's
 * are that node's own Steward's (Part VII: only the owner writes), so a
 * Steward is refused another node's lookout and every mandate's, and a
 * mandate's agents every node's.
 *
 * Money. A poster may put a budget in a lookout's charge, moved from the
 * mandate's escrow or the node's fund, with guidance on spending it
 * (budget_owls, budget_guidance; lookout-budget-service.ts). That budget pays
 * for the lookout's runs and whatever they commission; a run's money is
 * held on the run while it runs, and what it does not spend stays in the
 * budget. A lookout whose budget cannot pay for a run pauses, its poster is
 * told, and it resumes on its own once the budget can (lookout-service.ts,
 * fundLookoutRuns). The descriptions say all of this, as facts about the
 * money. Nothing here names who pays a
 * Steward's pass (spend-tools.ts) or who funded a node: the Steward knows
 * its budget and its node's fund, never their funders.
 *
 * Who has these tools:
 *  - The Grantmaker (management chat and review pass), for its mandate.
 *  - Program officers, for their mandate's lookouts, whose raises they
 *    work. A lookout is work the mandate buys, as a commission is; posting
 *    or changing one changes nothing of the mandate itself (its terms,
 *    policy, budget or plan), which stays the Grantmaker's (§VI.3).
 *  - Every kind of Steward (claim-steward.ts: claims, quantities,
 *    questions, artifacts), for its node.
 * Left out, each because a lookout needs an inbox for what it raises and
 * does not pay for (a mandate's or a node's), and its run has neither:
 *  - the Curator, the Consistency Checker, Audit, the Contribution
 *    Reviewer, the Dispute Arbitrator, the Redactor, the Researcher, the
 *    Matcher, the Extractor and the Request Matcher;
 *  - a Correspondent, whose run is a mandate's but whose mandate's lookouts
 *    are its Grantmaker's and officers';
 *  - a lookout itself, which works for whoever posted it and changes only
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
  nodeLookoutsPaidBy,
  listLookoutFlags,
  listNodeLookouts,
  lookoutPrecision,
  queueLookoutEvent,
  getLookout,
  lookoutRunCostMicroUsd,
  lookoutRunFloorMicroUsd,
  nodeLookoutFundLeftMicroUsd,
  pauseIfBudgetShort,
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
import { microUsdToOwls } from "../../services/owl.js";
import { executeReadListing, getReadListingToolDefinition } from "./feed-tools.js";
import { STANDING_ORDER_RETRY_MINUTES } from "../../services/standing-order-service.js";
import {
  lookoutBudgetSentence,
  lookoutBudgetState,
  setLookoutBudget,
} from "../../services/lookout-budget-service.js";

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
  "budget_owls puts that much in its charge, moved now from the mandate's escrow (within the mandate's pace, " +
  "as any commission) or from the node's fund (the money given to the node, held across passes, which its " +
  "Steward also spends on the node's own work); budget_guidance says in words how you want it spent. The " +
  "budget pays for everything the lookout does: its runs (their model calls and any paid tool) and what they " +
  "commission (passes, research, ingests, curation, sessions). Each run is placed with what the budget holds " +
  "and works to it; the money is held on the run while it runs, and what the run does not spend stays in the " +
  `budget. A run costs at most ${owls(lookoutRunCostMicroUsd())} owls before what it commissions. Its every ` +
  "run is told the budget, the guidance and what is left. When the budget cannot pay for a run (a budget of " +
  `0, or less than ${owls(lookoutRunFloorMicroUsd())} owls) the lookout does not run: it pauses and you are ` +
  "told, and it resumes on its own once the budget can pay. It may give back what it will not need, and you " +
  "may lower the budget or give it back (update_lookout); either way the money goes back to the escrow or the " +
  "fund it came from, as it does when the lookout is retired.";

export function getLookoutToolDefinitions(): Tool[] {
  return [
    {
      name: "post_lookout",
      description:
        "Post a lookout: an agent that keeps watch after this run ends, for the mandate this run " +
        "works for or for the node this pass is on. It runs on a heartbeat and on its triggers. It can look " +
        "outward (the retraction record, feeds, the open web) and inward: with the graph feed it reads the " +
        "change stream for its territory from where it last stopped (new and reopened work on the ledger, " +
        "messages arriving on nodes, accepted contributions, rulings, finished runs and what they changed, " +
        "verdicts moving, requests filed), and queries the graph with SQL. It writes no assessment. It pays " +
        "for work from the budget set here; what it passes on without paying for goes to the mandate's " +
        "program officers, or to the node's inbox for its next pass, with its reasons and the budget it " +
        "suggests, and so does every note it leaves.\n\n" +
        `${money()}\n\n` +
        "The brief is its whole instruction set. What binds its spending is the budget set here, not a " +
        "figure in the brief. Its first " +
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
          budget_owls: {
            type: "number",
            description: "The budget to put in its charge, in owls (default 0: it does not run until it has one).",
          },
          budget_guidance: {
            type: "string",
            description: "How you want its budget spent, in words: what is worth paying for, and what to pass on instead.",
          },
          model: {
            type: "string",
            description:
              "Optional model id, any the deployment serves; default LOOKOUT_MODEL. Every model has web search.",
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
        "Change one of your lookouts: its brief, title, cadence, triggers, territory, budget and guidance, model or " +
        "status. Only the fields given change. status 'paused' keeps it and its workspace for later; " +
        "'active' resumes it; 'retired' is final. A status set here is decided: a lookout paused here stays " +
        "paused until it is resumed, whatever money is behind it, while one that paused because its budget " +
        "could not pay for a run resumes on its own once the budget can; resumed with a budget that cannot pay " +
        "for a run, it stays paused until it can. budget_owls sets the budget in its " +
        "charge to that figure, counting what is out with runs that have not settled: more is moved from the " +
        "mandate's escrow or the node's fund, less is given back to it from what the budget holds (0 gives all " +
        "of it back), and what is out with runs comes back to the budget as they settle. Retiring gives the " +
        "budget back too.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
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
          budget_owls: { type: "number", description: "The budget in its charge, in owls: what it holds and what is out with runs." },
          budget_guidance: { type: "string", description: "Replaces the guidance on spending its budget; \"\" clears it." },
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
        "new item is an ingest, paid from the budget in the lookout's charge at what an ingest costs when it " +
        "holds that much, and otherwise passed on as the lookout's own raises are). min_wake_hours spaces wakes out. The first poll records the items the " +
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
        "triggers, its budget and guidance, whether it paused because its budget cannot pay for a run " +
        "(paused_for_fund), runs so far, pending inputs, feeds, the last note, and " +
        "each one's precision: of the passes it asked for, how many ran and how many changed a verdict or " +
        "moved credence. On a mandate's run, on_nodes lists the lookouts that nodes' Stewards posted and that run " +
        "on the mandate's money, through a node's fund: the node, the brief, cadence, runs and last note, what " +
        "its budget and the node's fund hold, and how much of it was and is the mandate's. Those are their node's " +
        "Steward's to change or retire.",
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

/** The poster's own lookout by id, or null. */
async function ownLookout(id: unknown, p: LookoutPoster): Promise<LookoutRow | null> {
  const lookoutId = String(id ?? "");
  const l = UUID_RE.test(lookoutId) ? await getLookout(lookoutId) : null;
  if (!l) return null;
  return (p.kind === "mandate" ? l.grant_id === p.grantId : l.node_id === p.nodeId) ? l : null;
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

function territoryOf(raw: unknown): { claimIds?: unknown; tagSlugs?: unknown } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const t = raw as { claim_ids?: unknown; tags?: unknown };
  return { claimIds: t.claim_ids, tagSlugs: t.tags };
}

/** What a lookout's runs are told they work to, as stored. */
async function heldTo(l: LookoutRow) {
  const b = await lookoutBudgetState(l.id);
  return {
    heartbeat_hours: l.heartbeat_hours,
    budget: { held_owls: owls(b.heldMicroUsd), out_with_runs_owls: owls(b.outMicroUsd), guidance: l.budget_guidance },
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
      budgetGuidance: typeof toolInput.budget_guidance === "string" ? toolInput.budget_guidance : null,
      territory: territoryOf(toolInput.territory),
      createdBy: ctx.createdBy,
    });
    if (!created.ok) return fail(created.message, created.code);
    // The budget first, so a lookout it can pay for does not start paused.
    let budgetNote = "";
    const budgetOwls = Number(toolInput.budget_owls ?? 0);
    if (Number.isFinite(budgetOwls) && budgetOwls > 0) {
      const set = await setLookoutBudget({
        lookoutId: created.lookoutId,
        totalMicroUsd: Math.round(budgetOwls * 1_000_000),
        reason: `The budget put in the charge of the lookout "${title}".`,
      });
      budgetNote = set.ok ? ` ${set.note}` : ` No budget was put in its charge: ${set.message}`;
    }
    const paused = await pauseIfBudgetShort(created.lookoutId);
    const moneyNote = paused
      ? ` Its budget cannot pay for a run (a run needs at least ${owls(lookoutRunFloorMicroUsd())} owls, and costs at ` +
        `most ${owls(lookoutRunCostMicroUsd())}), so it is paused; it starts on its own once update_lookout's ` +
        `budget_owls gives it one that can.` +
        (p.kind === "node"
          ? ` This node's fund holds ${owls((await nodeLookoutFundLeftMicroUsd(created.lookoutId)) ?? 0)} owls ` +
            `(node_fund keep puts part of this pass's budget in it).`
          : "")
      : "";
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
      ...(posted ? await heldTo(posted) : {}),
      ...(feeds.length > 0 ? { feeds } : {}),
      note:
        "Posted." +
        budgetNote +
        moneyNote +
        " Unless it is paused, its first run is open now and is paid at the executor's next tick; after that it runs at its " +
        `heartbeat, within about ${STANDING_ORDER_RETRY_MINUTES} minutes of each falling due, and when a ` +
        "trigger fires. Its runs are told the budget and guidance above, with what is left, as what binds " +
        "their spending, whatever the brief says. What it passes on goes to " +
        (p.kind === "mandate" ? "the mandate's program officers." : "this node's inbox.") +
        (feeds.length > 0 ? " Each feed's current items are recorded as already seen; new ones wake it by the feed's rule." : ""),
    });
  }

  if (name === "list_lookouts") {
    const rows = p.kind === "mandate" ? await summarizeLookouts(p.grantId) : await summarizeNodeLookouts(p.nodeId);
    const onNodes = p.kind === "mandate" ? await nodeLookoutsPaidBy(p.grantId) : [];
    return JSON.stringify({ lookouts: rows.length, rows, ...(onNodes.length > 0 ? { on_nodes: onNodes } : {}) });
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
        ...(await heldTo(lookout)),
        ...(lookout.node_id
          ? { node_fund_owls: owls((await nodeLookoutFundLeftMicroUsd(lookout.id)) ?? 0) }
          : {}),
        paused_for_fund: lookout.paused_for_fund,
        precision: await lookoutPrecision(lookout.id),
      },
      flags: flags.length,
      rows: flags,
    });
  }

  if (name === "update_lookout") {
    if (lookout.status === "retired") return fail("That lookout is retired; post a new one.", "RETIRED");
    // The fields first, then the status.
    const changes = {
      ...(toolInput.title !== undefined ? { title: String(toolInput.title) } : {}),
      ...(toolInput.brief !== undefined ? { brief: String(toolInput.brief) } : {}),
      ...(toolInput.heartbeat_hours !== undefined ? { heartbeatHours: Number(toolInput.heartbeat_hours) } : {}),
      ...(toolInput.triggers !== undefined ? { triggers: toolInput.triggers } : {}),
      ...(toolInput.budget_guidance !== undefined ? { budgetGuidance: String(toolInput.budget_guidance ?? "") } : {}),
      ...(toolInput.territory !== undefined ? { territory: territoryOf(toolInput.territory) } : {}),
      ...(toolInput.model !== undefined ? { model: String(toolInput.model) } : {}),
    };
    if (Object.keys(changes).length > 0) {
      const amended = await updateLookout({ ...owner(p), lookoutId: lookout.id, ...changes });
      if (!amended.ok) return fail(amended.message, amended.code);
    }
    let budgetNote = "";
    if (toolInput.budget_owls !== undefined && toolInput.status !== "retired") {
      const set = await setLookoutBudget({
        lookoutId: lookout.id,
        totalMicroUsd: Math.round(Number(toolInput.budget_owls) * 1_000_000),
        reason: `The budget in the charge of the lookout "${lookout.title}", set by whoever posted it.`,
      });
      if (!set.ok) return fail(`The budget was not changed: ${set.message}`, set.code);
      budgetNote = ` ${set.note}`;
    }
    let statusNote = "";
    if (typeof toolInput.status === "string") {
      const set = await updateLookout({ ...owner(p), lookoutId: lookout.id, status: toolInput.status });
      if (!set.ok) return fail(set.message, set.code);
      if (toolInput.status === "retired") {
        const { refundLookoutBudget } = await import("../../services/lookout-budget-service.js");
        const back = await refundLookoutBudget({ lookoutId: lookout.id, amountMicroUsd: null, reason: "The lookout was retired." });
        statusNote =
          " Retired." +
          (back.ok && back.movedMicroUsd > 0 ? ` ${owls(back.movedMicroUsd)} owls of its budget went back where it came from.` : "") +
          (back.ok && back.state.outMicroUsd > 0
            ? ` ${owls(back.state.outMicroUsd)} owls out with runs goes back as they settle.`
            : "");
      } else if (toolInput.status === "active" && (await pauseIfBudgetShort(lookout.id))) {
        statusNote =
          ` Its budget cannot pay for a run (a run needs at least ${owls(lookoutRunFloorMicroUsd())} owls), so it ` +
          `stays paused until budget_owls gives it one that can, and then resumes on its own.`;
      } else statusNote = ` It is ${toolInput.status}.`;
    }
    const now = await getLookout(lookout.id);
    return JSON.stringify({
      success: true,
      lookout_id: lookout.id,
      ...(now && now.status !== "retired" ? await heldTo(now) : {}),
      message: `Updated.${budgetNote}${statusNote}`,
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
 * its state (a lookout paused for want of a budget, with the decision it
 * awaits), its budget and what its flags came to, and what the node's fund
 * its budget comes from holds. "" when there are none.
 */
export async function nodeLookoutNote(nodeId: string): Promise<string> {
  const rows = (await listNodeLookouts(nodeId)).filter((l) => l.status !== "retired");
  if (rows.length === 0) return "";
  const lines = await Promise.all(
    rows.map(async (l) => {
      const pr = await lookoutPrecision(l.id);
      const state =
        l.status === "paused"
          ? l.paused_for_fund
            ? "paused: its budget cannot pay for a run. It awaits your decision: give it a budget with update_lookout budget_owls, and it resumes on its own, or retire it"
            : "paused"
          : "active";
      return (
        `- ${l.id} "${l.title}" (${state}): heartbeat ` +
        `${l.heartbeat_hours > 0 ? `${l.heartbeat_hours}h` : "none"}; triggers ${(l.triggers ?? []).join(", ") || "none"}; ` +
        `budget: ${lookoutBudgetSentence(await lookoutBudgetState(l.id)).replace(/^The budget holds /, "holds ").replace(/\.$/, "")}` +
        (l.budget_guidance ? ` (guidance: ${l.budget_guidance.slice(0, 200)})` : "") +
        `; ${l.runs} run${l.runs === 1 ? "" : "s"}` +
        (l.last_run_at ? `, last ${new Date(l.last_run_at).toISOString().slice(0, 10)}` : "") +
        `. Raised ${pr.flagged} pass${pr.flagged === 1 ? "" : "es"} (${pr.ran} ran, ${pr.moved} moved a verdict), ` +
        `${pr.ingests} ingest${pr.ingests === 1 ? "" : "s"}, ${pr.notes} note${pr.notes === 1 ? "" : "s"}.` +
        (l.last_note ? ` Its last note: ${l.last_note.slice(0, 400)}` : "")
      );
    })
  );
  const { nodeFundLeftMicroUsd } = await import("../../services/node-fund-service.js");
  const left = await nodeFundLeftMicroUsd(nodeId);
  return (
    `Lookouts posted for this node (update_lookout changes, pauses or retires one; list_lookouts, lookout_report ` +
    `and feed_report read them; update_lookout's budget_owls sets the budget in one's charge, moved from this ` +
    `node's fund, which holds ${owls(left)} owls). A lookout's budget pays for its runs, at most ` +
    `${owls(lookoutRunCostMicroUsd())} owls a run, and for what they commission; what a run does not spend stays ` +
    `in the budget. A lookout whose budget cannot pay for a run pauses, and this inbox is told; it resumes on its ` +
    `own once its budget can.\n` +
    lines.join("\n")
  );
}
