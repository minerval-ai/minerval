/**
 * Public mandate routes — grants as public things.
 *
 *   GET  /mandates                — discovery: live mandates, platform-run
 *     first, then largest budgets.
 *   GET  /mandates/:id            — the public dashboard payload; its
 *     sections scale with the mandate's action mix (ingestion pipelines
 *     included). A signed-in manager also receives the conversation id for
 *     talking to the Grantmaker.
 *   GET  /mandates/:id/work       — one kind of its completed work, a page
 *     at a time: assessments (of claims, questions and quantities),
 *     sources, requests, research, proposals.
 *   GET  /mandates/:id/updates    — its Grantmaker's kept updates, newest
 *     first.
 *   GET  /mandates/:id/lookouts/:lookoutId — one standing watch's record:
 *     its brief, its workspace, its flags and what became of each.
 *   POST /mandates/text           — assess a passage: fund and start a
 *     mandate whose Grantmaker reads it (text-mandate-service.ts).
 *   POST /mandates/:id/contribute — put your owls behind someone's mandate.
 *
 * Reads are public like claim reads: no credentials required. When
 * credentials ARE presented (the web BFF acting for a session), they are
 * honoured so the payload can include manager-only fields.
 */
import { loadConfig } from "../config.js";
import { FUNDING_CALL_MAX_OWLS, FUNDING_CALL_MAX_NOTE } from "../services/owl.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import {
  listMandatesPage,
  MANDATE_SCOPES,
  MANDATE_LIST_STATES,
  MANDATE_ORDERS,
  type MandateScope,
  type MandateListState,
  type MandateOrder,
  getPublicMandate,
  readableMandateRef,
  getMandateAllocationView,
  contributeToMandate,
  raiseNodeToMandate,
  listMandateAttempts,
} from "../services/mandate-service.js";
import {
  JUDGED_NODE_KINDS,
  MANDATE_WORK_KINDS,
  listMandateUpdates,
  listMandateWork,
  type JudgedNodeKind,
  type MandateWorkKind,
} from "../services/mandate-work-service.js";
import { mandatePrizesBlock } from "../services/bounty-service.js";
import {
  DETAIL_QUERY_PROPERTIES,
  MANDATE_LIST_DETAILS,
  shapeMandateDetail,
  type DetailOptions,
  type MandateListDetail,
} from "../services/read-detail.js";
import { getLookout, listLookoutFlags, lookoutPrecision } from "../services/lookout-service.js";
import { presentsCredentials } from "../server/plugins/auth.js";
import { optionalAuthHook } from "../server/optional-auth.js";
import { requirePermission } from "../server/require-permission.js";
import { createTextMandate } from "../services/text-mandate-service.js";

