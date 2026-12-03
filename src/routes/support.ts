/**
 * Support (docs/support.md, #1272): the routes a supporter works through,
 * the operator key's, a person's own requests for help, and the public
 * record. Mounted in both modes: on the public graph the permission to
 * support accounts is the one that binds there (src/permissions.ts,
 * BINDS_IN_BOTH_MODES), granted only with the operator key.
 *
 * A supporter (requirePermission("support")):
 *   GET  /support/accounts?q=                     find an account
 *   GET  /support/accounts/:account_id            its balance, escrow, hold, standing, organizations
 *   GET  /support/accounts/:account_id/ledger     its owl ledger, with what is still out on each debit
 *   GET  /support/accounts/:account_id/purchases  Stripe sessions and whether each was credited
 *   GET  /support/accounts/:account_id/work       orders, jobs, mandates, source submissions, their runs
 *   GET  /support/accounts/:account_id/credentials  API keys and app access, last used and cost
 *   GET  /support/accounts/:account_id/contributions  contributions and appeals, with decisions
 *   GET  /support/accounts/:account_id/acts       what support has done to it
 *   GET  /support/ceilings                        the caller's ceilings and what is left today
 *   POST /support/accounts/:account_id/corrections   return owls against a debit
 *   POST /support/accounts/:account_id/jobs/:job_id/release
 *   POST /support/accounts/:account_id/orders/:order_id/release
 *   POST /support/accounts/:account_id/purchases/:session_id/fulfil
 *   POST /support/accounts/:account_id/api-keys/:key_id/revoke
 *   POST /support/accounts/:account_id/oauth-grants/:grant_id/revoke
 *   POST /support/accounts/:account_id/hold, POST /support/accounts/:account_id/hold/lift
 *   GET  /support/help-requests, GET /support/help-requests/:id
 *   GET  /support/help-requests/:id/shared        the conversation a person shared
 *
 * The operator key:
 *   GET    /operator/supporters, POST /operator/supporters,
 *   DELETE /operator/supporters/:grant_id
 *   POST   /operator/support/accounts/:account_id/corrections  a correction above the ceilings
 *
 * A signed-in account, about its own:
 *   GET  /users/me/support-acts                   every act support did on it
 *   POST /help-requests, GET /help-requests, GET /help-requests/:id,
 *   POST /help-requests/:id/messages, POST /help-requests/:id/close
 *   (a supporter may read, reply to and close any request through the same
 *   routes)
 *
 * Anyone (a member, on a members-only deployment):
 *   GET  /support/record                          acts and owls, by month and kind, with no names
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { requirePermission } from "../server/require-permission.js";
import { isSupporter } from "../services/supporter-grants.js";
import {
  grantSupportByOperator,
  listSupporters,
  removeSupportByOperator,
} from "../services/supporter-grants.js";
import {
  SUPPORT_REASON_MAX_CHARS,
  accountContributions,
  accountCredentials,
  accountLedger,
  accountPurchases,
  accountWork,
  actsOnAccount,
  correctBalance,
  findAccounts,
  fulfilPurchase,
  getAccountOverview,
  releaseJob,
  releaseOrder,
  revokeAccountApiKey,
  revokeAccountOAuthGrant,
  setSpendingHold,
  supportRecord,
  supporterCeilings,
  type SupportActor,
} from "../services/support-service.js";
import {
  HELP_MESSAGE_MAX_CHARS,
  HELP_SUBJECTS,
  OPEN_REQUESTS_MAX,
  addHelpMessage,
  closeHelpRequest,
  getHelpRequest,
  listHelpRequests,
  listMyHelpRequests,
  openHelpRequest,
  readSharedContent,
} from "../services/help-request-service.js";

const UUID = { type: "string", format: "uuid" } as const;
const ACCOUNT_PARAMS = {
  type: "object",
  required: ["account_id"],
  properties: { account_id: UUID },
} as const;
const REASON = {
  type: "string",
  minLength: 1,
  maxLength: SUPPORT_REASON_MAX_CHARS,
  description: "Why, in words the account will read: every support act is shown to the account it concerns.",
} as const;
const HELP_REQUEST_ID = {
  ...UUID,
  description: "The request for help this act answers, where there is one. It links the act to the request.",
} as const;
const ACT_BODY = {
  type: "object",
  required: ["reason"],
  properties: { reason: REASON, help_request_id: HELP_REQUEST_ID },
} as const;

/** The HTTP status a service's failure code answers with. */
function statusOf(code: string): number {
  switch (code) {
    case "UNKNOWN_ACCOUNT":
    case "UNKNOWN_ENTRY":
    case "UNKNOWN_HELP_REQUEST":
    case "UNKNOWN_SESSION":
    case "UNKNOWN_SUBJECT":
    case "NOT_FOUND":
    case "GONE":
      return 404;
    case "OWN_ACCOUNT":
    case "OVER_ACT_CEILING":
    case "OVER_DAY_CEILING":
    case "NOT_THIS_ACCOUNT":
    case "NOT_SHARED":
      return 403;
    case "ALREADY_CREDITED":
    case "ALREADY_HELD":
    case "NOT_HELD":
    case "NOT_CANCELLABLE":
    case "ALREADY_REMOVED":
    case "CLOSED":
    case "TOO_MANY_OPEN":
      return 409;
    case "NOT_PAID":
      return 402;
    case "PAYMENTS_OFF":
      return 503;
    default:
      return 400;
  }
}

