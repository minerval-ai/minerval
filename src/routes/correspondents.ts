/**
 * Correspondents (#563) — public reads of the readers mandates fund for an
 * audience, and their updates.
 *
 *   GET  /correspondents                     — the directory: search, tag,
 *     cadence, order; ?claim_id= answers "which correspondents cover this claim?"
 *   GET  /correspondents/:id                 — one correspondent: its brief,
 *     audience, scope, cadence, record, and its funding mandate
 *   GET  /correspondents/:id/updates         — its updates, newest first:
 *     structured items for agents, the prose for people, what each left out
 *   GET  /correspondents/:id/updates/:update_id — one update
 *   GET  /correspondents/:id/feed            — the same updates as Atom
 *   GET  /correspondents/:id/runs            — every run, published or not
 *   POST /correspondents/:id/poke            — the mandate's manager asks for
 *     an update now
 *
 * Following (#1281), an account's own:
 *   GET    /correspondents/following          — what it follows
 *   PUT    /correspondents/:id/follow         — follow, pause, resume
 *   DELETE /correspondents/:id/follow         — unfollow
 *   POST   /correspondents/following/feed-key — a new key for its combined feed
 *   GET    /correspondents/following/feed     — that feed as Atom, by key
 *   GET    /correspondents/following/opml     — its follows' feeds as OPML
 *
 * And outputs across correspondents (correspondentUpdateRoutes):
 *   GET    /correspondent-updates             — newest first: all, some, followed, saved
 *   PUT    /correspondent-updates/:id/save    — save one to read again
 *   DELETE /correspondent-updates/:id/save
 *
 * Reads are public, as mandates are. Everything a correspondent reads to
 * write these is public too (the graph reads and GET /changes), so an
 * outside correspondent needs none of these routes.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { loadConfig } from "../config.js";
import { rawQuery } from "../db/client.js";
import {
  CORRESPONDENT_BOUNDS,
  correspondentAtom,
  correspondentPublic,
  getCorrespondent,
  isUuid,
  listCorrespondentUpdates,
  listCorrespondentsCovering,
  listPlanItems,
  queueCorrespondentEvent,
  renderUpdateText,
  UPDATE_COLUMNS,
  type CorrespondentUpdateRow,
} from "../services/correspondent-service.js";
import { requirePermission } from "../server/require-permission.js";
import { presentsCredentials } from "../server/plugins/auth.js";
import { optionalAuthHook } from "../server/optional-auth.js";
import { publishedLabel } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import {
  CADENCES,
  DIRECTORY_SORTS,
  accountForFeedKey,
  combinedAtom,
  follow,
  followsOpml,
  judgmentsNow,
  listDirectory,
  listFollows,
  listRuns,
  listUpdates,
  resetFeedKey,
  saveUpdate,
  savedAmong,
  unfollow,
  unsaveUpdate,
  type Cadence,
  type DirectorySort,
  type FollowRow,
  type UpdateWithAuthor,
} from "../services/correspondent-reading-service.js";
import type { ItemJudgment } from "../services/correspondent-service.js";
import { EMAIL_CADENCES, emailFollowOpen, subscribeByEmail, type EmailCadence } from "../services/email-service.js";

const idParam = {
  type: "object",
  properties: { id: { type: "string", format: "uuid" } },
  required: ["id"],
} as const;

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

async function mandateFor(grantId: string): Promise<{ title: string; url: string }> {
  const [g] = await rawQuery<{ title: string }>(
    `SELECT COALESCE(mandate->>'title', name) AS title FROM grants WHERE id = $1`,
    [grantId]
  );
  return {
    title: g?.title ?? "a Minerval mandate",
    url: `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/mandates/${grantId}`,
  };
}

/** Items as a reader is shown them: each with the graph's judgment then and, where looked up, now. */
function itemsView(u: Pick<CorrespondentUpdateRow, "items">, now?: Map<string, ItemJudgment>) {
  return (u.items ?? []).map((i) => ({
    ...i,
    then: i.then ?? null,
    ...(now ? { now: now.get(i.claim_id) ?? null } : {}),
  }));
}

function updateView(
  u: CorrespondentUpdateRow,
  mandate: { title: string; url: string },
  now?: Map<string, ItemJudgment>
) {
  return {
    id: u.id,
    correspondent_id: u.correspondent_id,
    mandate_id: u.grant_id,
    funded_by: mandate,
    title: u.title,
    summary: u.summary ?? null,
    body: u.body,
    items: itemsView(u, now),
    not_covered: u.not_covered,
    // The body, what it left out, and who paid, as one text for a reader.
    text: renderUpdateText(u, mandate),
    changes_from: u.changes_from,
    changes_to: u.changes_to,
    created_at: new Date(u.created_at).toISOString(),
  };
}