export async function mandateRoutes(app: FastifyInstance): Promise<void> {
  // Authenticate only when the caller presented credentials; anonymous
  // reads stay open (mandates are public).
  const optionalAuth = optionalAuthHook(async (
    request: FastifyRequest,
    reply: FastifyReply
  ) => {
    if (presentsCredentials(request)) {
      await app.authenticate(request, reply);
    }
  });

  app.get<{
    Querystring: {
      scope?: MandateScope;
      state?: MandateListState;
      q?: string;
      order?: MandateOrder;
      offset?: number;
      limit?: number;
      detail?: MandateListDetail;
    };
  }>("/", {
    schema: {
      tags: ["mandates"],
      summary:
        "Mandates, a page at a time: every public one, the platform's, or the caller's own; " +
        "narrowed by state and by words in the title or objective",
      description:
        "With no parameters: the mandates open to backing, platform-run first, then largest " +
        "budgets. `scope` is `all` (every mandate that has started), `platform`, or `mine` " +
        "(every mandate the caller funds, from its first draft; needs an account). `state` " +
        "narrows: `live` (the default: at work, or stopped on a spent budget), `active`, " +
        "`paused`, `finished`, `any`, and for the caller's own `needs_you` (a plan awaiting " +
        "approval, or a budget spent). The response carries `total` for the page's query, " +
        "the count in each state for the scope and words, and the count in each scope. " +
        "Each row is compact by default (id, title, the objective's first words, status, budget, " +
        "spent, held, backers, assessments, page_url, label, and for your own funder_url); " +
        "mandates that share a title (a General mandate at each label) differ by label, and only " +
        "mandates at labels the caller reads are listed. detail=full " +
        "gives every field, and get_mandate gives one mandate whole.",
      querystring: {
        type: "object",
        properties: {
          scope: { type: "string", enum: [...MANDATE_SCOPES], default: "all" },
          state: { type: "string", enum: [...MANDATE_LIST_STATES], default: "live" },
          q: { type: "string", maxLength: 200, description: "Words to find in the title or objective." },
          order: {
            type: "string",
            enum: [...MANDATE_ORDERS],
            description:
              "budget (platform-run first, then largest; the default), recent (last changed), " +
              "newest, backers, or needs_you (the default for `mine`).",
          },
          offset: { type: "integer", minimum: 0, default: 0 },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
          detail: {
            type: "string",
            enum: [...MANDATE_LIST_DETAILS],
            default: "compact",
            description:
              "compact (the default): a short row per mandate; full: every field a row has " +
              "(the whole objective, the funder's disclosure, the action mix).",
          },
        },
      },
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const q = request.query;
      if (q.scope === "mine" && !request.auth?.userId) {
        return reply
          .code(401)
          .send({ error: "Your own mandates need an account", code: "UNAUTHORIZED" });
      }
      const page = await listMandatesPage({
        scope: q.scope,
        viewerUserId: request.auth?.userId ?? null,
        state: q.state,
        q: q.q,
        order: q.order,
        offset: q.offset,
        limit: q.limit ?? 50,
        detail: q.detail,
      });
      return reply.send(page);
    },
  });

  app.get<{ Params: { id: string }; Querystring: DetailOptions }>("/:id", {
    schema: {
      tags: ["mandates"],
      summary:
        "One mandate's public dashboard: budget, spend, contributors, plan " +
        "progress, funded assessments, and (when it ingests) the pipeline",
      description:
        "Carries page_url (its page on the site) and, for its funder, funder_url (their page " +
        "for it, with its Grantmaker). By default a summary: the plan's items a page at a time, " +
        "each with who added it and when (added_by, added_at), plan_item_counts for the whole " +
        "plan, every other list cut to list_limit, and `collections` giving each list's whole " +
        "length; detail=full for everything. spent_owls, held_owls and budget_owls are counted " +
        "as get_grant and get_mandate_allocation count them.",
      params: {
        type: "object",
        properties: { id: { type: "string", format: "uuid" } },
      },
      querystring: {
        type: "object",
        properties: DETAIL_QUERY_PROPERTIES,
      },
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      const mandate = await getPublicMandate(
        request.params.id,
        request.auth?.userId ?? null
      );
      if (!mandate) {
        return reply
          .code(404)
          .send({ error: "Mandate not found", code: "NOT_FOUND" });
      }
      // The Prizes section (docs/mathematics.md §8.3): the mandate's prize
      // numbers (escrow, held in open bounties, paid, the review reserve,
      // headroom), bounties posted, prizes paid, the bounty table, and the
      // house solver's attempts under this mandate. A bounty holds against
      // this mandate's own escrow; a failure in either must not hide the
      // page.
      const [prizes, attempts] = await Promise.all([
        mandatePrizesBlock(request.params.id).catch(() => null),
        listMandateAttempts(request.params.id).catch(() => []),
      ]);
      return reply.send({
        mandate: shapeMandateDetail({ ...mandate, prizes, attempts }, request.query),
      });
    },
  });

  app.get<{
    Params: { id: string };
    Querystring: { kind: MandateWorkKind; node?: JudgedNodeKind; order?: "recent" | "importance"; offset?: number; limit?: number };
  }>("/:id/work", {
    schema: {
      tags: ["mandates"],
      summary: "One kind of the work a mandate has completed, a page at a time",
      description:
        "`kind` is assessments, sources, requests, research or proposals; " +
        "`total` is how many there are of it in all. An assessment row is a " +
        "node the mandate has had judged (a claim, a question or a " +
        "quantity), with its latest judgment under this mandate and how " +
        "many passes the mandate paid for on it; `node` narrows to one kind " +
        "of node and `order` is recent (the default) or importance (the " +
        "node's). The counts of every kind are on get_mandate, as " +
        "`work_counts`.",
      params: {
        type: "object",
        properties: { id: { type: "string", format: "uuid" } },
      },
      querystring: {
        type: "object",
        properties: {
          kind: { type: "string", enum: [...MANDATE_WORK_KINDS] },
          node: {
            type: "string",
            enum: [...JUDGED_NODE_KINDS],
            description: "For assessments: only nodes of this kind.",
          },
          order: {
            type: "string",
            enum: ["recent", "importance"],
            default: "recent",
            description: "For assessments: newest judgment first, or the node's importance.",
          },
          offset: { type: "integer", minimum: 0, default: 0 },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        },
        required: ["kind"],
      },
    },
    preHandler: [optionalAuth],
    handler: async (request, reply) => {
      // The same visibility as the mandate itself: public once live, and its
      // funder's before that.
      const mandate = await readableMandateRef(request.params.id, request.auth?.userId ?? null);
      if (!mandate) {
        return reply.code(404).send({ error: "Mandate not found", code: "NOT_FOUND" });
      }
      const page = await listMandateWork(mandate, {
        kind: request.query.kind,
        node: request.query.node,
        order: request.query.order,
        offset: request.query.offset,
        limit: request.query.limit,
      });
      return reply.send(page);
    },
  });

  app.get<{ Params: { id: string }; Querystring: { offset?: number; limit?: number } }>(
    "/:id/updates",
    {
      schema: {
        tags: ["mandates"],
        summary: "A mandate's Grantmaker's updates, newest first",
        description:
          "The notes its Grantmaker leaves on the mandate's public record at " +
          "the end of each sitting. The mandate keeps its latest hundred; a " +
          "mandate whose notes predate the kept list has its latest alone.",
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
        },
        querystring: {
          type: "object",
          properties: {
            offset: { type: "integer", minimum: 0, default: 0 },
            limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
          },
        },
      },
      preHandler: [optionalAuth],
      handler: async (request, reply) => {
        const mandate = await readableMandateRef(request.params.id, request.auth?.userId ?? null);
        if (!mandate) {
          return reply.code(404).send({ error: "Mandate not found", code: "NOT_FOUND" });
        }
        return reply.send(
          await listMandateUpdates(mandate.id, {
            offset: request.query.offset,
            limit: request.query.limit,
          })
        );
      },
    }
  );

  app.get<{
    Params: { id: string };
    Querystring: { kind?: string; offset?: number; limit?: number };
  }>("/:id/allocation", {
    schema: {
      tags: ["mandates"],
      summary:
        "The mandate's operations: the operating policy its program officers " +
        "carry out, its escrow (spent, held by running work, regranted, " +
        "held for prizes, and the remainder, which add up to the escrow) " +
        "and where its pace stands (as needed or steady, and the Grantmaker's reserve), what it " +
        "commissioned in the last 30 days and how those runs used their " +
        "budgets (paged), its officers' and Grantmaker's recent decisions, " +
        "the petitions it heard, and what its Grantmaker is watching for " +
        "(`watching`: its session, its next scheduled check-in, and the " +
        "subscriptions it and the mandate's inbox hold)",
      params: {
        type: "object",
        properties: { id: { type: "string", format: "uuid" } },
      },
      querystring: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: [
              "assess",
              "reassess",
              "ingest",
              "grant_planning",
              "mandate_review",
              "lookout_run",
              "consistency_sweep",
              "curate",
              "audit",
              "formalize",
              "attempt_proof",
              "prize_review",
              "request",
            ],
          },
          offset: { type: "integer", minimum: 0, default: 0 },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        },
      },
    },
    handler: async (request, reply) => {
      const view = await getMandateAllocationView(request.params.id, {
        kind: request.query.kind,
        offset: request.query.offset,
        limit: request.query.limit,
      });
      if (!view) {
        return reply
          .code(404)
          .send({ error: "Mandate not found", code: "NOT_FOUND" });
      }
      return reply.send({ allocation: view });
    },
  });

  // POST /mandates/text — assess a passage: a mandate on it, funded and
  // started in one call (text-mandate-service.ts). The owls escrow now; its
  // Grantmaker reads the passage, proposes what the graph does not hold and
  // funds passes on what it does. Its own passes share a fifth of the
  // budget; unspent budget refunds when it completes.
  app.post<{ Body: { text: string; budget_owls?: number } }>(
    "/text",
    {
      schema: {
        tags: ["mandates"],
        summary:
          "Assess the claims of a passage: fund and start a public mandate whose Grantmaker reads the passage, " +
          "proposes the claims it finds that the graph does not hold and funds assessments of them, within an owl budget",
        description:
          "The budget (10 owls unless given) escrows from your balance now. The mandate's Grantmaker reads the passage " +
          "whole and decides which of its claims warrant work: it searches the graph for each, proposes those the graph " +
          "does not hold through the Contribution Reviewer, and funds assessment passes, most consequential first. Its " +
          "own passes share a fifth of the budget; the rest pays for the work it funds. The plan runs when drafted, with " +
          "no approval step. The mandate is public, and the passage with it, held in its notes; its funder is shown as " +
          "\"a reader\". Unspent budget refunds when the mandate completes. get_mandate reads it; get_mandate_work lists " +
          "the assessments it paid for and the proposals it made, each with its node; list_mandate_updates gives its " +
          "Grantmaker's updates. The reply's page_url is the mandate's page, which shows the same as the work runs.",
        body: {
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string", minLength: 1, maxLength: 50_000, description: "The passage, at most 50,000 characters" },
            // One call's ceiling against a mistyped amount; see owl.ts (#729).
            budget_owls: {
              type: "number",
              exclusiveMinimum: 0,
              maximum: FUNDING_CALL_MAX_OWLS,
              default: 10,
              description: `The mandate's budget in owls, 10 unless given. ${FUNDING_CALL_MAX_NOTE}`,
            },
          },
        },
      },
      preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
      handler: async (request, reply) => {
        const budgetOwls = request.body.budget_owls ?? 10;
        const result = await createTextMandate({
          userId: request.auth!.userId!,
          text: request.body.text,
          budgetOwls,
        });
        if (!result.ok) {
          return reply
            .code(result.code === "INSUFFICIENT_OWLS" ? 402 : 400)
            .send({ error: result.message, code: result.code });
        }
        return reply.code(201).send({
          mandate_id: result.grantId,
          // The mandate's page: its plan, the work under way and each node it
          // assessed or proposed, with a link to the node's page.
          page_url: `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/mandates/${result.grantId}`,
          budget_owls: budgetOwls,
          grantmaker_share_owls: result.grantmakerShareOwls,
        });
      },
    }
  );

  app.post<{ Params: { id: string }; Body: { owls: number } }>(
    "/:id/contribute",
    {
      schema: {
        tags: ["mandates"],
        summary:
          "Contribute owls to a public mandate (escrowed; unspent budget " +
          "refunds contributors pro rata)",
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          required: ["owls"],
          properties: {
            // One call's ceiling against a mistyped amount; see owl.ts (#729).
            owls: {
              type: "number",
              exclusiveMinimum: 0,
              maximum: FUNDING_CALL_MAX_OWLS,
              description: FUNDING_CALL_MAX_NOTE,
            },
          },
        },
      },
      preHandler: [app.authenticate, app.requireUser, requirePermission("fund")],
      handler: async (request, reply) => {
        const result = await contributeToMandate({
          grantId: request.params.id,
          userId: request.auth!.userId!,
          owls: request.body.owls,
        });
        if (!result.ok) {
          const status =
            result.code === "NOT_FOUND"
              ? 404
              : result.code === "INSUFFICIENT_OWLS"
                ? 402
                : 409;
          return reply
            .code(status)
            .send({ error: result.message, code: result.code });
        }
        // The mandate as get_mandate's summary gives it: a contributor wants
        // to see where it stands, not its whole plan again.
        return reply.send({ mandate: result.mandate ? shapeMandateDetail(result.mandate, {}) : result.mandate });
      },
    }
  );

  // POST /mandates/:id/raise: a funder puts a node in front of the
  // mandate's officers (mandate-inbox-service.ts), in fixed words. It asks
  // and does not command: whether the mandate pays is its officers' call
  // under its operating policy, as with everything else in its inbox.
  app.post<{ Params: { id: string }; Body: { node_id: string } }>("/:id/raise", {
    schema: {
      tags: ["mandates"],
      summary: "As one of a mandate's funders, ask it to pay for a fresh assessment of a node",
      description:
        "Puts the node in front of the mandate's program officers, who decide under its operating policy whether its money pays for a fresh " +
        "assessment. It asks and does not command, and it carries no words of yours: the officers are told that a funder of the mandate asks for a " +
        "fresh assessment of this node, and nothing else. Only an account with money in the mandate may ask. The request and the officers' " +
        "decision are on the mandate's public page. A repeat about a node still waiting is folded into the earlier one.",
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: { type: "object", required: ["node_id"], properties: { node_id: { type: "string", format: "uuid" } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const result = await raiseNodeToMandate({ grantId: request.params.id, userId: request.auth!.userId!, nodeId: request.body.node_id });
      if (!result.ok) {
        return reply.code(result.code === "NOT_FOUND" || result.code === "NODE_NOT_FOUND" ? 404 : result.code === "NOT_A_FUNDER" ? 403 : 409).send({ error: result.message, code: result.code });
      }
      return reply.code(result.folded ? 200 : 201).send({ raised: true, folded: result.folded, in_words: result.in_words });
    },
  });

  // POST /mandates/:id/withdraw — a funder takes back their share of the
  // mandate's uncommitted money (mandate-terms-service.ts): the uncommitted
  // money in proportion to what they still have in it, or less if asked.
  // Any funder may, at any time; it is how one leaves a mandate whose
  // objective has changed (amend_objective) or no longer serves them.
  app.post<{ Params: { id: string }; Body: { owls?: number } }>(
    "/:id/withdraw",
    {
      schema: {
        tags: ["mandates"],
        summary:
          "Withdraw your share of a mandate's uncommitted money back to your " +
          "balance (all of it, or up to `owls`); money already committed to " +
          "running work stays with it",
        params: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
        },
        body: {
          type: "object",
          properties: { owls: { type: "number", exclusiveMinimum: 0 } },
        },
      },
      preHandler: [app.authenticate, app.requireUser],
      handler: async (request, reply) => {
        const { withdrawFromMandate } = await import("../services/mandate-terms-service.js");
        const result = await withdrawFromMandate({
          grantId: request.params.id,
          funder: { userId: request.auth!.userId! },
          owls: request.body?.owls ?? null,
        });
        if (!result.ok) {
          return reply.code(409).send({ error: result.message, code: "NOTHING_TO_WITHDRAW" });
        }
        return reply.send({ withdrawn_owls: result.withdrawnOwls });
      },
    }
  );

  app.get<{ Params: { id: string; lookoutId: string }; Querystring: { limit?: number } }>(
    "/:id/lookouts/:lookoutId",
    {
      schema: {
        tags: ["mandates"],
        summary:
          "One of the mandate's lookouts: brief, cadence, triggers, bounds, " +
          "its workspace, its precision, and its recent flags with what " +
          "became of each",
        params: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            lookoutId: { type: "string", format: "uuid" },
          },
        },
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          },
        },
      },
      handler: async (request, reply) => {
        const lookout = await getLookout(request.params.lookoutId);
        if (!lookout || lookout.grant_id !== request.params.id) {
          return reply.code(404).send({ error: "Lookout not found", code: "NOT_FOUND" });
        }
        const { lookoutBudgetState } = await import("../services/lookout-budget-service.js");
        const [flags, precision] = await Promise.all([
          listLookoutFlags(lookout.id, { limit: request.query.limit ?? 50 }),
          lookoutPrecision(lookout.id),
        ]);
        return reply.send({
          lookout: {
            id: lookout.id,
            mandate_id: lookout.grant_id,
            title: lookout.title,
            brief: lookout.brief,
            status: lookout.status,
            heartbeat_hours: lookout.heartbeat_hours,
            triggers: lookout.triggers ?? [],
            model: lookout.model,
            budget: await lookoutBudgetState(lookout.id).then((b) => ({
              held_owls: b.heldMicroUsd / 1_000_000,
              out_owls: b.outMicroUsd / 1_000_000,
              guidance: lookout.budget_guidance,
            })),
            territory: { claim_ids: lookout.territory_claim_ids ?? [], tag_ids: lookout.territory_tag_ids ?? [] },
            workspace: lookout.workspace,
            last_note: lookout.last_note,
            last_run_at: lookout.last_run_at ? new Date(lookout.last_run_at).toISOString() : null,
            runs: lookout.runs,
            flags: lookout.flags,
            precision,
            created_by: lookout.created_by,
            created_at: new Date(lookout.created_at).toISOString(),
          },
          flags: flags.map((f) => ({
            id: f.id,
            kind: f.kind,
            claim_id: f.claim_id,
            claim_text: f.claim_text,
            url: f.url,
            rationale: f.rationale,
            urgency: f.urgency,
            value_written: f.value_written,
            action_status: f.action_status,
            ran: f.ran,
            moved: f.moved,
            status_at_flag: f.status_at_flag,
            status_now: f.status_now,
            repeats: f.repeats,
            created_at: new Date(f.created_at).toISOString(),
          })),
        });
      },
    }
  );
}
