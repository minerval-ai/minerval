/**
 * Experiment sessions (docs/experiment-sessions.md, #1351): commissioning a
 * Claude Code session that designs and runs an experiment on models, and
 * following it.
 *
 *   POST /experiment-sessions              commission one from your owls:
 *     brief, budget, optionally a model and the claims it bears on. The
 *     whole budget leaves your balance at once; what the session does not
 *     spend comes back when it closes.
 *   GET  /experiment-sessions              the sessions you commissioned.
 *   GET  /experiment-sessions/:id          one session: where it stands, its
 *     spend, its pre-registrations, the models it called, its report.
 *   GET  /experiment-sessions/:id/report   the report as text, with its
 *     pre-registrations: the address it is filed at as a source.
 *   GET  /experiment-sessions/:id/workspace  the session's workspace (its
 *     code, Inspect's logs, its data) as a gzipped tarball: its branch at
 *     the pushed head.
 *   GET  /experiment-sessions/:id/files  one path of that workspace: a
 *     directory's entries, or a file's text in windows.
 *   GET  /experiment-sessions/:id/transcript  the session's transcript
 *     (gzipped JSONL), for whoever commissioned it or funds the mandate
 *     that did.
 *   POST /experiment-sessions/:id/cancel   stop it; what it spent is settled.
 *
 * Reads of one session, its workspace included, are open to whoever may
 * read its label, like a research run's report: the workspace is what a
 * replication starts from. The transcript, which is the session's raw
 * working, is its commissioner's, as an eval session's is.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { experimentWorkspaceTarball, readSessionFiles, SessionFilesError, SESSION_FILES_QUERY } from "../services/session-files.js";
import { presentsCredentials } from "../server/plugins/auth.js";
import { optionalAuthHook } from "../server/optional-auth.js";
import { requirePermission } from "../server/require-permission.js";
import { owlsToMicroUsd } from "../services/owl.js";
import {
  cancelExperimentSession,
  commissionExperimentSession,
  experimentSessionView,
  getExperimentArchive,
  getExperimentSession,
  listExperimentSessions,
  mayHandleExperimentSession,
  renderExperimentReport,
} from "../services/experiment-session-service.js";

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
} as const;

export async function experimentSessionsRoutes(app: FastifyInstance): Promise<void> {
  const optionalAuth = optionalAuthHook(async (request: FastifyRequest, reply: FastifyReply) => {
    if (presentsCredentials(request)) await app.authenticate(request, reply);
  });

  app.post<{
    Body: { brief: string; budget_owls: number; model?: string; claim_ids?: string[] };
  }>("/experiment-sessions", {
    schema: {
      tags: ["experiment-sessions"],
      summary:
        "Commission an experiment session: a Claude Code session, in a container of its own, that pre-registers and " +
        "runs an experiment on models (Inspect and its evals, or code of its own) to your brief and budget, and hands " +
        "back a report, its workspace and its transcript",
      body: {
        type: "object",
        required: ["brief", "budget_owls"],
        properties: {
          brief: {
            type: "string",
            minLength: 1,
            maxLength: 20000,
            description:
              "What to find out, about which models, and why; the context, and what a good answer looks like.",
          },
          budget_owls: {
            type: "number",
            exclusiveMinimum: 0,
            maximum: 10000,
            description:
              "The session's whole budget in owls: its own model calls, its calls to the models under test, and its container's hours. It leaves your balance at once; what is not spent comes back.",
          },
          model: {
            type: "string",
            description: "The Claude model the session runs on; the deployment's EXPERIMENT_SESSION_MODEL when left out. The models it experiments on are named in the brief.",
          },
          claim_ids: {
            type: "array",
            items: { type: "string", format: "uuid" },
            maxItems: 20,
            description: "Claims the experiment bears on: its report is filed as a source on each.",
          },
        },
      },
    },
    preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
    handler: async (request, reply) => {
      const result = await commissionExperimentSession({
        payer: { kind: "user", userId: request.auth!.userId! },
        brief: request.body.brief,
        budgetMicroUsd: owlsToMicroUsd(request.body.budget_owls),
        model: request.body.model ?? null,
        claimIds: request.body.claim_ids ?? [],
        requestedBy: "person",
        requestedByUser: request.auth!.userId!,
      });
      if (!result.ok) return reply.code(400).send({ error: result.message });
      const session = await getExperimentSession(result.sessionId);
      return reply.code(201).send({ experiment_session: session ? experimentSessionView(session) : { id: result.sessionId } });
    },
  });

  app.get<{ Querystring: { status?: string; limit?: number } }>("/experiment-sessions", {
    schema: {
      tags: ["experiment-sessions"],
      summary: "The experiment sessions you commissioned, newest first",
      querystring: {
        type: "object",
        properties: {
          status: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request) => {
      const rows = await listExperimentSessions({
        userId: request.auth!.userId!,
        status: request.query.status ?? null,
        limit: request.query.limit,
      });
      return { experiment_sessions: rows.map(experimentSessionView) };
    },
  });

  app.get<{ Params: { id: string } }>("/experiment-sessions/:id", {
    schema: {
      tags: ["experiment-sessions"],
      summary: "One experiment session: where it stands, its spend, its pre-registrations, the models it called and its report",
      params: idParams,
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const session = await getExperimentSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No experiment session ${request.params.id}.` });
      return { experiment_session: experimentSessionView(session) };
    },
  });

  app.get<{ Params: { id: string } }>("/experiment-sessions/:id/report", {
    schema: { tags: ["experiment-sessions"], summary: "An experiment session's report and pre-registrations as text", params: idParams },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const session = await getExperimentSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No experiment session ${request.params.id}.` });
      return reply.type("text/plain; charset=utf-8").send(renderExperimentReport(session));
    },
  });

  app.get<{ Params: { id: string } }>("/experiment-sessions/:id/workspace", {
    schema: {
      tags: ["experiment-sessions"],
      summary: "An experiment session's workspace (its code, Inspect's logs, its data) as a gzipped tarball: its branch at the pushed head",
      params: idParams,
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const session = await getExperimentSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No experiment session ${request.params.id}.` });
      let archive: Buffer | null;
      try {
        archive = await experimentWorkspaceTarball(session);
      } catch (err) {
        if (err instanceof SessionFilesError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
      if (!archive) return reply.code(404).send({ error: "This experiment session handed back no workspace." });
      return reply
        .type("application/gzip")
        .header("content-disposition", `attachment; filename="experiment-session-${session.id}.tar.gz"`)
        .send(archive);
    },
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string; offset?: number; max_chars?: number } }>("/experiment-sessions/:id/files", {
    schema: {
      tags: ["experiment-sessions"],
      summary:
        "One path of an experiment session's workspace as it handed it back: a directory's entries, or a file's text in windows",
      params: idParams,
      querystring: SESSION_FILES_QUERY,
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      try {
        return await readSessionFiles({
          kind: "experiment",
          id: request.params.id,
          path: request.query.path,
          offset: request.query.offset,
          maxChars: request.query.max_chars,
        });
      } catch (err) {
        if (err instanceof SessionFilesError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  });

  app.get<{ Params: { id: string } }>("/experiment-sessions/:id/transcript", {
    schema: {
      tags: ["experiment-sessions"],
      summary: "An experiment session's transcript (gzipped JSONL), for whoever commissioned it",
      params: idParams,
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const session = await getExperimentSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No experiment session ${request.params.id}.` });
      if (!(await mayHandleExperimentSession(session, request.auth!.userId))) {
        return reply.code(403).send({ error: "Only whoever commissioned this experiment session, or funds the mandate that did, reads its transcript." });
      }
      const transcript = await getExperimentArchive(session.id, "transcript");
      if (!transcript) return reply.code(404).send({ error: "This experiment session handed back no transcript." });
      return reply
        .type("application/gzip")
        .header("content-disposition", `attachment; filename="experiment-session-${session.id}.jsonl.gz"`)
        .send(transcript);
    },
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>("/experiment-sessions/:id/cancel", {
    schema: {
      tags: ["experiment-sessions"],
      summary: "Stop an experiment session: what it spent is settled and the rest of its budget comes back",
      params: idParams,
      body: { type: "object", properties: { reason: { type: "string", maxLength: 2000 } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const session = await getExperimentSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No experiment session ${request.params.id}.` });
      if (!(await mayHandleExperimentSession(session, request.auth!.userId))) {
        return reply.code(403).send({ error: "Only whoever commissioned this experiment session, or funds the mandate that did, stops it." });
      }
      const out = await cancelExperimentSession(session.id, request.body?.reason?.trim() || "stopped by whoever commissioned it");
      if (!out.ok) return reply.code(409).send({ error: out.message, status: out.status });
      return { status: out.status, message: out.message };
    },
  });
}
