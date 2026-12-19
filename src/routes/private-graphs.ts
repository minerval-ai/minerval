/**
 * Private graphs: labels that belong to an account or an organization
 * (services/private-graph-service.ts; docs/private-graphs.md).
 *
 *   GET    /private-graphs: the graphs the caller belongs to, each with the
 *     labels of it the caller reads.
 *   POST   /private-graphs: make the caller's own graph, or with owner_id
 *     that of an organization the caller is an admin of.
 *   GET    /private-graphs/:graph_id
 *   POST   /private-graphs/:graph_id/labels: define a label in it.
 *   POST   /private-graphs/:graph_id/labels/:label/reads
 *   DELETE /private-graphs/:graph_id/labels/:label/reads/:reads
 *   PUT    /private-graphs/:graph_id/labels/:label/providers: which model
 *     providers and outside services may be sent text at the label.
 *   GET    /private-graphs/:graph_id/grants: who was granted reading in it.
 *   POST   /private-graphs/:graph_id/grants: grant reading at one label.
 *   DELETE /private-graphs/:graph_id/grants/:grant_id
 *   GET    /private-graphs/:graph_id/log: the graph's own log.
 *
 * Who may call what. A graph is found only by an account that belongs to
 * it: the person whose graph it is, or a live member of the organization.
 * Its labels, pairs, grants and log are its administrators': the person, or
 * the organization's admins. The deployment's permission to administer
 * gives none of this, and these routes never ask for it. Every write takes
 * a signed-in session, as the deployment's own do (routes/permissions.ts):
 * a key that leaked, or an agent following text it read, must not be able
 * to change who reads a graph. So the writes are not MCP tools.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { standingOf } from "../permissions.js";
import { getGrant, grantPermission, listLiveGrants, removeGrant } from "../services/permission-service.js";
import {
  GRAPH_LABEL_DESCRIPTION_MAX_CHARS,
  LOCAL_NAME_PATTERN,
  PrivateGraphError,
  addGraphLabelRead,
  createGraph,
  defineGraphLabel,
  getGraph,
  graphLog,
  listGraphs,
  removeGraphLabelRead,
  requireGraph,
  setGraphLabelProviders,
} from "../services/private-graph-service.js";

const UUID = { type: "string", format: "uuid" } as const;
const GRAPH_PARAMS = { type: "object", required: ["graph_id"], properties: { graph_id: UUID } } as const;
const LABEL_NAME = { type: "string", minLength: 1, maxLength: 63 } as const;

function refused(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PrivateGraphError) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

export async function privateGraphRoutes(app: FastifyInstance): Promise<void> {
  const signedIn = [app.authenticate, app.requireUser];
  const session = [app.authenticate, app.requireSession, app.requireUser];

  app.get("/private-graphs", {
    schema: {
      tags: ["private graphs"],
      summary: "The private graphs you belong to: your own, and that of each organization you are a member of",
      description:
        "Each with the labels of it you read. `name` is what a row carries and what a tool's `label` takes; " +
        "`local_name` is what the graph's people call it.",
    },
    preHandler: signedIn,
    handler: async (request, reply) =>
      reply.send({ graphs: await listGraphs(request.auth!.userId!, standingOf(request.auth).clearance) }),
  });

  app.post<{ Body: { owner_id?: string } }>("/private-graphs", {
    schema: {
      tags: ["private graphs"],
      summary: "Make your private graph, or that of an organization you are an admin of (from a signed-in session)",
      description:
        "An account has one private graph. It is made with its base label: the label its work is done at when " +
        "none is named. The person whose graph it is reads every label of it; each member of an organization " +
        "reads its graph's base label, and its admins define further labels and grant reading at them.",
      body: {
        type: "object",
        additionalProperties: false,
        properties: { owner_id: { ...UUID, description: "An organization you are an admin of. Omit for your own account." } },
      },
    },
    preHandler: session,
    handler: async (request, reply) => {
      const actorId = request.auth!.userId!;
      try {
        const made = await createGraph({ ownerId: request.body?.owner_id ?? actorId, actorId });
        return reply.code(201).send({ graph: await getGraph(made.id, actorId, [made.base_label]) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.get<{ Params: { graph_id: string } }>("/private-graphs/:graph_id", {
    schema: { tags: ["private graphs"], summary: "One private graph you belong to, with the labels of it you read", params: GRAPH_PARAMS },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        return reply.send({ graph: await getGraph(request.params.graph_id, request.auth!.userId!, standingOf(request.auth).clearance) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.post<{ Params: { graph_id: string }; Body: { name: string; description: string; reads?: string[] } }>(
    "/private-graphs/:graph_id/labels",
    {
      schema: {
        tags: ["private graphs"],
        summary: "Define a label in a private graph (its administrators, from a signed-in session)",
        params: GRAPH_PARAMS,
        body: {
          type: "object",
          required: ["name", "description"],
          additionalProperties: false,
          properties: {
            name: { type: "string", pattern: LOCAL_NAME_PATTERN, description: "What the graph's people call it" },
            description: { type: "string", minLength: 1, maxLength: GRAPH_LABEL_DESCRIPTION_MAX_CHARS },
            reads: { type: "array", maxItems: 50, items: LABEL_NAME, description: "Labels of this graph its holders also read" },
          },
        },
      },
      preHandler: session,
      handler: async (request, reply) => {
        try {
          const label = await defineGraphLabel({
            graphId: request.params.graph_id,
            localName: request.body.name,
            description: request.body.description,
            reads: request.body.reads,
            actorId: request.auth!.userId!,
          });
          return reply.code(201).send({ label });
        } catch (err) {
          return refused(reply, err);
        }
      },
    }
  );

  app.post<{ Params: { graph_id: string; label: string }; Body: { reads: string } }>(
    "/private-graphs/:graph_id/labels/:label/reads",
    {
      schema: {
        tags: ["private graphs"],
        summary: "Record that holders of one label of the graph also read another (its administrators, from a signed-in session)",
        params: { type: "object", required: ["graph_id", "label"], properties: { graph_id: UUID, label: LABEL_NAME } },
        body: { type: "object", required: ["reads"], additionalProperties: false, properties: { reads: LABEL_NAME } },
      },
      preHandler: session,
      handler: async (request, reply) => {
        try {
          await addGraphLabelRead({
            graphId: request.params.graph_id,
            label: request.params.label,
            reads: request.body.reads,
            actorId: request.auth!.userId!,
          });
          return reply.code(201).send({ label: request.params.label, reads: request.body.reads });
        } catch (err) {
          return refused(reply, err);
        }
      },
    }
  );

  app.delete<{ Params: { graph_id: string; label: string; reads: string } }>(
    "/private-graphs/:graph_id/labels/:label/reads/:reads",
    {
      schema: {
        tags: ["private graphs"],
        summary: "Take back a pair inside the graph (its administrators, from a signed-in session)",
        params: {
          type: "object",
          required: ["graph_id", "label", "reads"],
          properties: { graph_id: UUID, label: LABEL_NAME, reads: LABEL_NAME },
        },
      },
      preHandler: session,
      handler: async (request, reply) => {
        try {
          await removeGraphLabelRead({
            graphId: request.params.graph_id,
            label: request.params.label,
            reads: request.params.reads,
            actorId: request.auth!.userId!,
          });
          return reply.code(204).send();
        } catch (err) {
          return refused(reply, err);
        }
      },
    }
  );

  app.put<{ Params: { graph_id: string; label: string }; Body: { providers: string[] } }>(
    "/private-graphs/:graph_id/labels/:label/providers",
    {
      schema: {
        tags: ["private graphs"],
        summary: "Set which providers may be sent text at a label of the graph (its administrators, from a signed-in session)",
        description:
          "Makes the model providers and outside services cleared for the label exactly those given. A run at the label is " +
          "served only by one cleared for it, so an empty list stops work there. GET /private-graphs/:graph_id shows each " +
          "label's list as in force.",
        params: { type: "object", required: ["graph_id", "label"], properties: { graph_id: UUID, label: LABEL_NAME } },
        body: {
          type: "object",
          required: ["providers"],
          additionalProperties: false,
          properties: { providers: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 100 } } },
        },
      },
      preHandler: session,
      handler: async (request, reply) => {
        try {
          return reply.send(
            await setGraphLabelProviders({
              graphId: request.params.graph_id,
              label: request.params.label,
              providers: request.body.providers,
              actorId: request.auth!.userId!,
            })
          );
        } catch (err) {
          return refused(reply, err);
        }
      },
    }
  );

  app.get<{ Params: { graph_id: string } }>("/private-graphs/:graph_id/grants", {
    schema: {
      tags: ["private graphs"],
      summary: "Who was granted reading in a private graph (its administrators)",
      description:
        "The grants its administrators made. Who reads with no grant is not listed here: the person whose graph " +
        "it is reads every label, and each member of an organization reads its graph's base label.",
      params: GRAPH_PARAMS,
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        const graph = await requireGraph(request.params.graph_id, request.auth!.userId!, "administer");
        return reply.send({ grants: await listLiveGrants(graph.id) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.post<{ Params: { graph_id: string }; Body: { permission: string; account_id: string; label: string } }>(
    "/private-graphs/:graph_id/grants",
    {
      schema: {
        tags: ["private graphs"],
        summary: "Grant an account reading at one label of a private graph (its administrators, from a signed-in session)",
        params: GRAPH_PARAMS,
        body: {
          type: "object",
          required: ["permission", "account_id", "label"],
          additionalProperties: false,
          properties: {
            permission: { type: "string", enum: ["read", "read_sources"] },
            account_id: UUID,
            label: LABEL_NAME,
          },
        },
      },
      preHandler: session,
      handler: async (request, reply) => {
        try {
          const actorId = request.auth!.userId!;
          const graph = await requireGraph(request.params.graph_id, actorId, "administer");
          const result = await grantPermission({
            permission: request.body.permission,
            accountId: request.body.account_id,
            label: request.body.label,
            grantedBy: actorId,
            via: "graph_administrator",
            graphId: graph.id,
          });
          if (!result.ok) {
            const status = result.code === "ALREADY_HELD" ? 409 : result.code.startsWith("UNKNOWN_") ? 404 : 400;
            return reply.code(status).send({ error: result.message, code: result.code });
          }
          return reply.code(201).send({ grant: await getGrant(result.value.id, graph.id) });
        } catch (err) {
          return refused(reply, err);
        }
      },
    }
  );

  app.delete<{ Params: { graph_id: string; grant_id: string } }>("/private-graphs/:graph_id/grants/:grant_id", {
    schema: {
      tags: ["private graphs"],
      summary: "Remove a grant made in a private graph (its administrators, from a signed-in session). The row stays",
      params: { type: "object", required: ["graph_id", "grant_id"], properties: { graph_id: UUID, grant_id: UUID } },
    },
    preHandler: session,
    handler: async (request, reply) => {
      try {
        const actorId = request.auth!.userId!;
        const graph = await requireGraph(request.params.graph_id, actorId, "administer");
        const result = await removeGrant({ grantId: request.params.grant_id, removedBy: actorId, graphId: graph.id });
        if (!result.ok) {
          return reply.code(result.code === "NOT_FOUND" ? 404 : 409).send({ error: result.message, code: result.code });
        }
        return reply.send({ grant: await getGrant(result.value.id, graph.id) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.get<{ Params: { graph_id: string }; Querystring: { limit?: number } }>("/private-graphs/:graph_id/log", {
    schema: {
      tags: ["private graphs"],
      summary: "A private graph's own log, newest first: labels, pairs and grants (its administrators)",
      params: GRAPH_PARAMS,
      querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 500 } } },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        return reply.send({ entries: await graphLog(request.params.graph_id, request.auth!.userId!, request.query.limit) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });
}
