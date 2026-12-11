/**
 * Feed tools (#305): the lookout's inbox of items from the feeds it
 * follows, its own feeds' rules, and read_listing, shared with the lookout
 * tools (lookout-tools.ts). A mandate's lookout and a node's have the same
 * tools; what it commissions is paid from the money behind it, and what it
 * raises goes to whoever posted it (lookout-service.ts, actOnFind).
 *
 * The lookout reads at whatever depth it judges the job needs — a lead, an
 * outline, one section, or the whole document in pages. Nothing here
 * narrows that; what bounds a run's spending is the mechanism around it
 * (the run's budget, shown after every turn, and the mandate's escrow and
 * day). What a read costs is reported back on every call so the lookout
 * can weigh it.
 *
 * Null-delegate convention: `execute` returns null for any other tool
 * name, so an agent wires these with one spread and one early return.
 */
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import {
  feedInbox,
  readItem,
  readListing,
  triageItems,
  updateFeed,
  FEED_WAKE_RULES,
  READ_VIEWS,
  TRIAGE_DECISIONS,
} from "../../services/feed-service.js";
import { flagNote } from "../../services/lookout-service.js";

export const READ_LISTING_TOOL_NAME = "read_listing";

export function getReadListingToolDefinition(): Tool {
  return {
    name: READ_LISTING_TOOL_NAME,
    description:
      "List the links a listing points to (an archive page, an author's " +
      "post index, a sitemap, a feed), 100 at a time (page with offset). " +
      "For a page it also names any RSS/Atom feeds the page advertises. " +
      "Use it to explore what a source has published before deciding what " +
      "to watch or ingest. Nothing is ingested; the listing is data.",
    input_schema: {
      type: "object" as const,
      properties: {
        url: { type: "string" },
        offset: { type: "number", description: "From next_offset of the previous call." },
      },
      required: ["url"],
    },
  };
}

export async function executeReadListing(
  name: string,
  input: Record<string, unknown>
): Promise<string | null> {
  if (name !== READ_LISTING_TOOL_NAME) return null;
  return JSON.stringify(await readListing(String(input.url ?? ""), Number(input.offset ?? 0)));
}

export function getLookoutFeedToolDefinitions(): Tool[] {
  return [
    {
      name: "feed_inbox",
      description:
        "Your inbox: items from the feeds you follow, as short rows (title, " +
        "author, date, one-line summary, link, status), newest first unless " +
        "you ask for oldest. Defaults to items waiting for you (new and " +
        "deferred); ask for 'seen' to see what a feed carried when it was " +
        "first followed, or 'skipped'/'expired'/'ingested' to review. Filter " +
        "by feed_id; page with offset.",
      input_schema: {
        type: "object" as const,
        properties: {
          feed_id: { type: "string" },
          statuses: {
            type: "array",
            items: { type: "string", enum: ["new", "deferred", "seen", "ingested", "skipped", "expired"] },
          },
          order: { type: "string", enum: ["newest", "oldest"] },
          limit: { type: "number", description: "Default 30, max 100." },
          offset: { type: "number" },
        },
        required: [],
      },
    },
    {
      name: "read_item",
      description:
        "Read one inbox item at the depth you want. view=lead: the opening " +
        "text, the headings, and the outbound links (what the post cites or " +
        "answers). view=outline: its sections and their lengths. " +
        "view=section with section=n: one section. view=full with page=n: " +
        "the whole document, about 12,000 characters a page. Text comes " +
        "from the feed's own copy when that is the whole item, else from " +
        "the page (fetched once and cached, so ingesting it later reuses " +
        "the fetch); from='page' or 'feed' forces one. Every result says " +
        "whether the URL is already a source in the graph, and how much " +
        "you have read this run.",
      input_schema: {
        type: "object" as const,
        properties: {
          item_id: { type: "string" },
          view: { type: "string", enum: [...READ_VIEWS] },
          section: { type: "number" },
          page: { type: "number" },
          from: { type: "string", enum: ["feed", "page"] },
        },
        required: ["item_id"],
      },
    },
    {
      name: "triage_items",
      description:
        "Record your decision on inbox items, many per call. ingest: raise " +
        "the item's URL for ingestion, as propose_ingest does: commissioned " +
        "within your limits, or raised as propose_ingest raises (refused for a " +
        "URL already read in full or for the same focus, or already on the " +
        "mandate's plan). skip: not worth ingesting. defer: come back " +
        "to it on a later run. A reason is optional, and for an ingest it " +
        "becomes the plan item's rationale. An ingest carries the feed's " +
        "default focus, if it has one, unless you give your own: a focus " +
        "has the extractor propose only the claims bearing on that subject, " +
        "and \"\" asks for the whole document. skip_rest skips everything still waiting from one " +
        "feed (optionally only items that arrived before a time). Untriaged " +
        "items stay in the inbox until the feed's retention expires them.",
      input_schema: {
        type: "object" as const,
        properties: {
          decisions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                item_id: { type: "string" },
                decision: { type: "string", enum: [...TRIAGE_DECISIONS] },
                reason: { type: "string" },
                focus: { type: "string", description: "ingest only: the subject to read it for; \"\" for the whole document." },
                budget_owls: {
                  type: "number",
                  description: "ingest only: the ingest's budget, as for propose_ingest; within your limit it is commissioned, otherwise raised.",
                },
              },
              required: ["item_id", "decision"],
            },
          },
          skip_rest: {
            type: "object",
            properties: {
              feed_id: { type: "string" },
              before: { type: "string", description: "ISO time; only items that arrived before it." },
              reason: { type: "string" },
            },
            required: ["feed_id"],
          },
        },
        required: [],
      },
    },
    {
      name: "set_feed_rule",
      description:
        "Change one of your feeds: when it wakes you, its cadence, its default " +
        "focus, or whether you follow it at all. wake=batch: when batch_size new " +
        "items have arrived since you were last woken for it, or the oldest has " +
        "waited max_wait_hours; wake=each: on any new item; wake=heartbeat: " +
        "never, its items wait for your heartbeat; wake=paused: never, it keeps " +
        "polling; wake=auto_ingest: no run, each new item is an ingest, " +
        "commissioned within your limits from the money you run on and raised " +
        "otherwise, as triage_items' ingest is, without your reading it. " +
        "min_wake_hours spaces wakes out; poll_hours is how often it is " +
        "checked; retain_days is how long an untriaged item waits before it " +
        "expires. ingest_focus is the subject every ingest from it is read " +
        "for unless a triage gives its own (\"\" clears it). status=removed " +
        "stops following it; status=active brings it back. queue_seen puts " +
        "the items recorded as seen when the feed was first followed in your " +
        "inbox as new, worked under the feed's rule as it stands after this " +
        "change; the result says how many were queued. A note of 10 " +
        "characters or more reaches whoever posted you with the change, as " +
        "leave_note does.",
      input_schema: {
        type: "object" as const,
        properties: {
          feed_id: { type: "string" },
          wake: { type: "string", enum: [...FEED_WAKE_RULES] },
          batch_size: { type: "number" },
          max_wait_hours: { type: "number" },
          min_wake_hours: { type: "number" },
          poll_hours: { type: "number" },
          retain_days: { type: "number" },
          ingest_focus: { type: "string" },
          status: { type: "string", enum: ["active", "removed"] },
          queue_seen: { type: "boolean" },
          note: { type: "string" },
        },
        required: ["feed_id"],
      },
    },
    getReadListingToolDefinition(),
  ];
}

