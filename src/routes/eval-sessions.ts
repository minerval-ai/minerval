/**
 * Eval sessions (docs/eval-sessions.md, #1183): commissioning a Claude Code
 * session that designs and runs evals of Minerval, and following it.
 *
 *   POST /eval-sessions              commission one from your owls: brief,
 *     budget, optionally a model, a commit and the claims it bears on. The
 *     whole budget leaves your balance at once; what the session does not
 *     spend comes back when it closes.
 *   GET  /eval-sessions              the sessions you commissioned.
 *   GET  /eval-sessions/:id          one session: where it stands, its
 *     spend, its report, its branch.
 *   GET  /eval-sessions/:id/report   the report as text: the address the
 *     report is filed at as a source on the claims it bears on.
 *   GET  /eval-sessions/:id/files    one path of its branch: a directory's
 *     entries, or a file's text in windows, read at the pushed commit.
 *   GET  /eval-sessions/:id/transcript  the session's transcript (gzipped
 *     JSONL), for whoever commissioned it or funds the mandate that did.
 *   POST /eval-sessions/:id/cancel   stop it; what it spent is settled.
 *
 * Reads of one session, its branch's files included, are open to whoever
 * may read its label, like a research run's report; the transcript, which is the session's raw
 * working, is its commissioner's.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { readSessionFiles, SessionFilesError, SESSION_FILES_QUERY } from "../services/session-files.js";
import { presentsCredentials } from "../server/plugins/auth.js";
import { optionalAuthHook } from "../server/optional-auth.js";
import { requirePermission } from "../server/require-permission.js";
import { owlsToMicroUsd } from "../services/owl.js";
import {
  cancelEvalSession,
  commissionEvalSession,
  evalSessionView,
  getEvalSession,
  getEvalTranscript,
  listEvalSessions,
  mayHandleEvalSession,
  renderEvalReport,
} from "../services/eval-session-service.js";

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
} as const;

export async function evalSessionsRoutes(app: FastifyInstance): Promise<void> {
  const optionalAuth = optionalAuthHook(async (request: FastifyRequest, reply: FastifyReply) => {
    if (presentsCredentials(request)) await app.authenticate(request, reply);
  });

  app.post<{
    Body: {
      brief: string;
      budget_owls: number;
      model?: string;
      commit?: string;
      claim_ids?: string[];
      data?: "graph" | "fixtures";
      run_logs?: boolean;
    };
  }>("/eval-sessions", {
    schema: {
      tags: ["eval-sessions"],
      summary:
        "Commission an eval session: a Claude Code session, in a container of its own, that designs and runs " +
        "evals of Minerval to your brief and budget, and hands back a report, a branch and its transcript",
      body: {
        type: "object",
        required: ["brief", "budget_owls"],
        properties: {
          brief: {
            type: "string",
            minLength: 1,
            maxLength: 20000,
            description: "What to measure about Minerval and why, the context, and what a good answer looks like.",
          },
          budget_owls: {
            type: "number",
            exclusiveMinimum: 0,
            maximum: 10000,
            description:
              "The session's whole budget in owls: its model calls, the calls of the Minerval it runs, and its container's hours. It leaves your balance at once; what is not spent comes back.",
          },
          model: { type: "string", description: "A Claude model; the deployment's EVAL_SESSION_MODEL when left out." },
          commit: { type: "string", description: "The commit, branch or tag to check out; the commit the deployment runs when left out." },
          claim_ids: {
            type: "array",
            items: { type: "string", format: "uuid" },
            maxItems: 20,
            description: "Claims about Minerval the session bears on: its report is filed as a source on each.",
          },
          data: {
            type: "string",
            enum: ["graph", "fixtures"],
            description:
              "What the copy of Minerval starts from: \"graph\" (the default), the deployment's own graph at the session's label, with people's names, addresses, sign-ins, conversations and every credential left out; or \"fixtures\", the small corpus clusters in the repository, for a cheap eval of one thing.",
          },
          run_logs: {
            type: "boolean",
            description: "With data \"graph\": copy the run log's steps too, which only an eval that replays past runs needs. They are the bulk of a database. Off when left out.",
          },
        },
      },
    },
    preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
    handler: async (request, reply) => {
      const result = await commissionEvalSession({
        payer: { kind: "user", userId: request.auth!.userId! },
        brief: request.body.brief,
        budgetMicroUsd: owlsToMicroUsd(request.body.budget_owls),
        model: request.body.model ?? null,
        commitRef: request.body.commit ?? null,
        claimIds: request.body.claim_ids ?? [],
        data: request.body.data ?? null,
        runLogs: request.body.run_logs ?? null,
        requestedBy: "person",
        requestedByUser: request.auth!.userId!,
      });
      if (!result.ok) return reply.code(400).send({ error: result.message });
      const session = await getEvalSession(result.sessionId);
      return reply.code(201).send({ eval_session: session ? evalSessionView(session) : { id: result.sessionId } });
    },
  });

  app.get<{ Querystring: { status?: string; limit?: number } }>("/eval-sessions", {
    schema: {
      tags: ["eval-sessions"],
      summary: "The eval sessions you commissioned, newest first",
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
      const rows = await listEvalSessions({
        userId: request.auth!.userId!,
        status: request.query.status ?? null,
        limit: request.query.limit,
      });
      return { eval_sessions: rows.map(evalSessionView) };
    },
  });

  app.get<{ Params: { id: string } }>("/eval-sessions/:id", {
    schema: { tags: ["eval-sessions"], summary: "One eval session: where it stands, its spend, its report and its branch", params: idParams },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const session = await getEvalSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No eval session ${request.params.id}.` });
      return { eval_session: evalSessionView(session) };
    },
  });

  app.get<{ Params: { id: string } }>("/eval-sessions/:id/report", {
    schema: { tags: ["eval-sessions"], summary: "An eval session's report as text", params: idParams },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const session = await getEvalSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No eval session ${request.params.id}.` });
      return reply.type("text/plain; charset=utf-8").send(renderEvalReport(session));
    },
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string; offset?: number; max_chars?: number } }>("/eval-sessions/:id/files", {
    schema: {
      tags: ["eval-sessions"],
      summary:
        "One path of an eval session's branch, at the commit the worker pushed: a directory's entries, or a file's text in windows",
      params: idParams,
      querystring: SESSION_FILES_QUERY,
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      try {
        return await readSessionFiles({
          kind: "eval",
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

  app.get<{ Params: { id: string } }>("/eval-sessions/:id/transcript", {
    schema: {
      tags: ["eval-sessions"],
      summary: "An eval session's transcript (gzipped JSONL), for whoever commissioned it",
      params: idParams,
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const session = await getEvalSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No eval session ${request.params.id}.` });
      if (!(await mayHandleEvalSession(session, request.auth!.userId))) {
        return reply.code(403).send({ error: "Only whoever commissioned this eval session, or funds the mandate that did, reads its transcript." });
      }
      const transcript = await getEvalTranscript(session.id);
      if (!transcript) return reply.code(404).send({ error: "This eval session handed back no transcript." });
      return reply
        .type("application/gzip")
        .header("content-disposition", `attachment; filename="eval-session-${session.id}.jsonl.gz"`)
        .send(transcript);
    },
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>("/eval-sessions/:id/cancel", {
    schema: {
      tags: ["eval-sessions"],
      summary: "Stop an eval session: what it spent is settled and the rest of its budget comes back",
      params: idParams,
      body: { type: "object", properties: { reason: { type: "string", maxLength: 2000 } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const session = await getEvalSession(request.params.id);
      if (!session) return reply.code(404).send({ error: `No eval session ${request.params.id}.` });
      if (!(await mayHandleEvalSession(session, request.auth!.userId))) {
        return reply.code(403).send({ error: "Only whoever commissioned this eval session, or funds the mandate that did, stops it." });
      }
      const out = await cancelEvalSession(session.id, request.body?.reason?.trim() || "stopped by whoever commissioned it");
      if (!out.ok) return reply.code(409).send({ error: out.message, status: out.status });
      return { status: out.status, message: out.message };
    },
  });
}
