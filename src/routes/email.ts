/**
 * Email for correspondents' readers (docs/allocation.md, "Email"): an
 * account's own subscriptions, the links in every email (confirm,
 * unsubscribe), and the endpoint SNS reports SES's bounces and complaints
 * to. Subscribing is POST /correspondents/:id/email-subscriptions.
 */
import type { FastifyInstance } from "fastify";
import {
  changeMySubscription,
  confirmSubscription,
  EMAIL_CADENCES,
  listMySubscriptions,
  unsubscribeByToken,
  type EmailCadence,
} from "../services/email-service.js";
import { handleSnsMessage, type SnsMessage } from "../services/email-feedback-service.js";

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

const tokenParam = {
  type: "object",
  required: ["token"],
  properties: { token: { type: "string", minLength: 8, maxLength: 200 } },
};
const idParam = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } };

function correspondentName(c: { title: string; name: string | null }): string {
  return c.name?.trim() || c.title;
}

export async function emailRoutes(app: FastifyInstance): Promise<void> {
  app.get("/subscriptions", {
    schema: {
      tags: ["email"],
      summary: "The correspondents you follow by email, by your account or your sign-in's verified address, with each one's cadence",
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const subs = await listMySubscriptions(request.auth!.userId!);
      return reply.send({
        subscriptions: subs.map((s) => ({
          id: s.id,
          address: s.address,
          correspondent_id: s.correspondent_id,
          title: s.title,
          name: s.name,
          cadence: s.cadence,
          confirmed: s.confirmed,
          created_at: new Date(s.created_at).toISOString(),
        })),
      });
    },
  });

  app.patch<{ Params: { id: string }; Body: { cadence: EmailCadence } }>("/subscriptions/:id", {
    schema: {
      tags: ["email"],
      summary: "Change how often one of your email follows sends: each output, or the weekly email",
      params: idParam,
      body: { type: "object", required: ["cadence"], properties: { cadence: { type: "string", enum: [...EMAIL_CADENCES] } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const ok = await changeMySubscription(request.auth!.userId!, request.params.id, { cadence: request.body.cadence });
      if (!ok) return reply.code(404).send(errorBody("NOT_FOUND", "Subscription not found"));
      return reply.send({ cadence: request.body.cadence });
    },
  });

  app.delete<{ Params: { id: string } }>("/subscriptions/:id", {
    schema: { tags: ["email"], summary: "Stop one of your email follows", params: idParam },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const ok = await changeMySubscription(request.auth!.userId!, request.params.id, { unsubscribe: true });
      if (!ok) return reply.code(404).send(errorBody("NOT_FOUND", "Subscription not found"));
      return reply.send({ unsubscribed: true });
    },
  });

  app.post<{ Params: { token: string } }>("/confirm/:token", {
    schema: {
      tags: ["email"],
      summary: "Confirm an email follow by the token in its confirmation link (the link's page posts here)",
      params: tokenParam,
    },
    handler: async (request, reply) => {
      const r = await confirmSubscription(request.params.token);
      if (!r.ok) return reply.code(404).send(errorBody("NOT_FOUND", "That link has expired or was already used."));
      return reply.send({
        confirmed: true,
        cadence: r.cadence,
        correspondent: { id: r.correspondent.id, name: correspondentName(r.correspondent) },
      });
    },
  });

  app.post<{ Params: { token: string }; Querystring: { scope?: "one" | "weekly" } }>("/unsubscribe/:token", {
    schema: {
      tags: ["email"],
      summary:
        "End an email follow by the token in an email's unsubscribe link, or with scope=weekly every weekly " +
        "follow of its address (the weekly email's link). Also the one-click address mail readers post to " +
        "(List-Unsubscribe-Post). Works again on one already ended",
      params: tokenParam,
      querystring: { type: "object", properties: { scope: { type: "string", enum: ["one", "weekly"] } } },
    },
    handler: async (request, reply) => {
      const r = await unsubscribeByToken(request.params.token, request.query.scope ?? "one");
      if (!r.ok) return reply.code(404).send(errorBody("NOT_FOUND", "No subscription has that link."));
      return reply.send({ unsubscribed: true, correspondent: { id: r.correspondent.id, name: correspondentName(r.correspondent) } });
    },
  });

  // SNS posts JSON as text/plain; it is parsed here and in no other scope.
  await app.register(async (scope) => {
    scope.addContentTypeParser("text/plain", { parseAs: "string" }, (_req, body, done) => {
      try {
        done(null, JSON.parse(body as string));
      } catch (err) {
        done(err as Error, undefined);
      }
    });
    scope.post<{ Body: SnsMessage }>("/sns", {
      schema: {
        tags: ["email"],
        summary: "Where SNS reports SES's bounces and complaints (signature-verified); not for accounts",
      },
      handler: async (request, reply) => {
        const r = await handleSnsMessage(request.body);
        if (r.outcome === "refused") return reply.code(403).send(errorBody("REFUSED", "Not a verified message from the configured topic."));
        return reply.send(r);
      },
    });
  });
}
