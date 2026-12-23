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
 *   GET    /private-graphs/:graph_id/gate: its gate to the graph everyone
 *     here reads: how it is set, its policy, where each proposal stands.
 *   PUT    /private-graphs/:graph_id/gate: what flows to it, and whether
 *     the Redactor decides or a person decides as well.
 *   PUT    /private-graphs/:graph_id/gate/policy: a new version of the
 *     policy at the boundary from one of its labels.
 *   POST   /private-graphs/:graph_id/gate/decisions: propose or keep one
 *     proposal that is waiting at the gate.
 *   PUT    /private-graphs/:graph_id/gate/views/:view_id: start releasing a
 *     view of it to everyone here, or stop.
 *   POST   /private-graphs/:graph_id/gate/views/:view_id/decisions: release
 *     or hold the version of it that is waiting at the gate.
 *   GET    /released-views/:id and /released-views/:id/schema: a view so
 *     released, for anyone, and the schema its content matches.
 *   GET    /private-graphs/:graph_id/upkeep: the mandate that keeps the
 *     graph assessed: what is in it, its pace, its lookouts.
 *   POST   /private-graphs/:graph_id/upkeep/fund: put owls from the owner's
 *     balance into it, making it the first time.
 *   PUT    /private-graphs/:graph_id/upkeep/pace: owls it may commit a day.
 *   GET    /private-graphs/:graph_id/export: the graph's own rows as a file,
 *     for its administrators to keep or to load into a deployment.
 *
 * Who may call what. A graph is found only by an account that belongs to
 * it: the person whose graph it is, or a live member of the organization.
 * Its labels, pairs, grants and log are its administrators': the person, or
 * the organization's admins. The deployment's permission to administer
 * gives none of this, and these routes never ask for it. Every write takes
 * a signed-in session, as the deployment's own do (routes/permissions.ts):
 * a key that leaked, or an agent following text it read, must not be able
 * to change who reads a graph. So those writes are not MCP tools. The two
 * that fund and pace a graph's upkeep change nobody's reading: they move the
 * owner's own owls, as funding any mandate does, and are tools.
 */
import { PassThrough } from "node:stream";
import { once } from "node:events";
import type { FastifyInstance, FastifyReply } from "fastify";
import { prepareGraphExport, writeGraphExport } from "../services/graph-export-service.js";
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

import {
  FUNDER_STAKE_MAX_CHARS,
  GRAPH_GATE_MODES,
  GraphGateError,
  VIEW_GATE_MODES,
  decideGraphProposal,
  decideView,
  setViewRelease,
  graphGate,
  saveGraphGatePolicy,
  setGraphGate,
} from "../services/graph-gate-service.js";
import { HOLD_REASONS } from "../services/gate-kinds.js";
import { getReleasedView, getReleasedViewSchema } from "../services/view-release-service.js";
import { GraphUpkeepError, fundGraphUpkeep, graphUpkeep, setGraphUpkeepPace } from "../services/graph-upkeep-service.js";

const UUID = { type: "string", format: "uuid" } as const;
const GRAPH_PARAMS = { type: "object", required: ["graph_id"], properties: { graph_id: UUID } } as const;
const LABEL_NAME = { type: "string", minLength: 1, maxLength: 63 } as const;
// The bounds of a gate setting's standing delay (gate-settings-service.ts, setGateMode): whole hours, at most ninety days.
const WAIT_HOURS = { type: "integer", minimum: 0, maximum: 2160 } as const;

/** The owner's choice about paying for work on the graph everyone here reads (constitution §VIII.5), on the two routes that take it. */
const FUNDING_FIELDS = {
  funds_public_work: {
    type: "boolean",
    description:
      "Whether the graph's mandates, and the runs they pay for, may pay for work on the graph everyone here reads, without asking each time: a pass on a node there, " +
      "money behind a mandate there, or a new mandate. Which nodes and mandates they pay for is then public. Turned on, it needs funder_stake.",
  },
  named_as_funder: { type: "boolean", description: "Whether the graph is shown there as the funder under its owner's name. False, or never set: it is shown as a private graph." },
  funder_stake: {
    type: "string",
    maxLength: FUNDER_STAKE_MAX_CHARS,
    description: "What stake the owner has in the answers its mandates pay for, shown there whether or not the graph is named. Empty: none.",
  },
} as const;
interface FundingBody {
  funds_public_work?: boolean;
  named_as_funder?: boolean;
  funder_stake?: string;
}
const fundingOf = (b: FundingBody) => ({ fundsPublicWork: b.funds_public_work, namedAsFunder: b.named_as_funder, funderStake: b.funder_stake });

