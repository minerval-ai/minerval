/**
 * feed_items: a lookout's feed items as the poller recorded them (#1366).
 *
 * Every agent has it (CLAUDE.md, "Constraints on agents"). It takes the
 * lookout it reads as a parameter, so it needs no mandate or lookout of the
 * caller's own; what a run can read of a lookout and its items is what its
 * label reads (db/clearance.ts), as for any other read.
 *
 * Null-delegate convention: `executeFeedItemsTool` returns null for any
 * other tool name, so an agent wires it with one spread and one early return.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { FEED_ITEM_STATUSES, feedInbox, getFeed } from "../../services/feed-service.js";
import { getLookout } from "../../services/lookout-service.js";

export const FEED_ITEMS_TOOL_NAME = "feed_items";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getFeedItemsToolDefinition(): Anthropic.Tool {
  return {
    name: FEED_ITEMS_TOOL_NAME,
    description:
      "The items a lookout's feeds recorded, from the poller's own records: title, author, date, link, the " +
      "feed's summary where it gave one, and status (seen: recorded when the feed was first followed; new and " +
      "deferred: waiting for the lookout; ingested, skipped, expired). A feed read through a keyed API lists " +
      "here too. Every status unless statuses narrows it; feed_id narrows to one feed. Newest first unless " +
      "order is oldest; 30 a call by default, at most 100, paged with offset (next_offset in the reply).",
    input_schema: {
      type: "object" as const,
      properties: {
        lookout_id: { type: "string", description: "The lookout whose feeds' items to list." },
        feed_id: { type: "string" },
        statuses: { type: "array", items: { type: "string", enum: [...FEED_ITEM_STATUSES] } },
        order: { type: "string", enum: ["newest", "oldest"] },
        limit: { type: "number" },
        offset: { type: "number" },
      },
      required: ["lookout_id"],
    },
  };
}

export async function executeFeedItemsTool(name: string, input: Record<string, unknown>): Promise<string | null> {
  if (name !== FEED_ITEMS_TOOL_NAME) return null;
  const lookoutId = typeof input.lookout_id === "string" ? input.lookout_id.trim() : "";
  const lookout = UUID_RE.test(lookoutId) ? await getLookout(lookoutId) : null;
  if (!lookout) return JSON.stringify({ success: false, problem: "No lookout with that id is read at this run's label." });
  const feedId = typeof input.feed_id === "string" && input.feed_id.trim() ? input.feed_id.trim() : null;
  if (feedId) {
    const feed = UUID_RE.test(feedId) ? await getFeed(feedId) : null;
    if (!feed || feed.lookout_id !== lookoutId) {
      return JSON.stringify({ success: false, problem: "No such feed on this lookout." });
    }
  }
  const statuses =
    Array.isArray(input.statuses) && input.statuses.length > 0 ? input.statuses.map(String) : [...FEED_ITEM_STATUSES];
  return JSON.stringify({
    lookout: { id: lookout.id, title: lookout.title },
    ...(await feedInbox({
      lookoutId,
      feedId,
      statuses,
      order: input.order === "oldest" ? "oldest" : "newest",
      limit: Number(input.limit ?? 30),
      offset: Number(input.offset ?? 0),
    })),
  });
}