/**
 * The executor for one run. `commissionLimitMicroUsd` is the most the
 * lookout may commission alone; `onIngested` counts what it raised.
 */
export function createLookoutFeedTools(ctx: {
  lookoutId: string;
  /** The lookout's mandate; null for a node's lookout. */
  grantId: string | null;
  commissionLimitMicroUsd: number;
  onIngested: (n: number) => void;
}): {
  definitions: Tool[];
  execute: (name: string, input: Record<string, unknown>) => Promise<string | null>;
  charsRead: () => number;
} {
  let charsRead = 0;
  return {
    definitions: getLookoutFeedToolDefinitions(),
    charsRead: () => charsRead,
    execute: async (name, input) => {
      const listing = await executeReadListing(name, input);
      if (listing !== null) return listing;
      if (name === "feed_inbox") {
        return JSON.stringify(
          await feedInbox({
            lookoutId: ctx.lookoutId,
            feedId: typeof input.feed_id === "string" ? input.feed_id : null,
            statuses: Array.isArray(input.statuses) ? input.statuses.map(String) : undefined,
            order: input.order === "oldest" ? "oldest" : "newest",
            limit: Number(input.limit ?? 30),
            offset: Number(input.offset ?? 0),
          })
        );
      }
      if (name === "read_item") {
        const res = await readItem({
          lookoutId: ctx.lookoutId,
          itemId: String(input.item_id ?? ""),
          view: typeof input.view === "string" ? input.view : "lead",
          section: input.section === undefined ? undefined : Number(input.section),
          page: input.page === undefined ? undefined : Number(input.page),
          from: input.from === "page" || input.from === "feed" ? input.from : undefined,
        });
        if (!res.ok) return JSON.stringify(res);
        charsRead += res.chars_returned;
        return JSON.stringify({
          ...res,
          // About four characters a token: what this run's reading has cost in context.
          read_this_run: { chars: charsRead, approx_tokens: Math.round(charsRead / 4) },
        });
      }
      if (name === "triage_items") {
        const skip = input.skip_rest as Record<string, unknown> | undefined;
        const res = await triageItems({
          lookoutId: ctx.lookoutId,
          grantId: ctx.grantId,
          decisions: Array.isArray(input.decisions)
            ? (input.decisions as Array<Record<string, unknown>>)
            : [],
          skipRest:
            skip && typeof skip.feed_id === "string"
              ? {
                  feedId: skip.feed_id,
                  before: typeof skip.before === "string" ? skip.before : null,
                  reason: typeof skip.reason === "string" ? skip.reason : null,
                }
              : null,
          commissionLimitMicroUsd: ctx.commissionLimitMicroUsd,
        });
        if (res.ingested > 0) ctx.onIngested(res.ingested);
        return JSON.stringify(res);
      }
      if (name === "set_feed_rule") {
        const res = await updateFeed({
          lookoutId: ctx.lookoutId,
          feedId: String(input.feed_id ?? ""),
          rule: {
            wake: input.wake,
            batchSize: input.batch_size,
            maxWaitHours: input.max_wait_hours,
            minWakeHours: input.min_wake_hours,
            pollHours: input.poll_hours,
            retainDays: input.retain_days,
          },
          ...(typeof input.status === "string" ? { status: input.status } : {}),
          ...(typeof input.ingest_focus === "string" ? { ingestFocus: input.ingest_focus } : {}),
          ...(input.queue_seen === true ? { queueSeen: true } : {}),
        });
        // The why reaches whoever posted the lookout with the change.
        const note = typeof input.note === "string" ? input.note.trim() : "";
        if (res.ok && note.length >= 10) {
          await flagNote({
            lookoutId: ctx.lookoutId,
            text: `Changed feed ${res.feed_id}: ${note}`,
          });
        }
        return JSON.stringify(res);
      }
      return null;
    },
  };
}
