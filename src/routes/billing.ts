/**
 * Billing routes: buying owls with Stripe Checkout.
 *
 *   GET  /billing/packs    — the purchasable owl packs (public: prices are
 *     legible before sign-in, §V.3).
 *   POST /billing/checkout — dashboard-only (requireSession, like key
 *     minting): start a Checkout Session for an owl pack and return the
 *     Stripe-hosted payment URL. A leaked consumer key can read balances but
 *     never initiate payment flows.
 *   POST /billing/webhook  — Stripe's server-to-server callback. Unauthenti-
 *     cated by design; trust comes from the signature check against
 *     STRIPE_WEBHOOK_SECRET over the RAW request body. Credits the ledger
 *     idempotently (unique idempotency key per checkout session), so
 *     Stripe's retries and duplicate success events are safe.
 *   GET  /billing/ledger   — the acting user's owl history.
 *
 * The webhook credits the pack's FACE value (owls × owl price), not the
 * discounted cash amount — the bulk discount is cheaper cash for the same
 * owls, not fewer owls.
 *
 * Invoices/receipts stay on Stripe-hosted surfaces (Checkout emails a receipt
 * when configured) — deliberately no invoice code here.
 *
 * A deployment that creates its own owls (OWLS=created; routes/owls.ts)
 * sells none: the packs, the checkout and the webhook are not mounted
 * there, so neither they nor the tools generated from them exist. The
 * ledger is an account's own history and stays.
 */
import type { FastifyInstance } from "fastify";
import type Stripe from "stripe";
import { stripeConfigured } from "../services/billing-service.js";
import {
  createOwlPackCheckoutSession,
  verifyWebhookEvent,
} from "../services/stripe-service.js";
import {
  listOwlLedger,
  recordOwlEntry,
  OWL_REASONS,
} from "../services/owl-ledger-service.js";
import { getOwlPack, owlPacks, owlsCreatedHere, owlsToMicroUsd } from "../services/owl.js";
import { getContributorById } from "../services/contributor-service.js";
import { rawQuery } from "../db/client.js";

/** Credit a paid Checkout Session to its buyer's ledger. Idempotent. */
async function creditCheckoutSession(
  app: FastifyInstance,
  event: Stripe.Event,
  session: Stripe.Checkout.Session
): Promise<void> {
  // Two success events can describe one purchase (card payments complete
  // synchronously; delayed methods complete later) — both funnel here and
  // the idempotency key makes the second a no-op.
  if (session.payment_status !== "paid") return;
  const userId = session.metadata?.user_id ?? session.client_reference_id;
  if (!userId) {
    app.log.error(
      { sessionId: session.id },
      "stripe checkout session has no user attribution; not crediting"
    );
    return;
  }
  const owls = Number(session.metadata?.owls ?? 0);
  if (!Number.isFinite(owls) || owls <= 0) {
    app.log.error(
      { sessionId: session.id },
      "stripe checkout session has no owl count in metadata; not crediting"
    );
    return;
  }
  const credited = await recordOwlEntry({
    userId,
    amountMicroUsd: owlsToMicroUsd(owls),
    reason: OWL_REASONS.purchase,
    idempotencyKey: `stripe:${session.id}`,
    stripeEventId: event.id,
  });
  app.log.info(
    { userId, sessionId: session.id, owls, credited },
    credited ? "credited owl purchase" : "duplicate stripe delivery ignored"
  );
}

