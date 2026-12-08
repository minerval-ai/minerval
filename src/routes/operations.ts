/**
 * The operator's console (docs/operating.md): the routes a holder of the
 * permission to operate works through, and the operator key's routes that
 * grant it. Mounted in both modes: operate binds on the public graph too
 * (src/permissions.ts, BINDS_IN_BOTH_MODES).
 *
 * A holder of operate (requirePermission("operate")):
 *   GET    /operate/overview               reports by where they went, supporters, the key's corrections
 *   GET    /operate/reports                the reports raised about the machinery, by default those never filed publicly
 *   GET    /operate/reports/:id            one, with its sightings and notes
 *   PATCH  /operate/reports/:id            triage it
 *   GET    /operate/supporters             every grant of support, with each supporter's last 30 days
 *   POST   /operate/supporters             grant support to a person, by sign-in identity
 *   DELETE /operate/supporters/:grant_id   remove a grant of support
 *   GET    /operate/corrections            the operator key's corrections above the ceilings
 *
 * The operator key:
 *   GET /operator/operators, POST /operator/operators, DELETE /operator/operators/:grant_id
 *
 * What stays the operator key's alone: granting operate, and a correction
 * above the supporters' ceilings. The key is held outside every deployment
 * surface, and the web tier's credential must not be able to do either.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { requirePermission } from "../server/require-permission.js";
import { reportKindEnum, reportOriginEnum, reportSeverityEnum, reportStatusEnum } from "../schemas/common.js";
import {
  getOperatorReport,
  listOperatorCorrections,
  listOperatorReports,
  listSupportGrants,
  reportCounts,
} from "../services/operations-service.js";
import {
  formatReportSighting,
  listReportSightings,
  triageAgentReport,
  TRIAGE_NOTE_MAX_LENGTH,
} from "../services/report-service.js";
import { grantSupportByOperator, listSupporters, removeSupportByOperator } from "../services/supporter-grants.js";

const UUID = { type: "string", format: "uuid" } as const;
const EXTERNAL_ID = {
  type: "string",
  minLength: 3,
  maxLength: 500,
  description: "The sign-in identity of the person, as provider:subject (github:..., google:..., orcid:...). They sign in once first.",
} as const;

function statusOf(code: string): number {
  switch (code) {
    case "UNKNOWN_ACCOUNT":
    case "NOT_FOUND":
      return 404;
    case "NOT_A_PERSON":
      return 400;
    case "ALREADY_HELD":
    case "ALREADY_REMOVED":
      return 409;
    default:
      return 400;
  }
}

function sendFailure(reply: FastifyReply, failure: { code: string; message: string }) {
  return reply.code(statusOf(failure.code)).send({ error: failure.message, code: failure.code });
}

export async function operationsRoutes(app: FastifyInstance): Promise<void> {
  const operator = [app.authenticate, app.requireUser, requirePermission("operate")];

  app.get("/operate/overview", {
    schema: {
      tags: ["operate"],
      summary: "The console at a glance: reports by where they went, how many supporters, the key's last corrections",
    },
    preHandler: operator,
    handler: async (_request, reply) => {
      const [reports, supporters, corrections] = await Promise.all([
        reportCounts(),
        listSupporters("support"),
        listOperatorCorrections(5),
      ]);
      return reply.send({ reports, supporters: supporters.length, corrections });
    },
  });

  app.get<{
    Querystring: {
      show?: "off_github" | "on_github" | "all";
      status?: string;
      kind?: string;
      severity?: string;
      origin?: string;
      limit?: number;
      offset?: number;
    };
  }>("/operate/reports", {
    schema: {
      tags: ["operate"],
      summary: "The reports raised about the machinery, each with where it went and why (operate)",
      description:
        "By default the reports the public tracker never got: raised by the Assistant or a private run, sent private by a " +
        "connected deployment, outside reports where those are not filed, or not filed yet. `where` says which, and " +
        "`where_why` in words. Most recently seen first.",
      querystring: {
        type: "object",
        properties: {
          show: { type: "string", enum: ["off_github", "on_github", "all"], default: "off_github" },
          status: { type: "string", enum: reportStatusEnum.options },
          kind: { type: "string", enum: reportKindEnum.options },
          severity: { type: "string", enum: reportSeverityEnum.options },
          origin: { type: "string", enum: reportOriginEnum.options },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
    preHandler: operator,
    handler: async (request, reply) => reply.send({ reports: await listOperatorReports(request.query) }),
  });

  app.get<{ Params: { id: string } }>("/operate/reports/:id", {
    schema: {
      tags: ["operate"],
      summary: "One report, with where it went, its sightings and its notes (operate)",
      params: { type: "object", required: ["id"], properties: { id: UUID } },
    },
    preHandler: operator,
    handler: async (request, reply) => {
      const report = await getOperatorReport(request.params.id);
      if (!report) return reply.code(404).send({ error: "No report has that id.", code: "NOT_FOUND" });
      const sightings = await listReportSightings(request.params.id);
      return reply.send({ report, sightings: sightings.map(formatReportSighting) });
    },
  });

  app.patch<{ Params: { id: string }; Body: { status: string; triage_note?: string; duplicate_of_id?: string } }>(
    "/operate/reports/:id",
    {
      schema: {
        tags: ["operate"],
        summary: "Triage a report: its status and a note, and the report it duplicates (operate)",
        description:
          "A report with an issue in the public tracker has the issue closed or commented to match, as the maintainers' " +
          "triage does; one kept here is changed here only. The triage names the account.",
        params: { type: "object", required: ["id"], properties: { id: UUID } },
        body: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string", enum: reportStatusEnum.options },
            triage_note: { type: "string", maxLength: TRIAGE_NOTE_MAX_LENGTH },
            duplicate_of_id: UUID,
          },
        },
      },
      preHandler: operator,
      handler: async (request, reply) => {
        if (!(await getOperatorReport(request.params.id))) {
          return reply.code(404).send({ error: "No report has that id.", code: "NOT_FOUND" });
        }
        try {
          await triageAgentReport(request.params.id, {
            status: reportStatusEnum.parse(request.body.status),
            triageNote: request.body.triage_note ?? null,
            duplicateOfId: request.body.duplicate_of_id ?? null,
            triagedBy: `account:${request.auth!.userId}`,
          });
        } catch (err) {
          return reply
            .code(400)
            .send({ error: err instanceof Error ? err.message : String(err), code: "INVALID_TRIAGE" });
        }
        return reply.send({ report: await getOperatorReport(request.params.id) });
      },
    }
  );

  app.get("/operate/supporters", {
    schema: {
      tags: ["operate"],
      summary: "Every grant of the permission to support accounts, with what each supporter did in 30 days (operate)",
    },
    preHandler: operator,
    handler: async (_request, reply) => reply.send({ supporters: await listSupportGrants() }),
  });

  app.post<{ Body: { external_id: string } }>("/operate/supporters", {
    schema: {
      tags: ["operate"],
      summary: "Grant the permission to support accounts to a person, by sign-in identity (operate)",
      description: "The grant names who made it. The person can then work the support desk at /support/desk.",
      body: { type: "object", required: ["external_id"], properties: { external_id: EXTERNAL_ID } },
    },
    preHandler: operator,
    handler: async (request, reply) => {
      const result = await grantSupportByOperator(request.body.external_id, { by: request.auth!.userId! });
      if (!result.ok) return sendFailure(reply, result);
      return reply.code(201).send({ grant: result.value });
    },
  });

  app.delete<{ Params: { grant_id: string } }>("/operate/supporters/:grant_id", {
    schema: {
      tags: ["operate"],
      summary: "Remove a grant of the permission to support accounts (operate)",
      description: "Their acts keep their name; removing stops new ones.",
      params: { type: "object", required: ["grant_id"], properties: { grant_id: UUID } },
    },
    preHandler: operator,
    handler: async (request, reply) => {
      const result = await removeSupportByOperator(request.params.grant_id, { by: request.auth!.userId! });
      if (!result.ok) return sendFailure(reply, result);
      return reply.send({ grant: result.value });
    },
  });

  app.get<{ Querystring: { limit?: number } }>("/operate/corrections", {
    schema: {
      tags: ["operate"],
      summary: "The operator key's corrections above the supporters' ceilings, newest first (operate)",
      querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } } },
    },
    preHandler: operator,
    handler: async (request, reply) => reply.send({ corrections: await listOperatorCorrections(request.query.limit) }),
  });

  // ---- the operator key ----

  app.get("/operator/operators", {
    schema: { tags: ["operate"], summary: "Who holds the permission to operate (operator key)" },
    preHandler: [app.requireOperator],
    handler: async (_request, reply) => reply.send({ operators: await listSupporters("operate") }),
  });

  app.post<{ Body: { external_id: string } }>("/operator/operators", {
    schema: {
      tags: ["operate"],
      summary: "Grant the permission to operate to a person, by sign-in identity (operator key)",
      body: { type: "object", required: ["external_id"], properties: { external_id: EXTERNAL_ID } },
    },
    preHandler: [app.requireOperator],
    handler: async (request, reply) => {
      const result = await grantSupportByOperator(request.body.external_id, { permission: "operate" });
      if (!result.ok) return sendFailure(reply, result);
      return reply.code(201).send({ grant: result.value });
    },
  });

  app.delete<{ Params: { grant_id: string } }>("/operator/operators/:grant_id", {
    schema: {
      tags: ["operate"],
      summary: "Remove a grant of the permission to operate (operator key)",
      params: { type: "object", required: ["grant_id"], properties: { grant_id: UUID } },
    },
    preHandler: [app.requireOperator],
    handler: async (request, reply) => {
      const result = await removeSupportByOperator(request.params.grant_id, { permission: "operate" });
      if (!result.ok) return sendFailure(reply, result);
      return reply.send({ grant: result.value });
    },
  });
}
