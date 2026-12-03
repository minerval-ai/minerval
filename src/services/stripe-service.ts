/**
 * Stripe client wrapper (#309). The ONLY module that talks to Stripe.
 *
 * Scope is deliberately small: sell owl packs via Stripe Checkout (fixed
 * one-off payments, bulk discounts baked into the pack prices) and verify
 * webhook signatures. Invoices, receipts, and payment-method management stay
 * on Stripe-hosted surfaces; subscriptions can layer on later without
 * touching the owl ledger this feeds.
 */
import Stripe from "stripe";
import { loadConfig } from "../config.js";
import { onConfigChange } from "../config-changes.js";
import type { OwlPack } from "./owl.js";

let _stripe: Stripe | null = null;

function getStripe(): Stripe {
  if (!_stripe) {
    const key = loadConfig().stripeSecretKey;
    if (!key) throw new Error("STRIPE_SECRET_KEY is not configured");
    _stripe = new Stripe(key);
  }
  return _stripe;
}

/** Test hook. */
export function setStripeClient(client: Stripe | null): void {
  _stripe = client as Stripe | null;
}

export interface CheckoutSessionResult {
  /** Stripe-hosted payment page to redirect the buyer to. */
  url: string;
  sessionId: string;
}

/**
 * Create a Checkout Session for an owl-pack purchase. The user identity and
 * the pack's owl count ride in metadata + client_reference_id so the webhook
 * can credit the right ledger with the right face value (the discounted cash
 * price is what Stripe charges; the OWLS are what the ledger receives)
 * without any state on our side.
 */
export async function createOwlPackCheckoutSession(input: {
  userId: string;
  pack: OwlPack;
  email?: string | null;
  /**
   * A path on the site to come back to once the purchase succeeds (the
   * claim a reader was funding when they ran short); the account page
   * otherwise. Only a same-site path is honoured.
   */
  returnTo?: string | null;
}): Promise<CheckoutSessionResult> {
  const config = loadConfig();
  const accountUrl = `${config.publicWebBaseUrl}/account`;
  const back = safeReturnPath(input.returnTo);
  const successUrl = back ? `${config.publicWebBaseUrl}${withPurchaseParam(back)}` : `${accountUrl}?purchase=success`;
  const session = await getStripe().checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: input.pack.priceCents,
          product_data: {
            name: input.pack.name
              ? `Minerval owls — ${input.pack.name} (${input.pack.owls} owls)`
              : `Minerval owls — pack of ${input.pack.owls}`,
            description:
              `${input.pack.owls} owls. One owl buys one claim assessment; ` +
              "smaller actions (source ingestion, page analysis) cost " +
              "fractions of an owl. No expiry.",
          },
        },
      },
    ],
    metadata: { user_id: input.userId, owls: String(input.pack.owls) },
    client_reference_id: input.userId,
    ...(input.email ? { customer_email: input.email } : {}),
    success_url: successUrl,
    cancel_url: `${accountUrl}?purchase=cancelled`,
  });
  if (!session.url) {
    throw new Error("Stripe returned a Checkout Session without a URL");
  }
  return { url: session.url, sessionId: session.id };
}

/** What a supporter needs to know of one Checkout Session (docs/support.md). */
export interface CheckoutSessionFacts {
  id: string;
  paid: boolean;
  userId: string | null;
  owls: number;
}

/**
 * Ask Stripe whether a Checkout Session was paid, for whom and for how many
 * owls: how a supporter retries the credit of a purchase the webhook never
 * delivered. Null when Stripe knows no such session.
 */
export async function retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionFacts | null> {
  try {
    const session = await getStripe().checkout.sessions.retrieve(sessionId);
    return {
      id: session.id,
      paid: session.payment_status === "paid",
      userId: session.metadata?.user_id ?? session.client_reference_id ?? null,
      owls: Number(session.metadata?.owls ?? 0),
    };
  } catch (err) {
    const status = (err as { statusCode?: number } | null)?.statusCode;
    if (status === 404) return null;
    throw err;
  }
}

/** The path with `purchase=success` added to its query, before any fragment. */
function withPurchaseParam(path: string): string {
  const hash = path.indexOf("#");
  const base = hash >= 0 ? path.slice(0, hash) : path;
  const fragment = hash >= 0 ? path.slice(hash) : "";
  return `${base}${base.includes("?") ? "&" : "?"}purchase=success${fragment}`;
}

/**
 * A same-site path, or null: it starts with one slash (never `//host` or a
 * scheme), carries no backslash or control character, and stays short.
 */
export function safeReturnPath(path: string | null | undefined): string | null {
  if (!path) return null;
  if (path.length > 300) return null;
  if (!/^\/(?![\/\\])/.test(path)) return null;
  if (/[\\\u0000-\u001f]/.test(path)) return null;
  return path;
}

/**
 * Verify a webhook delivery's signature against STRIPE_WEBHOOK_SECRET and
 * parse it. Throws on a missing secret, bad signature, or stale timestamp —
 * the route turns that into a 400.
 */
export function verifyWebhookEvent(
  rawBody: Buffer | string,
  signatureHeader: string
): Stripe.Event {
  const secret = loadConfig().stripeWebhookSecret;
  if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET is not configured");
  return Stripe.webhooks.constructEvent(rawBody, signatureHeader, secret);
}

// A key or a timeout changed in the app is in force at the next call: the client made with the old one is dropped.
onConfigChange(() => {
  _stripe = null;
});