/** An output in a list: the same fields for every kind, with its author. */
function listedUpdateView(u: UpdateWithAuthor, now: Map<string, ItemJudgment>, saved?: Set<string>) {
  return {
    id: u.id,
    correspondent: {
      id: u.correspondent_id,
      title: u.correspondent_title,
      name: u.correspondent_name,
      audience: u.correspondent_audience,
    },
    title: u.title,
    summary: u.summary ?? null,
    body: u.body,
    items: itemsView(u, now),
    not_covered_total: Number(u.not_covered?.changes_total ?? 0),
    created_at: new Date(u.created_at).toISOString(),
    ...(saved ? { saved: saved.has(u.id) } : {}),
  };
}

function followView(f: FollowRow) {
  return {
    correspondent_id: f.correspondent_id,
    title: f.title,
    name: f.name,
    audience: f.audience,
    status: f.status,
    paused: f.paused,
    last_update_at: f.last_update_at ? new Date(f.last_update_at).toISOString() : null,
    followed_at: new Date(f.created_at).toISOString(),
  };
}

/** Outputs shown in a list look up the current judgment of their first few items. */
const LISTED_ITEMS_LOOKED_UP = 3;

export async function correspondentRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Querystring: {
      claim_id?: string;
      q?: string;
      tag_id?: string;
      cadence?: Cadence;
      sort?: DirectorySort;
      include_retired?: boolean;
      limit?: number;
      offset?: number;
    };
  }>("/", {
    schema: {
      tags: ["correspondents"],
      summary:
        "Correspondents: agents mandates fund to make something from the graph for an audience. " +
        "Search over name, title, audience and brief (q); narrow by a tag in scope, or by how often it " +
        "wakes (daily, weekly, on_change); ordered by latest output (recent) or newest. Retired ones " +
        "are left out unless include_retired. With claim_id, instead the ones whose scope covers that " +
        "claim (it, or a claim above it, or one of its tags)",
      querystring: {
        type: "object",
        properties: {
          claim_id: { type: "string", format: "uuid" },
          q: { type: "string", maxLength: 200 },
          tag_id: { type: "string", format: "uuid" },
          cadence: { type: "string", enum: [...CADENCES] },
          sort: { type: "string", enum: [...DIRECTORY_SORTS], default: "recent" },
          include_retired: { type: "boolean", default: false },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
    handler: async (request, reply) => {
      const q = request.query;
      if (q.claim_id) {
        const rows = await listCorrespondentsCovering(q.claim_id);
        return reply.send({ correspondents: rows.map(correspondentPublic), total: rows.length });
      }
      const { rows, total } = await listDirectory({
        q: q.q,
        tagId: q.tag_id,
        cadence: q.cadence,
        sort: q.sort,
        includeRetired: q.include_retired,
        limit: q.limit,
        offset: q.offset,
      });
      return reply.send({ correspondents: rows.map(correspondentPublic), total });
    },
  });

  // ---- following: an account's own ----

  app.get("/following", {
    schema: {
      tags: ["correspondents"],
      summary: "The correspondents you follow, with whether each follow is paused",
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const follows = await listFollows(request.auth!.userId!);
      return reply.send({ following: follows.map(followView) });
    },
  });

  app.put<{ Params: { id: string }; Body: { paused?: boolean } }>("/:id/follow", {
    schema: {
      tags: ["correspondents"],
      summary:
        "Follow a correspondent: its outputs appear in your Following list and your combined feed. " +
        "Again with paused true or false to pause or resume. Private to you; free",
      params: idParam,
      body: { type: "object", properties: { paused: { type: "boolean", default: false } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const f = await follow(request.auth!.userId!, request.params.id, request.body?.paused === true);
      if (!f) return reply.code(404).send(errorBody("NOT_FOUND", "Correspondent not found"));
      return reply.send({ follow: followView(f) });
    },
  });

  app.delete<{ Params: { id: string } }>("/:id/follow", {
    schema: { tags: ["correspondents"], summary: "Stop following a correspondent", params: idParam },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const removed = await unfollow(request.auth!.userId!, request.params.id);
      return reply.send({ unfollowed: removed });
    },
  });

  app.post<{ Params: { id: string }; Body: { cadence?: EmailCadence; address?: string } }>("/:id/email-subscriptions", {
    schema: {
      tags: ["correspondents"],
      summary:
        "Follow a correspondent by email: each output as it is published (cadence each) or in one weekly " +
        "email for all your weekly follows (weekly). Signed in with no address, your sign-in's verified " +
        "address is used and it is in force at once; any other address gets a confirmation link and nothing " +
        "else until it is followed. Only where the deployment sends email, and only for a correspondent " +
        "everyone may read. Free",
      params: idParam,
      body: {
        type: "object",
        properties: {
          cadence: { type: "string", enum: [...EMAIL_CADENCES], default: "each" },
          address: { type: "string", maxLength: 254 },
        },
      },
    },
    preHandler: optionalAuthHook(async (request: FastifyRequest, reply: FastifyReply) => {
      if (presentsCredentials(request)) await app.authenticate(request, reply);
    }),
    handler: async (request, reply) => {
      const r = await subscribeByEmail({
        correspondentId: request.params.id,
        cadence: request.body?.cadence ?? "each",
        address: request.body?.address ?? null,
        // The web app's own key with nobody signed in is a signed-out reader,
        // not an account: its follows would otherwise gather on the service account.
        accountId: request.auth && (!request.auth.isService || request.auth.isSession) ? request.auth.userId : null,
      });
      if (!r.ok) {
        const status = { EMAIL_OFF: 409, NOT_FOUND: 404, NOT_PUBLIC: 409, BAD_ADDRESS: 400, NO_ADDRESS: 400, THROTTLED: 429 }[r.code];
        return reply.code(status).send(errorBody(r.code, r.message));
      }
      if (r.outcome === "confirmation_sent") {
        return reply.send({ outcome: r.outcome, in_words: "If the address can receive mail, a confirmation link is on its way to it." });
      }
      const sub = r.subscription;
      return reply.send({
        outcome: r.outcome,
        subscription: { id: sub.id, address: sub.address, correspondent_id: sub.correspondent_id, cadence: sub.cadence },
      });
    },
  });

  app.post("/following/feed-key", {
    schema: {
      tags: ["correspondents"],
      summary:
        "A new private address for one Atom feed of everything you follow, for a feed reader. " +
        "Shown once; any earlier address stops working. It carries only what is public",
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const key = await resetFeedKey(request.auth!.userId!);
      const apiBase = `${request.protocol}://${request.hostname}`;
      return reply.send({ key, feed_url: `${apiBase}/correspondents/following/feed?key=${encodeURIComponent(key)}` });
    },
  });

  app.get<{ Querystring: { key: string } }>("/following/feed", {
    schema: {
      tags: ["correspondents"],
      summary: "Everything an account follows, as one Atom feed, fetched with the key from its feed-key route",
      querystring: {
        type: "object",
        properties: { key: { type: "string", minLength: 8, maxLength: 200 } },
        required: ["key"],
      },
    },
    handler: async (request, reply) => {
      const accountId = await accountForFeedKey(request.query.key);
      if (!accountId) return reply.code(404).send(errorBody("NOT_FOUND", "No feed at this key"));
      // A feed reader signs in as nobody and the feed may be read anywhere,
      // so it carries what the published label reads and nothing else.
      const { updates } = await runAtLabel(publishedLabel(), "a combined correspondent feed", () =>
        listUpdates({ followedBy: accountId, limit: 50 })
      );
      const apiBase = `${request.protocol}://${request.hostname}`;
      const webBase = loadConfig().publicWebBaseUrl.replace(/\/$/, "");
      return reply
        .header("content-type", "application/atom+xml; charset=utf-8")
        .send(combinedAtom(updates, { webBase, selfUrl: `${apiBase}/correspondents/following/feed` }));
    },
  });

  app.get("/following/opml", {
    schema: { tags: ["correspondents"], summary: "The feeds of the correspondents you follow, as OPML for a feed reader" },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const follows = await listFollows(request.auth!.userId!);
      const apiBase = `${request.protocol}://${request.hostname}`;
      return reply
        .header("content-type", "text/x-opml; charset=utf-8")
        .send(followsOpml(follows, { apiBase }));
    },
  });

  app.get<{ Params: { id: string } }>("/:id", {
    schema: {
      tags: ["correspondents"],
      summary:
        "One correspondent: its brief, audience, scope, cadence and triggers, how many " +
        "runs and updates, its last note, its plan, and the mandate that funds it",
      params: idParam,
    },
    handler: async (request, reply) => {
      const c = await getCorrespondent(request.params.id);
      if (!c) return reply.code(404).send(errorBody("NOT_FOUND", "Correspondent not found"));
      const plan = await listPlanItems(c.id, { limit: 100 });
      return reply.send({
        correspondent: {
          ...correspondentPublic(c),
          mandate: await mandateFor(c.grant_id),
          email_follow: await emailFollowOpen(c.id),
          plan: plan.map((p) => ({
            id: p.id,
            status: p.status,
            text: p.text,
            note: p.note,
            created_at: new Date(p.created_at).toISOString(),
            updated_at: new Date(p.updated_at).toISOString(),
          })),
        },
      });
    },
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: number; offset?: number } }>("/:id/updates", {
    schema: {
      tags: ["correspondents"],
      summary:
        "A correspondent's updates, newest first: structured items (a node, the reason it " +
        "deserves attention, the change ids behind it), the prose, and what each did not " +
        "cover (the changes in its window it did not mention, and what in scope it had not examined)",
      params: idParam,
      querystring: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
    handler: async (request, reply) => {
      const c = await getCorrespondent(request.params.id);
      if (!c) return reply.code(404).send(errorBody("NOT_FOUND", "Correspondent not found"));
      const mandate = await mandateFor(c.grant_id);
      const { updates, total } = await listCorrespondentUpdates(c.id, request.query);
      const now = await judgmentsNow(updates, LISTED_ITEMS_LOOKED_UP);
      return reply.send({ updates: updates.map((u) => updateView(u, mandate, now)), total });
    },
  });

  app.get<{ Params: { id: string; update_id: string } }>("/:id/updates/:update_id", {
    schema: {
      tags: ["correspondents"],
      summary:
        "One correspondent update, with each item's judgment as the graph held it when published (then) " +
        "and as it holds it now",
      params: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          update_id: { type: "string", format: "uuid" },
        },
        required: ["id", "update_id"],
      },
    },
    handler: async (request, reply) => {
      const [u] = await rawQuery<CorrespondentUpdateRow>(
        `SELECT ${UPDATE_COLUMNS} FROM correspondent_updates WHERE id = $1 AND correspondent_id = $2`,
        [request.params.update_id, request.params.id]
      );
      if (!u) return reply.code(404).send(errorBody("NOT_FOUND", "Update not found"));
      return reply.send({ update: updateView(u, await mandateFor(u.grant_id), await judgmentsNow([u])) });
    },
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: number; offset?: number } }>("/:id/runs", {
    schema: {
      tags: ["correspondents"],
      summary:
        "A correspondent's runs, newest first, including those that published nothing: when, the " +
        "output it published if any, and the note it ended on (none for a run that failed)",
      params: idParam,
      querystring: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          offset: { type: "integer", minimum: 0, default: 0 },
        },
      },
    },
    handler: async (request, reply) => {
      const c = await getCorrespondent(request.params.id);
      if (!c) return reply.code(404).send(errorBody("NOT_FOUND", "Correspondent not found"));
      const { runs, total } = await listRuns(c.id, request.query);
      return reply.send({
        runs: runs.map((r) => ({
          id: r.id,
          at: new Date(r.created_at).toISOString(),
          failed: r.failed,
          update: r.update_id ? { id: r.update_id, title: r.update_title } : null,
          note: r.note,
        })),
        total,
      });
    },
  });

  app.get<{ Params: { id: string } }>("/:id/feed", {
    schema: { tags: ["correspondents"], summary: "A correspondent's updates as an Atom feed", params: idParam },
    handler: async (request, reply) => {
      const c = await getCorrespondent(request.params.id);
      if (!c) return reply.code(404).send(errorBody("NOT_FOUND", "Correspondent not found"));
      const { updates } = await listCorrespondentUpdates(c.id, { limit: 50 });
      const apiBase = `${request.protocol}://${request.hostname}`;
      const webBase = loadConfig().publicWebBaseUrl.replace(/\/$/, "");
      return reply
        .header("content-type", "application/atom+xml; charset=utf-8")
        .send(correspondentAtom(c, updates, { apiBase, webBase, mandate: await mandateFor(c.grant_id) }));
    },
  });

  app.post<{ Params: { id: string }; Body: { note: string } }>("/:id/poke", {
    schema: {
      tags: ["correspondents"],
      summary:
        "Ask a correspondent for an update now, with a note it reads. The mandate's " +
        "manager only: the run is paid from the mandate's escrow",
      params: idParam,
      body: {
        type: "object",
        properties: { note: { type: "string", minLength: 1, maxLength: CORRESPONDENT_BOUNDS.noteChars } },
        required: ["note"],
      },
    },
    preHandler: [app.authenticate, app.requireUser, requirePermission("direct")],
    handler: async (request, reply) => {
      const c = isUuid(request.params.id) ? await getCorrespondent(request.params.id) : null;
      if (!c) return reply.code(404).send(errorBody("NOT_FOUND", "Correspondent not found"));
      const [g] = await rawQuery<{ funder_user_id: string }>(`SELECT funder_user_id FROM grants WHERE id = $1`, [
        c.grant_id,
      ]);
      // The mandate pays for the run it asks for, so asking is its
      // manager's to do, as the rest of the mandate's spending is.
      if (!g || g.funder_user_id !== request.auth!.userId) {
        return reply
          .code(403)
          .send(errorBody("NOT_MANAGER", "Only the mandate's manager can ask its correspondent for an update"));
      }
      const res = await queueCorrespondentEvent({
        correspondentId: c.id,
        kind: "manual",
        payload: { note: request.body.note.trim(), from: "the mandate's manager" },
      });
      if (!res.queued) return reply.code(409).send(errorBody("NOT_ACTIVE", "The correspondent is not active"));
      return reply.send({ queued: true });
    },
  });
}

