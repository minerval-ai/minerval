/**
 * /graph (docs/graph-view.md): the whole graph a reader may read, as a map,
 * and one tag of it laid out. Read-only; the web page /graph draws these,
 * and an agent asking what the graph covers reads /graph/tags.
 *
 * Arrays are given column by column, so the whole graph's places fit in a
 * small answer; text is not given for the whole graph (GET /claims/cards
 * gives it for the nodes in view).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { graphEdges, graphLayout, graphTag, graphTags } from "../services/graph-service.js";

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

const TAG_REF = { type: "object", properties: { slug: { type: "string" }, name: { type: "string" } } } as const;

export async function graphRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/layout",
    {
      schema: {
        tags: ["graph"],
        summary:
          "Where every node sits on the whole-graph map, with its kind, status, importance and whether work is under way, column by column",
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
                },
              },
              unplaced: { type: "integer" },
            },
          },
        },
      },
    },
    async (_request, reply) => reply.send(await graphLayout())
  );

  app.get(
    "/edges",
    {
      schema: {
        tags: ["graph"],
        summary: "Every edge between nodes on the map: parent, child and relation, column by column",
        response: {
          200: {
            type: "object",
            properties: { parent: strings, child: strings, relation: strings },
          },
        },
      },
    },
    async (_request, reply) => reply.send(await graphEdges())
  );

  app.get(
    "/tags",
    {
      schema: {
        tags: ["graph"],
        summary:
          "The graph by tag: each tag's node count, where its nodes sit on the map, its edges inside and out, its work under way, and the edges joining tags",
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
        },
      },
    },
    async (_request, reply) => reply.send(await graphTags())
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
          properties: { limit: { type: "integer", minimum: 1, maximum: 1000, default: 150 } },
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
            },
          },
          404: NOT_FOUND,
        },
      },
    },
    async (request, reply) => {
      const { limit } = tagParams.parse(request.query);
      const view = await graphTag(request.params.slug, limit);
      if (!view) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Tag not found", request_id: request.id },
        });
      }
      return reply.send(view);
    }
  );
}