export async function billingRoutes(app: FastifyInstance): Promise<void> {
  // The routes that sell owls are mounted only where owls are sold. They
  // keep their places in the file, so the public graph registers its
  // routes in the order it always has.
  const sold = !owlsCreatedHere();

  // GET /billing/packs — what owls cost here. Public.
  if (sold) app.get("/packs", {
    schema: {
      tags: ["billing"],
      summary: "List purchasable owl packs (with bulk discounts)",
    },
    handler: async (_request, reply) => {
      return reply.send({
        credits_enabled: stripeConfigured(),
        packs: owlPacks().map((p) => ({
          id: p.id,
          owls: p.owls,
          name: p.name,
          price_cents: p.priceCents,
          discount_percent: p.discountPercent,
        })),
      });
    },
  });

  // POST /billing/checkout — returns the Stripe-hosted payment page URL.
  if (sold) app.post("/checkout", {
    schema: {
      tags: ["billing"],
      summary: "Start a Stripe Checkout session for an owl pack",
      body: {
        type: "object",
        required: ["pack_id"],
        properties: {
          pack_id: { type: "string", minLength: 1 },
          return_to: {
            type: "string",
            maxLength: 300,
            description: "A path on the site to return to after a successful purchase",
          },
        },
      },
    },
    preHandler: [app.authenticate, app.requireSession, app.requireUser],
    handler: async (request, reply) => {
      if (!stripeConfigured()) {
        return reply.code(503).send({
          error: "Owl purchases are not enabled on this deployment",
          code: "BILLING_NOT_CONFIGURED",
        });
      }
      const { pack_id, return_to } = request.body as { pack_id: string; return_to?: string };
      const pack = getOwlPack(pack_id);
      if (!pack) {
        return reply.code(400).send({
          error: `Unknown owl pack: ${pack_id}. See GET /billing/packs.`,
          code: "UNKNOWN_PACK",
        });
      }
      const userId = request.auth!.userId!;
      const user = await getContributorById(userId);
      const session = await createOwlPackCheckoutSession({
        userId,
        pack,
        email: user?.email ?? null,
        returnTo: return_to ?? null,
      });
      // Kept so a paid purchase that was never credited can be found and
      // its credit retried by a supporter (docs/support.md). The webhook
      // credits the purchase without it, so a failure to keep it is logged
      // and the buyer still goes to Checkout.
      await rawQuery(
        `INSERT INTO checkout_sessions (id, user_id, owls, price_cents) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [session.sessionId, userId, pack.owls, pack.priceCents]
      ).catch((err) => request.log.error({ err, session_id: session.sessionId }, "checkout session not recorded"));
      return reply.send({
        checkout_url: session.url,
        session_id: session.sessionId,
      });
    },
  });

  // GET /billing/ledger — owl history for the dashboard.
  app.get<{ Querystring: { limit?: number; offset?: number; job_id?: string; since?: string; until?: string } }>("/ledger", {
    schema: {
      tags: ["billing"],
      summary: "List the authenticated user's owl ledger entries",
      description:
        "Newest first. A hold and the unused part returned from it are two " +
        "entries: the return's `settles_entry_id` is the id of the charge it " +
        "returns part of, so the two can be read as one piece of work and " +
        "its cost (the hold less the return).",
      querystring: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            default: 50,
            description: "How many entries to return, newest first.",
          },
          offset: { type: "integer", minimum: 0, default: 0, description: "Entries to skip, for the next page." },
          job_id: {
            type: "string",
            format: "uuid",
            description: "Only entries on one funded job: a mandate's budget_job_id, an order's job.",
          },
          since: { type: "string", format: "date-time", description: "Only entries at or after this time." },
          until: { type: "string", format: "date-time", description: "Only entries at or before this time." },
        },
      },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const q = request.query;
      const entries = await listOwlLedger(request.auth!.userId!, q.limit ?? 50, {
        offset: q.offset,
        jobId: q.job_id,
        since: q.since ? new Date(q.since) : undefined,
        until: q.until ? new Date(q.until) : undefined,
      });
      return reply.send({
        entries: entries.map((e) => ({
          id: e.id,
          amount_micro_usd: e.amountMicroUsd,
          reason: e.reason,
          op: e.op,
          claim_id: e.claimId,
          contribution_id: e.contributionId,
          job_id: e.jobId,
          settles_entry_id: e.settlesEntryId,
          created_at: e.createdAt?.toISOString(),
        })),
      });
    },
  });

  // POST /billing/webhook — in its own scope so the raw-body content-type
  // parser (required for signature verification) applies to nothing else.
  if (sold) await app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_req, body, done) => done(null, body)
    );

    scope.post("/webhook", {
      schema: {
        tags: ["billing"],
        summary: "Stripe webhook receiver (signature-verified)",
      },
      handler: async (request, reply) => {
        const signature = request.headers["stripe-signature"];
        if (typeof signature !== "string") {
          return reply
            .code(400)
            .send({ error: "Missing stripe-signature header" });
        }
        let event: Stripe.Event;
        try {
          event = verifyWebhookEvent(request.body as Buffer, signature);
        } catch (err) {
          request.log.warn(
            { err: err instanceof Error ? err.message : err },
            "rejected stripe webhook"
          );
          return reply.code(400).send({ error: "Invalid webhook signature" });
        }

        switch (event.type) {
          case "checkout.session.completed":
          case "checkout.session.async_payment_succeeded":
            await creditCheckoutSession(
              app,
              event,
              event.data.object as Stripe.Checkout.Session
            );
            break;
          default:
            // Acknowledge everything else — Stripe sends whatever the
            // endpoint is subscribed to, and unhandled types are not errors.
            break;
        }
        return reply.send({ received: true });
      },
    });
  });
}
