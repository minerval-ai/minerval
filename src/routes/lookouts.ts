/**
 * Lookout routes that serve any lookout, a mandate's or a node's.
 *
 *   GET /lookouts/:id/feed-items — the items its feeds recorded, as the
 *     poller recorded them: what the agents' feed_items tool reads
 *     (llm/tools/feed-items-tool.ts), so a caller over MCP, the Assistant
 *     among them, reads the same.
 *
 * Reads are public like the lookout's own record (GET
 * /mandates/:id/lookouts/:lookoutId, GET /claims/:claim_id/lookouts): no
 * credentials required, and what a caller is shown is what the labels it
 * reads hold. A lookout, a feed or an item at a label the request does not
 * read is not found, as on those routes.
 */
import type { FastifyInstance } from "fastify";
import { FEED_ITEM_STATUSES, feedInbox, getFeed } from "../services/feed-service.js";
import { getLookout } from "../services/lookout-service.js";

export async function lookoutRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Params: { id: string };
    Querystring: { feed_id?: string; status?: string; order?: "newest" | "oldest"; limit?: number; offset?: number };
  }>(
    "/:id/feed-items",
    {
      schema: {
        tags: ["lookouts"],
        summary:
          "The items a lookout's feeds recorded, from the poller's own records: title, author, date, link, the " +
          "feed's summary where it gave one, and status (seen: recorded when the feed was first followed; new and " +
          "deferred: waiting for the lookout; ingested, skipped, expired). A mandate's lookout or a node's alike. " +
          "Every status unless status narrows it (comma-separated); feed_id narrows to one feed. Newest first " +
          "unless order is oldest; paged with offset (next_offset in the reply)",
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
        },
        querystring: {
          type: "object",
          properties: {
            feed_id: { type: "string", format: "uuid" },
            status: {
              type: "string",
              description: `Comma-separated, any of ${FEED_ITEM_STATUSES.join(", ")}.`,
            },
            order: { type: "string", enum: ["newest", "oldest"], default: "newest" },
            limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
            offset: { type: "integer", minimum: 0, default: 0 },
          },
        },
      },
      handler: async (request, reply) => {
        const lookout = await getLookout(request.params.id);
        if (!lookout) return reply.code(404).send({ error: "Lookout not found", code: "NOT_FOUND" });
        const feedId = request.query.feed_id ?? null;
        if (feedId) {
          const feed = await getFeed(feedId);
          if (!feed || feed.lookout_id !== lookout.id) {
            return reply.code(404).send({ error: "No such feed on this lookout", code: "NOT_FOUND" });
          }
        }
        const asked = (request.query.status ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const unknown = asked.filter((s) => !(FEED_ITEM_STATUSES as readonly string[]).includes(s));
        if (unknown.length > 0) {
          return reply.code(400).send({
            error: `Unknown status ${unknown.map((u) => `"${u}"`).join(", ")}; a status is one of ${FEED_ITEM_STATUSES.join(", ")}.`,
            code: "BAD_STATUS",
          });
        }
        const page = await feedInbox({
          lookoutId: lookout.id,
          feedId,
          statuses: asked.length > 0 ? asked : [...FEED_ITEM_STATUSES],
          order: request.query.order === "oldest" ? "oldest" : "newest",
          limit: request.query.limit ?? 30,
          offset: request.query.offset ?? 0,
        });
        return reply.send({
          lookout: {
            id: lookout.id,
            title: lookout.title,
            mandate_id: lookout.grant_id,
            node_id: lookout.node_id,
          },
          ...page,
        });
      },
    }
  );
}