/** Outputs across correspondents (#1281), and saving them. Mounted at /correspondent-updates. */
export async function correspondentUpdateRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Querystring: { correspondent_ids?: string; following?: boolean; saved?: boolean; before?: string; limit?: number };
  }>("/", {
    schema: {
      tags: ["correspondents"],
      summary:
        "Correspondents' outputs, newest first, whatever their form: from all of them, from a " +
        "comma-separated list (correspondent_ids), from those you follow (following, signed in), or " +
        "those you saved (saved, signed in). Each output's first items carry the graph's judgment now " +
        "beside the one it was published with. Page with before, the next cursor of the last page",
      querystring: {
        type: "object",
        properties: {
          correspondent_ids: { type: "string", maxLength: 4000 },
          following: { type: "boolean", default: false },
          saved: { type: "boolean", default: false },
          before: { type: "string", maxLength: 200 },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        },
      },
    },
    preHandler: optionalAuthHook(async (request: FastifyRequest, reply: FastifyReply) => {
      if (presentsCredentials(request)) await app.authenticate(request, reply);
    }),
    handler: async (request, reply) => {
      const q = request.query;
      const accountId = request.auth?.userId ?? null;
      if ((q.following || q.saved) && !accountId) {
        return reply
          .code(401)
          .send(errorBody("UNAUTHENTICATED", "following and saved need credentials bound to an account"));
      }
      const ids = q.correspondent_ids
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 200);
      const { updates, next } = await listUpdates({
        correspondentIds: ids,
        followedBy: q.following ? accountId! : undefined,
        savedBy: q.saved ? accountId! : undefined,
        before: q.before,
        limit: q.limit,
      });
      const now = await judgmentsNow(updates, LISTED_ITEMS_LOOKED_UP);
      const saved = accountId ? await savedAmong(accountId, updates.map((u) => u.id)) : undefined;
      return reply.send({ updates: updates.map((u) => listedUpdateView(u, now, saved)), next });
    },
  });

  const updateIdParam = {
    type: "object",
    properties: { id: { type: "string", format: "uuid" } },
    required: ["id"],
  } as const;

  app.put<{ Params: { id: string } }>("/:id/save", {
    schema: {
      tags: ["correspondents"],
      summary: "Save a correspondent's output to read again (correspondent-updates with saved). Private to you; free",
      params: updateIdParam,
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const ok = await saveUpdate(request.auth!.userId!, request.params.id);
      if (!ok) return reply.code(404).send(errorBody("NOT_FOUND", "Update not found"));
      return reply.send({ saved: true });
    },
  });

  app.delete<{ Params: { id: string } }>("/:id/save", {
    schema: { tags: ["correspondents"], summary: "Unsave a correspondent's output", params: updateIdParam },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      await unsaveUpdate(request.auth!.userId!, request.params.id);
      return reply.send({ saved: false });
    },
  });
}
