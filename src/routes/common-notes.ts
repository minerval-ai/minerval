/**
 * Common Notes (docs/common-notes.md): the notes Correspondents propose for
 * Common Notes, and the mandate's manager's decision on each.
 *
 *   GET  /common-notes                 — notes, newest first: held, posted,
 *     not posted, declined; each marked stale where the graph's judgment of
 *     its node has moved since it was proposed
 *   GET  /common-notes/:id             — one note
 *   POST /common-notes/:id/decision    — the mandate's manager posts a held
 *     note to Common Notes, or holds it back with a reason
 *
 * Common Notes is a public site, so only the public graph writes for it: a
 * members-only deployment mounts these routes, as it mounts every public
 * one, but no correspondent there can take Common Notes as its outlet, so
 * it has no notes. Reads are public, as the correspondents and mandates
 * that write them are.
 */
import type { FastifyInstance } from "fastify";
import { rawQuery } from "../db/client.js";
import { requirePermission } from "../server/require-permission.js";
import { isUuid } from "../services/correspondent-service.js";
import {
  COMMON_NOTES_SITE,
  decideCommonNote,
  getCommonNote,
  listCommonNotes,
  staleness,
  type CommonNoteRow,
  type NoteJudgment,
} from "../services/common-notes-service.js";

const idParam = {
  type: "object",
  properties: { id: { type: "string", format: "uuid" } },
  required: ["id"],
} as const;

const STATUSES = ["held", "posted", "not_posted", "declined"] as const;

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** A note as anyone may read it: what it says, on what, and what became of it. */
function notePublic(n: CommonNoteRow, now: NoteJudgment | null | undefined) {
  return {
    id: n.id,
    correspondent_id: n.correspondent_id,
    mandate_id: n.grant_id,
    status: n.status,
    post: { id: n.post_id, url: n.post_url, title: n.post_title },
    passage: n.passage,
    claim_id: n.claim_id,
    stance: n.stance,
    judgment_when_proposed: n.judgment,
    stale: now !== undefined && now !== null,
    judgment_now: now ?? null,
    note: n.note,
    sources: n.sources,
    decided_at: n.decided_at,
    decision_note: n.decision_note,
    outcome: n.outcome,
    posted_at: n.posted_at,
    votes:
      n.status === "posted"
        ? { helpful: n.helpful, somewhat_helpful: n.somewhat_helpful, not_helpful: n.not_helpful, read_at: n.votes_read_at }
        : null,
    created_at: n.created_at,
  };
}

export async function commonNotesRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { status?: string; correspondent_id?: string; limit?: number; offset?: number } }>("/", {
    schema: {
      tags: ["correspondents"],
      summary:
        `Notes Correspondents proposed for Common Notes (${COMMON_NOTES_SITE}), newest first: held for the ` +
        "mandate's manager, posted (with readers' votes), not posted, or declined. A note is marked stale where the " +
        "graph's judgment of its claim has moved since it was proposed",
      querystring: {
        type: "object",
        properties: {
          status: { type: "string", enum: [...STATUSES] },
          correspondent_id: { type: "string", format: "uuid" },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          offset: { type: "integer", minimum: 0 },
        },
      },
    },
    handler: async (request, reply) => {
      const q = request.query;
      const notes = await listCommonNotes({
        status: q.status,
        correspondentId: q.correspondent_id,
        limit: q.limit ?? 50,
        offset: q.offset ?? 0,
      });
      const stale = await staleness(notes);
      return reply.send({ notes: notes.map((n) => notePublic(n, stale.get(n.id))) });
    },
  });

  app.get<{ Params: { id: string } }>("/:id", {
    schema: { tags: ["correspondents"], summary: "One note proposed for Common Notes, and what became of it", params: idParam },
    handler: async (request, reply) => {
      const n = await getCommonNote(request.params.id);
      if (!n) return reply.code(404).send(errorBody("NOT_FOUND", "Note not found"));
      const stale = await staleness([n]);
      return reply.send(notePublic(n, stale.get(n.id)));
    },
  });

  app.post<{ Params: { id: string }; Body: { decision: "post" | "decline"; reason?: string } }>("/:id/decision", {
    schema: {
      tags: ["correspondents"],
      summary:
        "Post a held note to Common Notes, under Minerval's name, or hold it back with a reason the correspondent " +
        "reads. The mandate's manager only. A posted note cannot be changed or withdrawn",
      params: idParam,
      body: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["post", "decline"] },
          reason: { type: "string", maxLength: 2000 },
        },
        required: ["decision"],
      },
    },
    preHandler: [app.authenticate, app.requireUser, requirePermission("direct")],
    handler: async (request, reply) => {
      const n = isUuid(request.params.id) ? await getCommonNote(request.params.id) : null;
      if (!n) return reply.code(404).send(errorBody("NOT_FOUND", "Note not found"));
      const [g] = await rawQuery<{ funder_user_id: string }>(`SELECT funder_user_id FROM grants WHERE id = $1`, [n.grant_id]);
      // A note goes up under the graph's name on the mandate's behalf, so
      // letting it through is the mandate's manager's to do.
      if (!g || g.funder_user_id !== request.auth!.userId) {
        return reply.code(403).send(errorBody("NOT_MANAGER", "Only the mandate's manager can decide its notes"));
      }
      const res = await decideCommonNote({
        id: n.id,
        accountId: request.auth!.userId,
        decision: request.body.decision,
        reason: request.body.reason ?? null,
      });
      if (!res.ok) return reply.code(res.status ?? 400).send(errorBody(res.code, res.problem));
      const stale = await staleness([res.note]);
      return reply.send(notePublic(res.note, stale.get(res.note.id)));
    },
  });
}
