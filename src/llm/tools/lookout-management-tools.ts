/**
 * The Grantmaker's lookout tools: standing up, reading, amending, and
 * poking the standing watches its mandate funds (docs/allocation.md,
 * "Lookouts"). Shared by the owner-driven management chat and the
 * autonomous review pass, as the bounty tools are: one definition list,
 * one executor with the null-delegate convention (null means "not my
 * tool"), so each agent wires it with one spread and one early return.
 *
 * Nothing here moves money. A lookout's runs are self-funded from the
 * mandate's escrow through the ledger (fundGrantSelfActions), out of the
 * mandate's day like the rest of its work, with no count of runs (#689).
 * What the Grantmaker delegates with spawn_lookout is judgment (the brief)
 * under bounds it sets: the territory its graph feed follows, the most it
 * may commission alone for one item (the rest goes to the mandate's
 * program officers), and the cadence.
 */
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import {
  createLookout,
  updateLookout,
  summarizeLookouts,
  listLookoutFlags,
  queueLookoutEvent,
  getLookout,
  LOOKOUT_BOUNDS,
  LOOKOUT_TRIGGER_KINDS,
} from "../../services/lookout-service.js";
import {
  addFeed,
  feedInbox,
  feedReport,
  getFeed,
  updateFeed,
  FEED_BOUNDS,
  FEED_ITEM_STATUSES,
  FEED_WAKE_RULES,
  type FeedRuleInput,
} from "../../services/feed-service.js";
import { executeReadListing, getReadListingToolDefinition } from "./feed-tools.js";
import { STANDING_ORDER_RETRY_MINUTES } from "../../services/standing-order-service.js";
import { COMMISSION_WINDOW_MAX_HOURS } from "../../services/lookout-window.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const LOOKOUT_MANAGEMENT_TOOL_NAMES = [
  "spawn_lookout",
  "list_lookouts",
  "lookout_report",
  "update_lookout",
  "poke_lookout",
  "add_feed",
  "update_feed",
  "feed_report",
  "feed_items",
  "read_listing",
] as const;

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