function sendFailure(reply: FastifyReply, failure: { code: string; message: string }) {
  return reply.code(statusOf(failure.code)).send({ error: failure.message, code: failure.code });
}

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  const supporter = [app.authenticate, app.requireUser, requirePermission("support")];
  const signedIn = [app.authenticate, app.requireUser];
  const actor = (userId: string): SupportActor => ({ kind: "supporter", id: userId });

  // ---- finding and reading an account ----

  app.get<{ Querystring: { q: string } }>("/support/accounts", {
    schema: {
      tags: ["support"],
      summary: "Find an account by email, sign-in identity, account id, API key prefix or name (supporters)",
      querystring: {
        type: "object",
        required: ["q"],
        properties: { q: { type: "string", minLength: 1, maxLength: 320 } },
      },
    },
    preHandler: supporter,
    handler: async (request, reply) => reply.send({ accounts: await findAccounts(request.query.q) }),
  });

  app.get<{ Params: { account_id: string } }>("/support/accounts/:account_id", {
    schema: {
      tags: ["support"],
      summary: "One account for a supporter: balance, escrow held, any hold, standing, organizations",
      params: ACCOUNT_PARAMS,
    },
    preHandler: supporter,
    handler: async (request, reply) => {
      const account = await getAccountOverview(request.params.account_id);
      if (!account) return reply.code(404).send({ error: "No account has that id.", code: "UNKNOWN_ACCOUNT" });
      return reply.send({ account });
    },
  });

  app.get<{ Params: { account_id: string }; Querystring: { limit?: number; offset?: number } }>(
    "/support/accounts/:account_id/ledger",
    {
      schema: {
        tags: ["support"],
        summary: "An account's owl ledger for a supporter, with what is still out on each debit",
        description:
          "Newest first. `correctable_micro_usd` on a debit is the most a correction may return against it, after " +
          "the meter's settlement, refunds and earlier corrections.",
        params: ACCOUNT_PARAMS,
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
            offset: { type: "integer", minimum: 0, default: 0 },
          },
        },
      },
      preHandler: supporter,
      handler: async (request, reply) =>
        reply.send({ entries: await accountLedger(request.params.account_id, request.query) }),
    }
  );

  app.get<{ Params: { account_id: string } }>("/support/accounts/:account_id/purchases", {
    schema: {
      tags: ["support"],
      summary: "An account's Stripe purchases and whether each was credited (supporters)",
      description:
        "A session not credited may have been paid and lost, or simply abandoned: retrying its credit asks Stripe which.",
      params: ACCOUNT_PARAMS,
    },
    preHandler: supporter,
    handler: async (request, reply) => reply.send({ purchases: await accountPurchases(request.params.account_id) }),
  });

  app.get<{ Params: { account_id: string } }>("/support/accounts/:account_id/work", {
    schema: {
      tags: ["support"],
      summary: "The work an account paid for: orders, funded jobs, mandates and source submissions, with spend and runs (supporters)",
      params: ACCOUNT_PARAMS,
    },
    preHandler: supporter,
    handler: async (request, reply) => reply.send(await accountWork(request.params.account_id)),
  });

  app.get<{ Params: { account_id: string } }>("/support/accounts/:account_id/credentials", {
    schema: {
      tags: ["support"],
      summary: "An account's API keys and app access: when each was last used and what it cost (supporters)",
      params: ACCOUNT_PARAMS,
    },
    preHandler: supporter,
    handler: async (request, reply) => reply.send(await accountCredentials(request.params.account_id)),
  });

  app.get<{ Params: { account_id: string } }>("/support/accounts/:account_id/contributions", {
    schema: {
      tags: ["support"],
      summary: "An account's contributions and appeals, with their decisions (supporters)",
      description:
        "The decisions are the administrator agents'. A supporter reads them and cannot change one: a supporter who " +
        "thinks one is wrong appeals or contributes like anyone else.",
      params: ACCOUNT_PARAMS,
    },
    preHandler: supporter,
    handler: async (request, reply) => reply.send(await accountContributions(request.params.account_id)),
  });

  app.get<{ Params: { account_id: string } }>("/support/accounts/:account_id/acts", {
    schema: {
      tags: ["support"],
      summary: "What support has done to one account, newest first (supporters)",
      params: ACCOUNT_PARAMS,
    },
    preHandler: supporter,
    handler: async (request, reply) => reply.send({ acts: await actsOnAccount(request.params.account_id) }),
  });

  app.get("/support/ceilings", {
    schema: {
      tags: ["support"],
      summary: "The most owls the caller may return in one correction and in 24 hours, and what is left (supporters)",
    },
    preHandler: supporter,
    handler: async (request, reply) => {
      const c = await supporterCeilings(request.auth!.userId!);
      return reply.send({
        act_max_owls: c.act_max_owls,
        day_max_owls: c.day_max_owls,
        returned_last_24h_owls: c.returned_last_24h_owls,
        left_today_owls: c.left_today_owls,
      });
    },
  });

  // ---- acts ----

  app.post<{ Params: { account_id: string }; Body: { entry_id: string; owls: number; reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/corrections",
    {
      schema: {
        tags: ["support"],
        summary: "Return owls to an account against one debit on its ledger (supporters, within the ceilings)",
        description:
          "Refunds only: the correction names the debit it corrects (a charge, an escrow hold, owls put toward work) and " +
          "returns at most what is still out on it. GET /support/ceilings says how much one correction and one day may " +
          "return; a larger correction is made with the operator key. Logged, and shown to the account.",
        params: ACCOUNT_PARAMS,
        body: {
          type: "object",
          required: ["entry_id", "owls", "reason"],
          properties: {
            entry_id: { ...UUID, description: "The ledger entry corrected: a debit on this account's ledger." },
            owls: { type: "number", exclusiveMinimum: 0, description: "How many owls to return." },
            reason: REASON,
            help_request_id: HELP_REQUEST_ID,
          },
        },
      },
      preHandler: supporter,
      handler: async (request, reply) => {
        const result = await correctBalance({
          accountId: request.params.account_id,
          actor: actor(request.auth!.userId!),
          entryId: request.body.entry_id,
          owls: request.body.owls,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  app.post<{ Params: { account_id: string; job_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/jobs/:job_id/release",
    {
      schema: {
        tags: ["support"],
        summary: "Release an account's stuck funded job: cancel it and return its escrow (supporters)",
        description:
          "What the account's owner could do: the job stops and what it still holds goes back. A job that backs a mandate " +
          "cancels the mandate with it. Logged, and shown to the account.",
        params: {
          type: "object",
          required: ["account_id", "job_id"],
          properties: { account_id: UUID, job_id: UUID },
        },
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: async (request, reply) => {
        const result = await releaseJob({
          accountId: request.params.account_id,
          actor: actor(request.auth!.userId!),
          jobId: request.params.job_id,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  app.post<{ Params: { account_id: string; order_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/orders/:order_id/release",
    {
      schema: {
        tags: ["support"],
        summary: "Cancel an account's stuck pending order, returning its charge if one was taken (supporters)",
        params: {
          type: "object",
          required: ["account_id", "order_id"],
          properties: { account_id: UUID, order_id: UUID },
        },
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: async (request, reply) => {
        const result = await releaseOrder({
          accountId: request.params.account_id,
          actor: actor(request.auth!.userId!),
          orderId: request.params.order_id,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  app.post<{ Params: { account_id: string; session_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/purchases/:session_id/fulfil",
    {
      schema: {
        tags: ["support"],
        summary: "Credit a purchase Stripe says was paid and the ledger never credited (supporters)",
        description:
          "Asks Stripe about the Checkout Session first: it is credited only if paid, by this account, and not already on " +
          "the ledger, with the owls the session was for. Logged, and shown to the account.",
        params: {
          type: "object",
          required: ["account_id", "session_id"],
          properties: { account_id: UUID, session_id: { type: "string", minLength: 4, maxLength: 200 } },
        },
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: async (request, reply) => {
        const result = await fulfilPurchase({
          accountId: request.params.account_id,
          actor: actor(request.auth!.userId!),
          sessionId: request.params.session_id,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  app.post<{ Params: { account_id: string; key_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/api-keys/:key_id/revoke",
    {
      schema: {
        tags: ["support"],
        summary: "Revoke one of an account's API keys, when it has leaked or the person is locked out (supporters)",
        params: {
          type: "object",
          required: ["account_id", "key_id"],
          properties: { account_id: UUID, key_id: UUID },
        },
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: async (request, reply) => {
        const result = await revokeAccountApiKey({
          accountId: request.params.account_id,
          actor: actor(request.auth!.userId!),
          keyId: request.params.key_id,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  app.post<{ Params: { account_id: string; grant_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/oauth-grants/:grant_id/revoke",
    {
      schema: {
        tags: ["support"],
        summary: "Revoke an app's access to an account: every token of one OAuth grant (supporters)",
        params: {
          type: "object",
          required: ["account_id", "grant_id"],
          properties: { account_id: UUID, grant_id: UUID },
        },
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: async (request, reply) => {
        const result = await revokeAccountOAuthGrant({
          accountId: request.params.account_id,
          actor: actor(request.auth!.userId!),
          grantId: request.params.grant_id,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  const holdRoute = (hold: boolean) => async (
    request: { params: { account_id: string }; body: { reason: string; help_request_id?: string }; auth?: { userId?: string | null } | null },
    reply: FastifyReply
  ) => {
    const result = await setSpendingHold({
      accountId: request.params.account_id,
      actor: actor(request.auth!.userId!),
      hold,
      reason: request.body.reason,
      helpRequestId: request.body.help_request_id ?? null,
    });
    if (!result.ok) return sendFailure(reply, result);
    return reply.code(201).send({ act: result.value });
  };

  app.post<{ Params: { account_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/hold",
    {
      schema: {
        tags: ["support"],
        summary: "Hold an account's spending and contributing, for abuse of the graph's shared budget (supporters)",
        description:
          "The account can still sign in, read its account and ask for help. What it already contributed is untouched; " +
          "what it already escrowed keeps working until released. Logged, and shown to the account.",
        params: ACCOUNT_PARAMS,
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: holdRoute(true),
    }
  );

  app.post<{ Params: { account_id: string }; Body: { reason: string; help_request_id?: string } }>(
    "/support/accounts/:account_id/hold/lift",
    {
      schema: {
        tags: ["support"],
        summary: "Lift the hold on an account's spending and contributing (supporters)",
        params: ACCOUNT_PARAMS,
        body: ACT_BODY,
      },
      preHandler: supporter,
      handler: holdRoute(false),
    }
  );

  // ---- the supporters' queue ----

  app.get<{ Querystring: { status?: "open" | "closed"; account_id?: string; limit?: number } }>("/support/help-requests", {
    schema: {
      tags: ["support"],
      summary: "Requests for help: open ones oldest first, closed ones newest first, or one account's (supporters)",
      querystring: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["open", "closed"], default: "open" },
          account_id: UUID,
          limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
        },
      },
    },
    preHandler: supporter,
    handler: async (request, reply) =>
      reply.send({
        help_requests: await listHelpRequests({
          status: request.query.status,
          accountId: request.query.account_id,
          limit: request.query.limit,
        }),
      }),
  });

  app.get<{ Params: { id: string } }>("/support/help-requests/:id/shared", {
    schema: {
      tags: ["support"],
      summary: "Read the conversation a person shared in an open request for help (supporters)",
      description:
        "Only for a request about a conversation whose person ticked that a supporter may read it, and only while the " +
        "request is open. Each reading is logged and shown to the person.",
      params: { type: "object", required: ["id"], properties: { id: UUID } },
    },
    preHandler: supporter,
    handler: async (request, reply) => {
      const result = await readSharedContent({ requestId: request.params.id, supporterId: request.auth!.userId! });
      if (!result.ok) return sendFailure(reply, result);
      return reply.send({ shared: result.value });
    },
  });

  // ---- the operator key ----

  app.get("/operator/supporters", {
    schema: { tags: ["support"], summary: "Who holds the permission to support accounts (operator key)" },
    preHandler: [app.requireOperator],
    handler: async (_request, reply) => reply.send({ supporters: await listSupporters() }),
  });

  app.post<{ Body: { external_id: string } }>("/operator/supporters", {
    schema: {
      tags: ["support"],
      summary: "Grant the permission to support accounts to a person, by sign-in identity (operator key)",
      body: {
        type: "object",
        required: ["external_id"],
        properties: { external_id: { type: "string", minLength: 3, maxLength: 500 } },
      },
    },
    preHandler: [app.requireOperator],
    handler: async (request, reply) => {
      const result = await grantSupportByOperator(request.body.external_id);
      if (!result.ok) return sendFailure(reply, result);
      return reply.code(201).send({ grant: result.value });
    },
  });

  app.delete<{ Params: { grant_id: string } }>("/operator/supporters/:grant_id", {
    schema: {
      tags: ["support"],
      summary: "Remove a grant of the permission to support accounts (operator key)",
      params: { type: "object", required: ["grant_id"], properties: { grant_id: UUID } },
    },
    preHandler: [app.requireOperator],
    handler: async (request, reply) => {
      const result = await removeSupportByOperator(request.params.grant_id);
      if (!result.ok) return sendFailure(reply, result);
      return reply.send({ grant: result.value });
    },
  });

  app.post<{ Params: { account_id: string }; Body: { entry_id: string; owls: number; reason: string; help_request_id?: string } }>(
    "/operator/support/accounts/:account_id/corrections",
    {
      schema: {
        tags: ["support"],
        summary: "Return owls against a debit above a supporter's ceilings (operator key)",
        description:
          "The same correction a supporter makes, refunds only and never more than is out on the entry, without the " +
          "ceilings. Logged as the operator's act and shown to the account.",
        params: ACCOUNT_PARAMS,
        body: {
          type: "object",
          required: ["entry_id", "owls", "reason"],
          properties: {
            entry_id: UUID,
            owls: { type: "number", exclusiveMinimum: 0 },
            reason: REASON,
            help_request_id: HELP_REQUEST_ID,
          },
        },
      },
      preHandler: [app.requireOperator],
      handler: async (request, reply) => {
        const result = await correctBalance({
          accountId: request.params.account_id,
          actor: { kind: "operator" },
          entryId: request.body.entry_id,
          owls: request.body.owls,
          reason: request.body.reason,
          helpRequestId: request.body.help_request_id ?? null,
        });
        if (!result.ok) return sendFailure(reply, result);
        return reply.code(201).send({ act: result.value });
      },
    }
  );

  // ---- the account's own ----

  app.get("/users/me/support-acts", {
    schema: {
      tags: ["support"],
      summary: "Everything support has done to the signed-in account, with each act's reason",
    },
    preHandler: signedIn,
    handler: async (request, reply) => reply.send({ acts: await actsOnAccount(request.auth!.userId!) }),
  });

  app.post<{ Body: { message: string; subject_kind?: string; subject_id?: string; share_content?: boolean } }>("/help-requests", {
    schema: {
      tags: ["support"],
      summary: "Ask the deployment's supporters for help, about one item of the account's or none",
      description:
        `An account may have ${OPEN_REQUESTS_MAX} requests open at once: each asks for a person's attention. ` +
        "share_content lets a supporter read a conversation the request is about (with the Assistant or a Grantmaker) " +
        "while the request is open; without it, a supporter sees the facts of each item and none of its words.",
      body: {
        type: "object",
        required: ["message"],
        properties: {
          message: { type: "string", minLength: 1, maxLength: HELP_MESSAGE_MAX_CHARS },
          subject_kind: { type: "string", enum: Object.keys(HELP_SUBJECTS) },
          subject_id: { type: "string", minLength: 1, maxLength: 200 },
          share_content: { type: "boolean", default: false },
        },
      },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      const result = await openHelpRequest({
        accountId: request.auth!.userId!,
        message: request.body.message,
        subjectKind: request.body.subject_kind ?? null,
        subjectId: request.body.subject_id ?? null,
        shareContent: request.body.share_content ?? false,
      });
      if (!result.ok) return sendFailure(reply, result);
      return reply.code(201).send({ help_request: result.value });
    },
  });

  app.get("/help-requests", {
    schema: { tags: ["support"], summary: "The signed-in account's requests for help, newest first" },
    preHandler: signedIn,
    handler: async (request, reply) => reply.send({ help_requests: await listMyHelpRequests(request.auth!.userId!) }),
  });

  /** The request, if the caller opened it or supports accounts; null otherwise. */
  const reachable = async (id: string, auth: Parameters<typeof isSupporter>[0]) => {
    const request = await getHelpRequest(id);
    if (!request) return null;
    if (request.account_id === auth?.userId) return { request, asSupport: false };
    if (await isSupporter(auth)) return { request, asSupport: true };
    return null;
  };
  const NO_REQUEST = { error: "No request for help has that id.", code: "NOT_FOUND" };

  app.get<{ Params: { id: string } }>("/help-requests/:id", {
    schema: {
      tags: ["support"],
      summary: "One request for help and its messages (the person who opened it, or a supporter)",
      params: { type: "object", required: ["id"], properties: { id: UUID } },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      const found = await reachable(request.params.id, request.auth);
      if (!found) return reply.code(404).send(NO_REQUEST);
      return reply.send({ help_request: found.request });
    },
  });

  app.post<{ Params: { id: string }; Body: { body: string } }>("/help-requests/:id/messages", {
    schema: {
      tags: ["support"],
      summary: "Add a message to an open request for help (the person who opened it, or a supporter)",
      params: { type: "object", required: ["id"], properties: { id: UUID } },
      body: {
        type: "object",
        required: ["body"],
        properties: { body: { type: "string", minLength: 1, maxLength: HELP_MESSAGE_MAX_CHARS } },
      },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      const found = await reachable(request.params.id, request.auth);
      if (!found) return reply.code(404).send(NO_REQUEST);
      const result = await addHelpMessage({
        requestId: request.params.id,
        authorId: request.auth!.userId!,
        asSupport: found.asSupport,
        body: request.body.body,
      });
      if (!result.ok) return sendFailure(reply, result);
      return reply.code(201).send({ help_request: result.value });
    },
  });

  app.post<{ Params: { id: string } }>("/help-requests/:id/close", {
    schema: {
      tags: ["support"],
      summary: "Close a request for help (the person who opened it, or a supporter)",
      params: { type: "object", required: ["id"], properties: { id: UUID } },
    },
    preHandler: signedIn,
    handler: async (request, reply) => {
      const found = await reachable(request.params.id, request.auth);
      if (!found) return reply.code(404).send(NO_REQUEST);
      const result = await closeHelpRequest({ requestId: request.params.id, closedBy: request.auth!.userId! });
      if (!result.ok) return sendFailure(reply, result);
      return reply.send({ help_request: result.value });
    },
  });

  // ---- the public record ----

  app.get<{ Querystring: { months?: number } }>("/support/record", {
    schema: {
      tags: ["support"],
      summary: "What support has done, by month and kind of act: counts and owls returned, with no names",
      querystring: {
        type: "object",
        properties: { months: { type: "integer", minimum: 1, maximum: 120, default: 24 } },
      },
    },
    handler: async (request, reply) => reply.send({ record: await supportRecord(request.query.months ?? 24) }),
  });
}
