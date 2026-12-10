/**
 * /graph (docs/graph-view.md): the whole graph a reader may read, as a map,
 * and one tag of it laid out. Read-only; the web page /graph draws these,
 * and an agent asking what the graph covers reads /graph/tags.
 *
 * Arrays are given column by column, so the whole graph's places fit in a
 * small answer; text is not given for the whole graph (GET /claims/cards
 * gives it for the nodes in view).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { graphEdges, graphLabels, graphLayout, graphTag, graphTags } from "../services/graph-service.js";

const strings = { type: "array", items: { type: "string" } } as const;
const nullableStrings = { type: "array", items: { type: "string", nullable: true } } as const;
const numbers = { type: "array", items: { type: "number" } } as const;

const NOT_FOUND = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: { code: { type: "string" }, message: { type: "string" }, request_id: { type: "string" } },
    },
  },
} as const;

const tagParams = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(150),
});

/** `?at=`: read the map at one label, as its readers have it. */
const AT = {
  type: "string",
  maxLength: 63,
  description:
    "Read at this label: only what its readers read, each node's status as it stands at the label, " +
    "and each node marked as the label's own or as one below that it judges. One of `labels` from /graph/layout.",
} as const;
const atQuery = { type: "object", properties: { at: AT } } as const;
const layerMarks = { type: "array", items: { type: "string", nullable: true } } as const;

/**
 * The label to read at, or null for everything the reader reads. A label
 * that holds no node the reader reads is refused, in the same words whether
 * it is unknown, empty or unread, so the refusal says nothing a reader may
 * not know. Replies and returns undefined when it refuses.
 */
async function readAt(request: FastifyRequest, reply: FastifyReply): Promise<string | null | undefined> {
  const at = (request.query as { at?: string }).at?.trim();
  if (!at) return null;
  if ((await graphLabels()).some((l) => l.name === at)) return at;
  await reply.code(404).send({
    error: { code: "NOT_FOUND", message: `No node you read is at a label called "${at}"`, request_id: request.id },
  });
  return undefined;
}

const LABELS = {
  type: "array",
  items: { type: "object", properties: { name: { type: "string" }, nodes: { type: "integer" } } },
} as const;

const TAG_REF = { type: "object", properties: { slug: { type: "string" }, name: { type: "string" } } } as const;