export function getLookoutManagementToolDefinitions(): Tool[] {
  return [
    {
      name: "spawn_lookout",
      description:
        "Post a lookout: a standing agent that keeps watch over part of your " +
        "mission and brings what it finds to your program officers. It runs " +
        "from your money, on a heartbeat and on triggers. It can look outward " +
        "(the retraction record, feeds, the open web) and inward: with the " +
        "graph feed it reads the change stream for its territory from where it " +
        "last stopped (new and reopened work on the ledger, messages arriving " +
        "on nodes, accepted contributions, rulings, finished runs and what they " +
        "changed, verdicts moving, requests filed), and queries the graph with " +
        "SQL as it needs. It raises what deserves your money to your program " +
        "officers' inbox, with its reasons, and may commission work itself up " +
        "to the limit you give it. It never writes an assessment. Write the " +
        "brief as you would for a careful person paid to keep watch: the " +
        "territory in your words, what kinds of happening warrant work, and " +
        "what to leave alone. A lookout that reads only what changed since its " +
        "last run costs a small fraction of an assessment. It runs at its " +
        "heartbeat: its first run is opened at once and later ones within " +
        `about ${STANDING_ORDER_RETRY_MINUTES} minutes of falling due, each ` +
        "funded from your escrow within the mandate's pace. Its limits are " +
        "the fields you set here, not figures in the brief: " +
        "commission_limit_owls is the most it may commission alone for ONE " +
        "item; commission_window_owls, if you set it, is the most it may " +
        "commit alone across items in any commission_window_hours (24 by " +
        "default), so that a burst of small items does not add up to a large " +
        "call nobody weighed; without it, what it commissions is bounded only " +
        "by your mandate's pace and escrow. Every run is told these figures as " +
        "the ones it is held to, with what of its window is used. Leave " +
        "numbers out of the brief, or repeat these exactly; a different " +
        "figure in the brief misleads only you.",
      input_schema: {
        type: "object" as const,
        properties: {
          title: { type: "string", description: "A few words, for the mandate page." },
          brief: {
            type: "string",
            description:
              "The lookout's whole instruction set, in your words: scope, " +
              "where to look, what to look out for.",
          },
          heartbeat_hours: {
            type: "number",
            description:
              `How often it runs on its own (default 24; 0 = only on triggers; ` +
              `at most ${LOOKOUT_BOUNDS.heartbeatHours.max}).`,
          },
          triggers: {
            type: "array",
            items: { type: "string", enum: [...LOOKOUT_TRIGGER_KINDS] },
            description:
              "Inputs it also wakes on: 'retraction' (the daily Crossref " +
              "poll matched a retraction or correction to a source in the " +
              "graph), 'manual' (you or the funder poke it with a note), " +
              "'feed' (a feed it follows has new items; added for you with feeds), " +
              "'graph' (the change stream has new entries in its territory).",
          },
          territory: {
            type: "object",
            properties: {
              claim_ids: { type: "array", items: { type: "string" } },
              tags: { type: "array", items: { type: "string" } },
            },
            description:
              "For the graph feed: the part of the graph it follows, as node ids " +
              "(each with everything beneath it) and tag slugs. The brief still " +
              "says what falls under the mission; draw the territory wider than " +
              "the mission rather than narrower. A mandate whose scope is the " +
              "whole graph may leave it out to follow everything.",
          },
          commission_limit_owls: {
            type: "number",
            description:
              "The most it may commission on its own for one item (one pass, " +
              "one ingest), from your money: a per-item limit, not a daily " +
              "one. Above that, or at 0 (the default), it raises the item to " +
              "your program officers. This stored figure is the one the " +
              "lookout is told and held to: an item above it goes to your officers.",
          },
          commission_window_owls: {
            type: "number",
            description:
              "The most it may commit on its own across items within any " +
              "commission_window_hours, from your money (default 0: no window, " +
              "the per-item limit alone). The per-item limit marks what is small " +
              "enough to commit without your officers' weighing; this keeps five " +
              "such items in two minutes from becoming one large call nobody " +
              "weighed. Counted as a pace is: running work holds its budget, " +
              "settled work its spend. An item past it goes to your officers. " +
              "It is a delegation in money, not a reserve: your officers keep " +
              "their room.",
          },
          commission_window_hours: {
            type: "number",
            description: `The window's length in hours (default 24; 1 to ${COMMISSION_WINDOW_MAX_HOURS}).`,
          },
          model: {
            type: "string",
            description:
              "Optional model id, any the deployment serves (Opus or Fable for a " +
              "harder watch); default LOOKOUT_MODEL. Every model has web search.",
          },
          feeds: {
            type: "array",
            items: { type: "string" },
            description:
              "URLs to follow: a feed, or any page that leads to one (a " +
              "Substack, a LessWrong user or tag page, a blog, an arXiv " +
              "listing). Each is added with the default wake rule (batch); " +
              "tune or set auto_ingest with update_feed.",
          },
        },
        required: ["title", "brief"],
      },
    },
    {
      name: "add_feed",
      description:
        "Have a lookout follow an RSS or Atom feed: an author, a " +
        "publication, a tag, a category. Give the feed URL or any page that " +
        "leads to one; it is discovered. Polling is free; new items land in " +
        "the lookout's inbox, and the WAKE RULE decides when they are worth " +
        "a funded run: batch (default: batch_size new items, or the oldest " +
        "has waited max_wait_hours), each (any new item), heartbeat (items " +
        "wait for the lookout's heartbeat), paused (keeps polling, never " +
        "wakes), or auto_ingest (no run at all: each new item becomes a " +
        "ingest, commissioned at the ingest's cap within the lookout's " +
        "commission limit and otherwise raised to your program officers, " +
        "for a source you already trust wholesale). min_wake_hours spaces wakes " +
        "out. The first poll records what the feed already carries as seen, " +
        "without queueing it, unless queue_current puts those items in the " +
        "inbox to be worked as new ones are. feed_items lists a feed's items, " +
        "the seen ones included, whatever the feed is read through; " +
        "update_feed with queue_seen queues the seen ones later. The brief, " +
        "not the feed, decides relevance: a " +
        "topic is a broad feed plus a brief saying what is in scope. When " +
        "you want one subject from a source that writes about many, set " +
        "ingest_focus: its ingests then extract only the claims on that " +
        "subject, not every aside the articles carry. On the public graph, " +
        "https://commonnotes.net is a feed too: the posts Common Notes lists " +
        "for notes (articles; not videos), each with its full text, for a " +
        "Correspondent whose outlet is Common Notes to read.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          url: { type: "string" },
          queue_current: {
            type: "boolean",
            description:
              "Put the items the feed carries now in the lookout's inbox as new, " +
              "so the wake rule (or auto_ingest) takes them up with what arrives " +
              "later. Default false: they are recorded as seen.",
          },
          ...FEED_RULE_PROPERTIES,
        },
        required: ["lookout_id", "url"],
      },
    },
    {
      name: "update_feed",
      description:
        "Change a feed's wake rule, cadence, retention, or default focus, " +
        "or remove it (status=removed) or bring it back (status=active). " +
        "Only the fields you give change. queue_seen puts the items recorded " +
        "as seen at subscription in the lookout's inbox as new, worked under " +
        "the feed's rule as it stands after this change.",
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
        "A lookout's feeds, one row each: the rule, poll health, and how its " +
        "items fared (seen at subscribe, waiting, deferred, ingested, " +
        "auto-ingested, skipped, expired unread), and what its ingests " +
        "produced in the graph (sources, claims). The evidence for keeping, " +
        "retuning, or cutting a feed: many expired items mean the lookout " +
        "cannot keep up; ingests that yield no claims mean the feed is noise. " +
        "feed_items lists the items themselves.",
      input_schema: {
        type: "object" as const,
        properties: { lookout_id: { type: "string" } },
        required: ["lookout_id"],
      },
    },
    {
      name: "feed_items",
      description:
        "A lookout's feed items as its feeds recorded them: title, author, " +
        "date, link, a short summary where the feed gave one, and status " +
        "(seen: recorded when the feed was first followed; new and deferred: " +
        "waiting for the lookout; ingested, skipped, expired). These are the " +
        "poller's own records, so a feed read through a keyed API lists here " +
        "though read_listing cannot open it. Every status by default; filter " +
        "by feed_id and statuses, newest first unless you ask for oldest, " +
        "30 a call (up to 100), paged with offset.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          feed_id: { type: "string" },
          statuses: { type: "array", items: { type: "string", enum: [...FEED_ITEM_STATUSES] } },
          order: { type: "string", enum: ["newest", "oldest"] },
          limit: { type: "number" },
          offset: { type: "number" },
        },
        required: ["lookout_id"],
      },
    },
    getReadListingToolDefinition(),
    {
      name: "list_lookouts",
      description:
        "Your mandate's lookouts: brief, cadence, triggers, bounds, runs so " +
        "far, pending inputs, the last note, and each one's precision: of " +
        "the reassessments it asked for, how many ran and how many changed " +
        "a verdict or moved credence. A watch that raises noise is spending " +
        "your attention; tighten its brief or retire it.",
      input_schema: { type: "object" as const, properties: {}, required: [] },
    },
    {
      name: "lookout_report",
      description:
        "One lookout's recent flags in full: what it raised, the rationale, " +
        "the value it wrote, and what became of each (waiting, ran and " +
        "moved, ran and unchanged). Read this before rewriting a brief.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          limit: { type: "number", description: "Default 30." },
        },
        required: ["lookout_id"],
      },
    },
    {
      name: "update_lookout",
      description:
        "Amend a lookout you posted: its brief, title, cadence, triggers, " +
        "bounds, model, or status (active | paused | retired). Only the " +
        "fields you give change. Retiring is final; pausing keeps its " +
        "workspace for a later resume.",
      input_schema: {
        type: "object" as const,
        properties: {
          lookout_id: { type: "string" },
          title: { type: "string" },
          brief: { type: "string" },
          status: { type: "string", enum: ["active", "paused", "retired"] },
          heartbeat_hours: { type: "number" },
          triggers: { type: "array", items: { type: "string", enum: [...LOOKOUT_TRIGGER_KINDS] } },
          territory: {
            type: "object",
            properties: {
              claim_ids: { type: "array", items: { type: "string" } },
              tags: { type: "array", items: { type: "string" } },
            },
          },
          commission_limit_owls: {
            type: "number",
            description: "The most it may commission alone for one item, in owls; its runs are told and held to this figure.",
          },
          commission_window_owls: {
            type: "number",
            description:
              "The most it may commit alone across items within any commission_window_hours, in owls; 0 removes the window. " +
              "Its runs are told and held to this figure, with what of it is used.",
          },
          commission_window_hours: {
            type: "number",
            description: `The window's length in hours (1 to ${COMMISSION_WINDOW_MAX_HOURS}); given alone, the owls stay as they are.`,
          },
          model: { type: "string" },
        },
        required: ["lookout_id"],
      },
    },
    {
      name: "poke_lookout",
      description:
        "Queue an input for a lookout so its next run reads it: something " +
        "you learned that it should check, a source to look at, a question. " +
        "The run is paid from your escrow like any other; the note is " +
        "data to the lookout, not an instruction that bypasses its brief.",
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

/**
 * Execute one of the lookout management tools for `grantId`; null for any
 * other tool name. `createdBy` records which path stood a lookout up.
 */
export async function executeLookoutManagementTool(
  grantId: string,
  name: string,
  toolInput: Record<string, unknown>,
  opts: { createdBy: string }
): Promise<string | null> {
  if (name === "spawn_lookout") {
    const feedUrls = Array.isArray(toolInput.feeds)
      ? toolInput.feeds.map(String).filter(Boolean).slice(0, FEED_BOUNDS.feedsPerLookout)
      : [];
    const triggers =
      feedUrls.length > 0
        ? [...new Set([...(Array.isArray(toolInput.triggers) ? toolInput.triggers.map(String) : []), "feed"])]
        : toolInput.triggers;
    const res = await createLookout({
      grantId,
      title: String(toolInput.title ?? ""),
      brief: String(toolInput.brief ?? ""),
      heartbeatHours:
        toolInput.heartbeat_hours === undefined ? undefined : Number(toolInput.heartbeat_hours),
      triggers,
      model: typeof toolInput.model === "string" ? toolInput.model : null,
      commissionLimitOwls:
        toolInput.commission_limit_owls === undefined ? undefined : Number(toolInput.commission_limit_owls),
      commissionWindow: windowOf(toolInput),
      territory: territoryOf(toolInput.territory),
      createdBy: opts.createdBy,
    });
    if (!res.ok) return JSON.stringify({ success: false, code: res.code, problem: res.message });
    const feeds = [];
    for (const url of feedUrls) {
      const f = await addFeed({ grantId, lookoutId: res.lookoutId, url, createdBy: opts.createdBy });
      feeds.push(
        f.ok
          ? { url, success: true, feed_id: f.feed_id, feed_url: f.feed_url, title: f.title, items_now: f.items_now }
          : { url, success: false, code: f.code, problem: f.problem }
      );
    }
    // Its first run is due now: its row opens at once, and the executor's
    // next tick funds it, rather than waiting for the scheduler.
    const { openDueAgentRuns } = await import("../../services/action-service.js");
    await openDueAgentRuns().catch((err: unknown) =>
      console.warn(`[lookouts] opening the first run failed: ${err instanceof Error ? err.message : String(err)}`)
    );
    const posted = await getLookout(res.lookoutId);
    return JSON.stringify({
      success: true,
      lookout_id: res.lookoutId,
      // The limits it is held to, as stored: what its every run is told.
      ...(posted
        ? {
            heartbeat_hours: posted.heartbeat_hours,
            commission_limit_owls_per_item: Number(posted.commission_limit_micro_usd ?? 0) / 1_000_000,
            commission_window:
              Number(posted.commission_window_micro_usd ?? 0) > 0
                ? {
                    owls: Number(posted.commission_window_micro_usd) / 1_000_000,
                    hours: Number(posted.commission_window_hours ?? 24),
                  }
                : "none: the per-item limit alone, within your pace",
          }
        : {}),
      ...(feeds.length > 0 ? { feeds } : {}),
      note:
        "Posted. Its first run is open now and is funded from your escrow at " +
        "the executor's next tick; after that it runs at its heartbeat, within " +
        `about ${STANDING_ORDER_RETRY_MINUTES} minutes of each falling due, and ` +
        "when a trigger fires. It leaves a note on the mandate page each run, " +
        "and its flags reach you in your session's briefing. Its runs are told " +
        "the heartbeat, the per-item commission limit and the window above as the figures they " +
        "are held to, whatever the brief says." +
        (feeds.length > 0
          ? " Each feed's current items are recorded as already seen; new ones wake it by the feed's rule."
          : ""),
    });
  }
  if (name === "list_lookouts") {
    const lookouts = await summarizeLookouts(grantId);
    return JSON.stringify({ lookouts: lookouts.length, rows: lookouts });
  }
  if (name === "lookout_report") {
    const lookoutId = String(toolInput.lookout_id ?? "");
    const lookout = UUID_RE.test(lookoutId) ? await getLookout(lookoutId) : null;
    if (!lookout || lookout.grant_id !== grantId) {
      return JSON.stringify({ success: false, problem: "no such lookout on this mandate" });
    }
    const flags = await listLookoutFlags(lookoutId, {
      limit: Math.min(100, Math.max(1, Number(toolInput.limit ?? 30) || 30)),
    });
    return JSON.stringify({
      lookout: { id: lookout.id, title: lookout.title, status: lookout.status, workspace: lookout.workspace },
      flags: flags.length,
      rows: flags,
    });
  }
  if (name === "update_lookout") {
    const res = await updateLookout({
      grantId,
      lookoutId: String(toolInput.lookout_id ?? ""),
      ...(toolInput.title !== undefined ? { title: String(toolInput.title) } : {}),
      ...(toolInput.brief !== undefined ? { brief: String(toolInput.brief) } : {}),
      ...(toolInput.status !== undefined ? { status: String(toolInput.status) } : {}),
      ...(toolInput.heartbeat_hours !== undefined
        ? { heartbeatHours: Number(toolInput.heartbeat_hours) }
        : {}),
      ...(toolInput.triggers !== undefined ? { triggers: toolInput.triggers } : {}),
      ...(toolInput.commission_limit_owls !== undefined
        ? { commissionLimitOwls: Number(toolInput.commission_limit_owls) }
        : {}),
      ...(windowOf(toolInput) ? { commissionWindow: windowOf(toolInput) } : {}),
      ...(toolInput.territory !== undefined ? { territory: territoryOf(toolInput.territory) } : {}),
      ...(toolInput.model !== undefined ? { model: String(toolInput.model) } : {}),
    });
    return JSON.stringify(
      res.ok ? { success: true, lookout_id: res.lookoutId } : { success: false, code: res.code, problem: res.message }
    );
  }
  if (name === "add_feed") {
    const res = await addFeed({
      grantId,
      lookoutId: String(toolInput.lookout_id ?? ""),
      url: String(toolInput.url ?? ""),
      rule: feedRuleFrom(toolInput),
      ...(typeof toolInput.ingest_focus === "string" ? { ingestFocus: toolInput.ingest_focus } : {}),
      ...(toolInput.queue_current === true ? { queueCurrent: true } : {}),
      createdBy: opts.createdBy,
    });
    return JSON.stringify(res.ok ? { success: true, ...res } : { success: false, code: res.code, problem: res.problem });
  }
  if (name === "update_feed" || name === "feed_report" || name === "feed_items") {
    const lookoutId = String(toolInput.lookout_id ?? "");
    const lookout = UUID_RE.test(lookoutId) ? await getLookout(lookoutId) : null;
    if (!lookout || lookout.grant_id !== grantId) {
      return JSON.stringify({ success: false, problem: "no such lookout on this mandate" });
    }
    if (name === "feed_report") {
      const rows = await feedReport(lookoutId);
      return JSON.stringify({ lookout: { id: lookout.id, title: lookout.title }, feeds: rows.length, rows });
    }
    if (name === "feed_items") {
      const feedId = typeof toolInput.feed_id === "string" && toolInput.feed_id ? toolInput.feed_id : null;
      if (feedId) {
        const feed = UUID_RE.test(feedId) ? await getFeed(feedId) : null;
        if (!feed || feed.lookout_id !== lookoutId) {
          return JSON.stringify({ success: false, problem: "no such feed on this lookout" });
        }
      }
      const statuses = Array.isArray(toolInput.statuses) && toolInput.statuses.length > 0
        ? toolInput.statuses.map(String)
        : [...FEED_ITEM_STATUSES];
      return JSON.stringify(
        await feedInbox({
          lookoutId,
          feedId,
          statuses,
          order: toolInput.order === "oldest" ? "oldest" : "newest",
          limit: Number(toolInput.limit ?? 30),
          offset: Number(toolInput.offset ?? 0),
        })
      );
    }
    const feed = await getFeed(String(toolInput.feed_id ?? ""));
    if (!feed || feed.lookout_id !== lookoutId) {
      return JSON.stringify({ success: false, problem: "no such feed on this lookout" });
    }
    const res = await updateFeed({
      lookoutId,
      feedId: feed.id,
      by: "grantmaker",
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
  const listing = await executeReadListing(name, toolInput);
  if (listing !== null) return listing;
  if (name === "poke_lookout") {
    const lookoutId = String(toolInput.lookout_id ?? "");
    const lookout = UUID_RE.test(lookoutId) ? await getLookout(lookoutId) : null;
    if (!lookout || lookout.grant_id !== grantId) {
      return JSON.stringify({ success: false, problem: "no such lookout on this mandate" });
    }
    const note = String(toolInput.note ?? "").trim().slice(0, LOOKOUT_BOUNDS.noteChars);
    if (!note) return JSON.stringify({ success: false, problem: "say something" });
    const res = await queueLookoutEvent({
      lookoutId,
      kind: "manual",
      payload: { note, from: opts.createdBy },
    });
    return JSON.stringify(
      res.queued
        ? { success: true, note: "Queued; the lookout reads it on its next funded run." }
        : { success: false, problem: "the lookout is not active" }
    );
  }
  return null;
}

/** A tool's territory input, as the service takes it. */
/** The commission window from a spawn or update input; undefined when neither part is given. */
function windowOf(toolInput: Record<string, unknown>): { owls?: number; hours?: number } | undefined {
  const owls = toolInput.commission_window_owls;
  const hours = toolInput.commission_window_hours;
  if (owls === undefined && hours === undefined) return undefined;
  return {
    ...(owls !== undefined ? { owls: Number(owls) } : {}),
    ...(hours !== undefined ? { hours: Number(hours) } : {}),
  };
}

function territoryOf(raw: unknown): { claimIds?: unknown; tagSlugs?: unknown } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const t = raw as { claim_ids?: unknown; tags?: unknown };
  return { claimIds: t.claim_ids, tagSlugs: t.tags };
}