function refused(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PrivateGraphError || err instanceof GraphGateError) return reply.code(err.status).send({ error: err.message, code: err.code });
  if (err instanceof GraphUpkeepError) return reply.code(err.statusCode).send({ error: err.message, code: err.code });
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

  app.post<{ Body: { owner_id?: string; propose_new_nodes?: boolean; gate_mode?: string; gate_wait_hours?: number } & FundingBody }>("/private-graphs", {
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
        properties: {
          owner_id: { ...UUID, description: "An organization you are an admin of. Omit for your own account." },
          propose_new_nodes: {
            type: "boolean",
            description:
              "Set the graph's gate as it is made (PUT /private-graphs/:graph_id/gate): true offers the wording of each node made in the graph " +
              "to the graph everyone here reads, as a proposal. Left out, nothing is offered until an administrator of the graph turns it on.",
          },
          gate_mode: { type: "string", enum: [...GRAPH_GATE_MODES], description: "How the gate treats what the graph's agents offer there: a node's wording, and the words that go with a payment. Left out: the Redactor decides, and refers to you what it is unsure of." },
          gate_wait_hours: { ...WAIT_HOURS, description: "With gate_mode `redactor`: how many hours what the Redactor lets through waits before it goes. Left out: none." },
          ...FUNDING_FIELDS,
        },
      },
    },
    preHandler: session,
    handler: async (request, reply) => {
      const actorId = request.auth!.userId!;
      try {
        if (request.body?.funds_public_work && request.body.funder_stake === undefined) {
          throw new GraphGateError("STAKE_NEEDED", "With funds_public_work, give funder_stake: what stake you have in what your mandates will pay for there, or empty for none.");
        }
        const made = await createGraph({ ownerId: request.body?.owner_id ?? actorId, actorId });
        if (request.body?.propose_new_nodes !== undefined || request.body?.gate_mode !== undefined || request.body?.gate_wait_hours !== undefined || request.body?.funds_public_work !== undefined || request.body?.named_as_funder !== undefined || request.body?.funder_stake !== undefined) {
          await setGraphGate({ graphId: made.id, actorId, proposesNewNodes: request.body.propose_new_nodes, mode: request.body.gate_mode, waitHours: request.body.gate_wait_hours, ...fundingOf(request.body) });
        }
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

  app.get<{ Params: { graph_id: string } }>("/private-graphs/:graph_id/gate", {
    schema: {
      tags: ["private graphs"],
      summary: "A private graph's gate to the graph everyone here reads: how it is set, its policy, and where each proposal stands",
      description:
        "What leaves a private graph passes its gate (docs/private-graphs.md, \"What leaves a graph\"). Three things do. `views` lists each view " +
        "the graph releases to everyone here, with where its last version stands and the address it is read at; `view_mode` says how the gate " +
        "treats one. `public_fundings` lists the newest payments the graph's mandates made for work on the graph everyone here reads, with where each " +
        "stands; one with words of its own (a brief, or a new mandate's terms) waits at the gate until they are through. `funds_public_work` says " +
        "whether they may, and `named_as_funder` and `funder_stake` how the graph is shown there. The third flows to the gate where an " +
        "administrator of the graph has turned that on (`proposes_new_nodes`): the wording of each node made in the graph from " +
        "`proposes_since` on, and nothing else of the node. The Redactor works on it under the policy of the boundary (`boundaries`, one for " +
        "each label of the graph), and `mode` says whether what the Redactor lets through goes, or waits for an administrator as well. " +
        "Where the Redactor decides, what it lets through waits `wait_hours` from when it was offered before it is proposed; such a " +
        "proposal stands at `waiting_to_go` with the time in `goes_at`, and an administrator may keep it in the graph until then. A " +
        "wording that comes through as written is filed as a proposed node, a contribution reviewed like any other, by the contributor " +
        "`acts_as` names and not in the owner's name. Each of `proposals` gives the wording, the node it is of, where it stands " +
        "(`standing`, `in_words`), the Redactor's note where it held or referred it, and, once admitted, the node it became " +
        "(`became_node_id`), which the graph's node is from then on. `redactor_run_estimate_owls` is what one Redactor's run is estimated " +
        "to cost, paid from the owner's balance. A member of an organization's graph is shown the proposals and views at the labels they read.",
      params: GRAPH_PARAMS,
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        return reply.send({ gate: await graphGate(request.params.graph_id, request.auth!.userId!) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.put<{ Params: { graph_id: string }; Body: { propose_new_nodes?: boolean; mode?: string; wait_hours?: number; view_mode?: string } & FundingBody }>("/private-graphs/:graph_id/gate", {
    schema: {
      tags: ["private graphs"],
      summary: "Set what flows to a private graph's gate and how the gate treats it (its administrators, from a signed-in session)",
      description:
        "`propose_new_nodes` true offers the wording of each node made in the graph from now on; what the graph already holds is not " +
        "offered. False offers nothing more, and what is at the gate or through it stays where it is. `funds_public_work` true lets the graph's " +
        "mandates pay for work on the graph everyone here reads (constitution §VIII.5), and `named_as_funder` and `funder_stake` say how the graph " +
        "is shown there. `mode`, for the wording of a node and the words that go with a payment, is `redactor` (what the " +
        "Redactor lets through goes) or `person` (it waits for an administrator of the graph as well), and applies to what has not gone through. " +
        "`wait_hours` is how long what the Redactor lets through waits before it goes, counted from when it was offered; 0 is " +
        "no wait. It applies to what reaches the gate from then on. `view_mode` is how the gate treats a view the graph releases " +
        "(PUT /private-graphs/:graph_id/gate/views/:view_id): `open` (each version goes as written, and no Redactor runs), `redactor` or " +
        "`person`. What is left out stays as it is.",
      params: GRAPH_PARAMS,
      body: {
        type: "object",
        additionalProperties: false,
        properties: { propose_new_nodes: { type: "boolean" }, mode: { type: "string", enum: [...GRAPH_GATE_MODES] }, wait_hours: WAIT_HOURS, view_mode: { type: "string", enum: [...VIEW_GATE_MODES] }, ...FUNDING_FIELDS },
      },
    },
    preHandler: session,
    handler: async (request, reply) => {
      const actorId = request.auth!.userId!;
      try {
        const set = await setGraphGate({
          graphId: request.params.graph_id,
          actorId,
          proposesNewNodes: request.body.propose_new_nodes,
          mode: request.body.mode,
          waitHours: request.body.wait_hours,
          viewMode: request.body.view_mode,
          ...fundingOf(request.body),
        });
        return reply.send({ changed: set.changed, gate: await graphGate(request.params.graph_id, actorId) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.put<{
    Params: { graph_id: string };
    Body: { label: string; categories: Array<{ name: string; covers: string; examples?: string }>; refer_when?: string[] };
  }>("/private-graphs/:graph_id/gate/policy", {
    schema: {
      tags: ["private graphs"],
      summary: "Save a new version of the policy at a private graph's gate (its administrators, from a signed-in session)",
      description:
        "The policy says what the Redactor removes from what leaves one label of the graph (`categories`) and when it asks an administrator " +
        "of the graph to decide (`refer_when`). A version is saved whole and applies to what has not been redacted yet.",
      params: GRAPH_PARAMS,
      body: {
        type: "object",
        required: ["label", "categories"],
        additionalProperties: false,
        properties: {
          label: { ...LABEL_NAME, description: "The label of the graph whose boundary it is, by its name or by what the graph's people call it." },
          categories: {
            type: "array",
            maxItems: 40,
            items: {
              type: "object",
              required: ["name", "covers"],
              additionalProperties: false,
              properties: { name: { type: "string" }, covers: { type: "string" }, examples: { type: "string" } },
            },
          },
          refer_when: { type: "array", maxItems: 40, items: { type: "string" } },
        },
      },
    },
    preHandler: session,
    handler: async (request, reply) => {
      try {
        const policy = await saveGraphGatePolicy({
          graphId: request.params.graph_id,
          actorId: request.auth!.userId!,
          label: request.body.label,
          categories: request.body.categories.map((c) => ({ name: c.name, covers: c.covers, examples: c.examples ?? "" })),
          referWhen: request.body.refer_when,
        });
        return reply.send({ policy });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.post<{ Params: { graph_id: string }; Body: { proposal_id: string; decision: string; reason?: string } }>("/private-graphs/:graph_id/gate/decisions", {
    schema: {
      tags: ["private graphs"],
      summary: "Decide one proposal waiting at a private graph's gate (its administrators, from a signed-in session)",
      description:
        "`propose` lets the wording go as the Redactor left it, lifting the Redactor's hold where there is one. `keep` holds it at the " +
        "gate, with a `reason` from the gate's list. Either is an act at the gate, on its record. What has been proposed is not taken back. " +
        "A proposal in its waiting time (`waiting_to_go`) can be kept; it is not proposed sooner than the time it waits until.",
      params: GRAPH_PARAMS,
      body: {
        type: "object",
        required: ["proposal_id", "decision"],
        additionalProperties: false,
        properties: {
          proposal_id: UUID,
          decision: { type: "string", enum: ["propose", "keep"] },
          reason: { type: "string", enum: Object.keys(HOLD_REASONS) },
        },
      },
    },
    preHandler: session,
    handler: async (request, reply) => {
      try {
        return reply.send(
          await decideGraphProposal({
            graphId: request.params.graph_id,
            actorId: request.auth!.userId!,
            proposalId: request.body.proposal_id,
            decision: request.body.decision,
            reason: request.body.reason,
          })
        );
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  const VIEW_PARAMS = { type: "object", required: ["graph_id", "view_id"], properties: { graph_id: UUID, view_id: UUID } } as const;
  app.put<{ Params: { graph_id: string; view_id: string }; Body: { releasing: boolean } }>("/private-graphs/:graph_id/gate/views/:view_id", {
    schema: {
      tags: ["private graphs"],
      summary: "Start releasing a view of a private graph to everyone here, or stop (its administrators, from a signed-in session)",
      description:
        "Started, the version of the view that stands, once its Steward has judged it, and each later one is offered at the graph's gate, " +
        "under the policy of the boundary and as `view_mode` is set (PUT /private-graphs/:graph_id/gate). A version that comes through is read " +
        "by anyone at `api_url` and `page_url`, as this graph's own assessment. It goes whole or not at all: one from which a passage is " +
        "removed, or of which a part is held, is not released. A node everyone here already reads is shown as their graph holds it at each " +
        "read; a node only this graph holds goes with the view, in its words and with this graph's judgment, and without its id. Every version " +
        "offered is in the record readers are shown. Stopped, no later version is released; what was released stays, and cannot be taken back.",
      params: VIEW_PARAMS,
      body: { type: "object", required: ["releasing"], additionalProperties: false, properties: { releasing: { type: "boolean" } } },
    },
    preHandler: session,
    handler: async (request, reply) => {
      try {
        return reply.send(await setViewRelease({ graphId: request.params.graph_id, viewId: request.params.view_id, actorId: request.auth!.userId!, releasing: request.body.releasing }));
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.post<{ Params: { graph_id: string; view_id: string }; Body: { decision: string; reason?: string } }>("/private-graphs/:graph_id/gate/views/:view_id/decisions", {
    schema: {
      tags: ["private graphs"],
      summary: "Release or hold the version of a view that is waiting at a private graph's gate (its administrators, from a signed-in session)",
      description:
        "`release` lets it go as its Steward wrote it: each passage the Redactor removed is put back and each hold lifted, since a view goes " +
        "whole or not at all. It cannot be taken back. `hold` keeps that version in the graph; a later version is offered in its turn.",
      params: VIEW_PARAMS,
      body: {
        type: "object",
        required: ["decision"],
        additionalProperties: false,
        properties: { decision: { type: "string", enum: ["release", "hold"] }, reason: { type: "string", enum: Object.keys(HOLD_REASONS) } },
      },
    },
    preHandler: session,
    handler: async (request, reply) => {
      try {
        return reply.send({
          view: await decideView({ graphId: request.params.graph_id, viewId: request.params.view_id, actorId: request.auth!.userId!, decision: request.body.decision, reason: request.body.reason }),
        });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  const RELEASED = {
    params: { type: "object", required: ["id"], properties: { id: UUID } },
    querystring: { type: "object", properties: { version: { type: "integer", minimum: 1, description: "A schema version that was released; the last released when omitted." } } },
  } as const;
  const noReleasedView = (reply: FastifyReply, id: string) =>
    reply.code(404).send({
      error: { code: "NOT_FOUND", message: "No released view with that id, or none released at that schema version. GET /released-views/:id without a version says what has been.", request_id: id },
    });
  app.get<{ Params: { id: string }; Querystring: { version?: number } }>("/released-views/:id", {
    schema: {
      tags: ["private graphs"],
      summary: "Read a view that a private graph released: its content as JSON, whose assessment it is, and the record of its release",
      description:
        "The view is the assessment of the private graph `publisher` names, and not of the graph everyone here reads. `data` matches the schema " +
        "at GET /released-views/:id/schema for the same version. Each node in it says whose judgment it carries: `judged_by` `publisher` is the " +
        "private graph's as it stood when the version was released, and `here` is this graph's as it is now. `history` holds every version " +
        "offered at the publisher's gate, those not released included, with who let it go (`let_go_by`: a person, the Redactor, or the gate's setting where it was open) and what else was done to it there (`acts`). `data` is null while " +
        "no version has been released. Needs no credential.",
      ...RELEASED,
    },
    handler: async (request, reply) => (await getReleasedView(request.params.id, request.query.version)) ?? noReleasedView(reply, request.id),
  });
  app.get<{ Params: { id: string }; Querystring: { version?: number } }>("/released-views/:id/schema", {
    schema: { tags: ["private graphs"], summary: "Read the JSON Schema (2020-12) that a released view's `data` matches, for the last version released or a named one", ...RELEASED },
    handler: async (request, reply) => {
      const schema = await getReleasedViewSchema(request.params.id, request.query.version);
      // As text, so that nothing is added to it on the way out.
      return schema ? reply.type("application/schema+json; charset=utf-8").send(JSON.stringify(schema)) : noReleasedView(reply, request.id);
    },
  });

  app.get<{ Params: { graph_id: string } }>("/private-graphs/:graph_id/upkeep", {
    schema: {
      tags: ["private graphs"],
      summary: "The mandate that keeps a private graph assessed: what is in it, its pace and its lookouts",
      description:
        "A private graph's upkeep is paid by a mandate at the graph's own label, funded from its owner's balance " +
        "(docs/private-graphs.md, \"Keeping a graph assessed\"). `mandate` is null until the owner first puts owls in; until then " +
        "the graph's upkeep waits. Once made it gives the mandate's terms, `put_in_owls` and `left_owls`, the pace " +
        "(`owls_per_day`: the most it may commit in a rolling day), `state` (`paused_budget` where the money has run out) and its " +
        "lookouts, each with the budget in its charge. `paid_by` names the graph's owner, whose balance pays. `you_pay` says whether the reader may put that balance in: the " +
        "person whose graph it is, or an admin of the organization whose it is. `your_balance_owls` is the owner's balance, given to " +
        "those readers alone.",
      params: GRAPH_PARAMS,
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        return reply.send({ upkeep: await graphUpkeep(request.params.graph_id, request.auth!.userId!) });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.post<{ Params: { graph_id: string }; Body: { owls: number; owls_per_day?: number } }>("/private-graphs/:graph_id/upkeep/fund", {
    schema: {
      tags: ["private graphs"],
      summary: "Put owls from the owner's balance into a private graph's upkeep mandate (the person whose graph it is, or an admin of the organization whose it is)",
      description:
        "Escrows `owls` from the balance of the graph's owner (the caller's own for their graph, the organization's for its graph) into the mandate at the graph's label, making the mandate the first time, and " +
        "resumes one that had run out. `owls_per_day` sets its pace, the most it may commit in a rolling day; left out, a new mandate " +
        "starts at the `starting_owls_per_day` the read gives and one that exists keeps its pace. The first funding also stands up the " +
        "mandate's lookout on the graph everyone here reads, with a budget in its charge out of the mandate's. Nothing is drawn from " +
        "the balance again until it is funded again. Refused for anyone else, an organization's other members included.",
      params: GRAPH_PARAMS,
      body: {
        type: "object",
        required: ["owls"],
        additionalProperties: false,
        properties: { owls: { type: "number", exclusiveMinimum: 0 }, owls_per_day: { type: "number", exclusiveMinimum: 0 } },
      },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        const upkeep = await fundGraphUpkeep({ graphId: request.params.graph_id, actorId: request.auth!.userId!, owls: request.body.owls, owlsPerDay: request.body.owls_per_day });
        return reply.send({ upkeep });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.put<{ Params: { graph_id: string }; Body: { owls_per_day: number } }>("/private-graphs/:graph_id/upkeep/pace", {
    schema: {
      tags: ["private graphs"],
      summary: "Set the pace of a private graph's upkeep mandate (the person whose graph it is, or an admin of the organization whose it is)",
      description: "`owls_per_day` is the most the mandate may commit in a rolling day. It moves no owls. Refused until the mandate has been funded once.",
      params: GRAPH_PARAMS,
      body: { type: "object", required: ["owls_per_day"], additionalProperties: false, properties: { owls_per_day: { type: "number", exclusiveMinimum: 0 } } },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      try {
        const upkeep = await setGraphUpkeepPace({ graphId: request.params.graph_id, actorId: request.auth!.userId!, owlsPerDay: request.body.owls_per_day });
        return reply.send({ upkeep });
      } catch (err) {
        return refused(reply, err);
      }
    },
  });

  app.get<{ Params: { graph_id: string } }>("/private-graphs/:graph_id/export", {
    schema: {
      tags: ["private graphs"],
      summary: "A private graph's own rows as a file (its administrators)",
      description:
        "The graph's nodes, edges, arguments, sources with their text, passages and judgments, at the labels of it you read, as lines of " +
        "JSON (docs/private-graphs.md, \"Taking a graph elsewhere\"). The first line is a header: the graph, its labels by the names its " +
        "people use (`labels`), any label of it you do not read and whose rows are therefore not in the file (`labels_not_included`), and " +
        "the table shape and embedding model the rows were written in. Each line after it is `{ table, rows }`, in the mirror feed's row " +
        "format (docs/mirror.md), with each row's `sensitivity_label` holding its label's local name. The last line is `{ end, rows, hash, " +
        "signature }`: how many rows of each table, the sha256 of every line before it, and a signature under the mirror feed's key where " +
        "this deployment signs one. Rows of the public graph are not in the file: the graph's rows point to them by id. Run transcripts, " +
        "the upkeep mandate and its owls, grants, connections and the gate's record are not in it either.",
      params: GRAPH_PARAMS,
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      let prepared;
      try {
        prepared = await prepareGraphExport({
          graphId: request.params.graph_id,
          accountId: request.auth!.userId!,
          clearance: standingOf(request.auth).clearance,
        });
      } catch (err) {
        return refused(reply, err);
      }
      const out = new PassThrough();
      // The snapshot is read as the download takes it: a write waits while
      // the reader is behind, and a reader that goes away ends the read.
      void writeGraphExport(prepared, async (line) => {
        if (out.destroyed) throw new Error("The download was closed before the export finished.");
        if (!out.write(line)) await Promise.race([once(out, "drain"), once(out, "close")]);
      }).then(
        () => out.end(),
        (err: unknown) => {
          if (!out.destroyed) {
            request.log.error({ err, graph_id: request.params.graph_id }, "graph export failed part-way");
            out.destroy(err instanceof Error ? err : new Error(String(err)));
          }
        }
      );
      return reply
        .header("content-type", "application/x-ndjson; charset=utf-8")
        .header("content-disposition", `attachment; filename="${prepared.fileName}"`)
        .send(out);
    },
  });
}