export async function graphRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/layout",
    {
      schema: {
        tags: ["graph"],
        summary:
          "Where every node sits on the whole-graph map, with its kind, status, importance and whether work is under way, column by column",
        description:
          "With `at`, read at one label: only what its readers read, statuses as they stand there, and " +
          "`layer` ('own' for the label's own nodes, 'judged' for a node below it has a judgment of) with " +
          "`below` (for a judged node, the status standing beneath the label). `labels` lists the labels " +
          "the map may be read at.",
        querystring: atQuery,
        response: {
          200: {
            type: "object",
            properties: {
              version: { type: "integer", nullable: true },
              nodes: {
                type: "object",
                properties: {
                  id: strings,
                  x: numbers,
                  y: numbers,
                  kind: strings,
                  status: nullableStrings,
                  importance: numbers,
                  work: { type: "array", items: { type: "boolean" } },
                  layer: layerMarks,
                  below: nullableStrings,
                },
              },
              unplaced: { type: "integer" },
              at: { type: "string", nullable: true },
              labels: LABELS,
            },
          },
          404: NOT_FOUND,
        },
      },
    },
    async (request, reply) => {
      const at = await readAt(request, reply);
      if (at === undefined) return reply;
      return reply.send(await graphLayout(at));
    }
  );

  app.get(
    "/edges",
    {
      schema: {
        tags: ["graph"],
        summary: "Every edge between nodes on the map: parent, child and relation, column by column",
        querystring: atQuery,
        response: {
          200: {
            type: "object",
            properties: { parent: strings, child: strings, relation: strings },
          },
          404: NOT_FOUND,
        },
      },
    },
    async (request, reply) => {
      const at = await readAt(request, reply);
      if (at === undefined) return reply;
      return reply.send(await graphEdges(at));
    }
  );

  app.get(
    "/tags",
    {
      schema: {
        tags: ["graph"],
        summary:
          "The graph by tag: each tag's node count, where its nodes sit on the map, its edges inside and out, its work under way, and the edges joining tags",
        description: "With `at`, read at one label, and each tag says how many of its nodes are the label's own (`own`).",
        querystring: atQuery,
        response: {
          200: {
            type: "object",
            properties: {
              tags: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    slug: { type: "string" },
                    name: { type: "string" },
                    count: { type: "integer" },
                    area: {
                      type: "object",
                      nullable: true,
                      properties: { x: { type: "number" }, y: { type: "number" }, rx: { type: "number" }, ry: { type: "number" } },
                    },
                    edges_inside: { type: "integer" },
                    edges_out: { type: "integer" },
                    work: { type: "integer" },
                    own: { type: "integer" },
                  },
                },
              },
              bundles: {
                type: "array",
                items: {
                  type: "object",
                  properties: { a: { type: "string" }, b: { type: "string" }, edges: { type: "integer" } },
                },
              },
            },
          },
          404: NOT_FOUND,
        },
      },
    },
    async (request, reply) => {
      const at = await readAt(request, reply);
      if (at === undefined) return reply;
      return reply.send(await graphTags(at));
    }
  );

  app.get<{ Params: { slug: string }; Querystring: Record<string, string> }>(
    "/tags/:slug",
    {
      schema: {
        tags: ["graph"],
        summary:
          "One tag laid out: its most important nodes, those joined within it as pieces and the rest alone, with the nodes it reaches in other tags",
        params: { type: "object", properties: { slug: { type: "string" } } },
        querystring: {
          type: "object",
          properties: { limit: { type: "integer", minimum: 1, maximum: 1000, default: 150 }, at: AT },
        },
        response: {
          200: {
            type: "object",
            properties: {
              tag: {
                type: "object",
                properties: { slug: { type: "string" }, name: { type: "string" }, description: { type: "string" } },
              },
              requested_slug: { type: "string", nullable: true },
              count: { type: "integer" },
              nodes: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    text: { type: "string" },
                    kind: { type: "string" },
                    status: { type: "string", nullable: true },
                    importance: { type: "number" },
                    work: { type: "boolean" },
                    edges_out: { type: "integer" },
                    layer: { type: "string", nullable: true },
                    below: { type: "string", nullable: true },
                  },
                },
              },
              pieces: {
                type: "array",
                items: {
                  type: "array",
                  items: { type: "object", properties: { id: { type: "string" }, depth: { type: "integer" } } },
                },
              },
              alone: strings,
              edges: {
                type: "array",
                items: {
                  type: "object",
                  properties: { parent: { type: "string" }, child: { type: "string" }, relation: { type: "string" } },
                },
              },
              outside: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    text: { type: "string" },
                    kind: { type: "string" },
                    status: { type: "string", nullable: true },
                    importance: { type: "number" },
                    tag: { ...TAG_REF, nullable: true },
                  },
                },
              },
              edges_inside: { type: "integer" },
              edges_out: { type: "integer" },
              shares_nodes_with: {
                type: "array",
                items: { type: "object", properties: { ...TAG_REF.properties, nodes: { type: "integer" } } },
              },
              joined_to: {
                type: "array",
                items: { type: "object", properties: { ...TAG_REF.properties, edges: { type: "integer" } } },
              },
              at: { type: "string", nullable: true },
              own: { type: "integer" },
            },
          },
          404: NOT_FOUND,
        },
      },
    },
    async (request, reply) => {
      const { limit } = tagParams.parse(request.query);
      const at = await readAt(request, reply);
      if (at === undefined) return reply;
      const view = await graphTag(request.params.slug, limit, at);
      if (!view) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Tag not found", request_id: request.id },
        });
      }
      return reply.send(view);
    }
  );
}
