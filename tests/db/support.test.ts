/**
 * Support on the public graph (docs/support.md, #1272), against the real app
 * and real tables: the operator key grants the permission to support
 * accounts, a supporter finds an account and reads it, returns owls only
 * against a debit and within the ceilings, holds an account's spending, and
 * answers a request for help; the account sees every act with its reason,
 * and the public record counts them with no names.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "support-web-tier-key";
const OPERATOR_KEY = "support-operator-key-0123456789abcdef";

// Set before any module reads config.
vi.hoisted(() => {
  process.env.READS = "open";
  process.env.API_KEYS = "support-web-tier-key";
  process.env.MINERVAL_OPERATOR_KEY = "support-operator-key-0123456789abcdef";
  process.env.SUPPORT_ACT_MAX_OWLS = "5";
  process.env.SUPPORT_DAY_MAX_OWLS = "8";
  process.env.LOG_LEVEL = "fatal";
  delete process.env.STRIPE_SECRET_KEY;
});

import { rawQuery } from "../../src/db/client.js";
import { chargeOwls } from "../../src/services/owl-ledger-service.js";
import { OWL, creditOwls, owlBalance } from "./helpers.js";

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
  email: string;
}

async function signIn(name: string): Promise<Person> {
  const externalId = `oidc:${name}-${randomUUID()}`;
  const email = `${name}-${randomUUID().slice(0, 8)}@support.example`;
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name, email },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId, email };
}

function as(person: Person, request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

function operator(request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-operator-key": OPERATOR_KEY },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

/** A debit on the account's ledger, as a charge for work would write it. */
async function debit(userId: string, owls: number): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, op) VALUES ($1, $2, 'charge', 'claim_proposal') RETURNING id`,
    [userId, -owls * OWL]
  );
  return row!.id;
}

let supporter: Person;
let other: Person;
let customer: Person;
let grantId: string;

beforeAll(async () => {
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  supporter = await signIn("sam-supporter");
  other = await signIn("ola-other-supporter");
  customer = await signIn("cat-customer");
  await creditOwls(customer.id, 50 * OWL);
});

afterAll(async () => {
  await app?.close();
});

describe("who supports", () => {
  it("refuses a person who does not hold the permission, on the public graph too", async () => {
    const res = await as(supporter, { url: "/support/ceilings" });
    expect(res.statusCode, res.body).toBe(403);
    expect((await as(supporter, { url: `/support/accounts?q=${encodeURIComponent(customer.email)}` })).statusCode).toBe(403);
  });

  it("is granted by the operator key alone, to a person, logged on the grant", async () => {
    const refused = await as(supporter, { method: "POST", url: "/operator/supporters", payload: { external_id: supporter.externalId } });
    expect([401, 403]).toContain(refused.statusCode);
    const res = await operator({ method: "POST", url: "/operator/supporters", payload: { external_id: supporter.externalId } });
    expect(res.statusCode, res.body).toBe(201);
    grantId = res.json().grant.id;
    expect((await operator({ method: "POST", url: "/operator/supporters", payload: { external_id: other.externalId } })).statusCode).toBe(201);

    const ceilings = await as(supporter, { url: "/support/ceilings" });
    expect(ceilings.statusCode, ceilings.body).toBe(200);
    expect(ceilings.json()).toMatchObject({ act_max_owls: 5, day_max_owls: 8, left_today_owls: 8 });

    const listed = await operator({ url: "/operator/supporters" });
    expect(listed.json().supporters.map((s: { account_id: string }) => s.account_id)).toEqual(
      expect.arrayContaining([supporter.id, other.id])
    );
  });

  it("finds an account by email and reads its facts", async () => {
    const found = await as(supporter, { url: `/support/accounts?q=${encodeURIComponent(customer.email)}` });
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json().accounts.map((a: { id: string }) => a.id)).toContain(customer.id);
    const account = await as(supporter, { url: `/support/accounts/${customer.id}` });
    expect(account.statusCode, account.body).toBe(200);
    expect(account.json().account).toMatchObject({ id: customer.id, owl_balance: 50, spending_hold: null });
  });
});

describe("correcting a balance", () => {
  let charge: string;

  beforeAll(async () => {
    charge = await debit(customer.id, 6);
  });

  const correct = (who: Person, body: Record<string, unknown>) =>
    as(who, { method: "POST", url: `/support/accounts/${customer.id}/corrections`, payload: body });

  it("takes a reason the account will read", async () => {
    const res = await correct(supporter, { entry_id: charge, owls: 1, reason: "" });
    expect(res.statusCode).toBe(400);
  });

  it("returns owls against a debit, as a refund beside it, and the account sees the act", async () => {
    const before = await owlBalance(customer.id);
    const res = await correct(supporter, { entry_id: charge, owls: 4, reason: "The proposal was charged twice." });
    expect(res.statusCode, res.body).toBe(201);
    const act = res.json().act;
    expect(act).toMatchObject({ act: "balance_corrected", owls: 4, corrects_entry_id: charge, via: "supporter", by_id: supporter.id });
    expect(await owlBalance(customer.id)).toBe(before + 4 * OWL);
    const [refund] = await rawQuery<{ reason: string; op: string; idempotency_key: string }>(
      `SELECT reason, op, idempotency_key FROM owl_ledger WHERE id = $1`,
      [act.ledger_entry_id]
    );
    expect(refund).toMatchObject({ reason: "refund", op: "claim_proposal", idempotency_key: `support:${act.id}` });

    const mine = await as(customer, { url: "/users/me/support-acts" });
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json().acts[0]).toMatchObject({ id: act.id, reason: "The proposal was charged twice." });
  });

  it("never returns more than is still out on the entry", async () => {
    const res = await correct(supporter, { entry_id: charge, owls: 3, reason: "Again." });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("EXCEEDS_ENTRY");
  });

  it("refuses a credit, and the supporter's own account", async () => {
    const [credit] = await rawQuery<{ id: string }>(
      `SELECT id FROM owl_ledger WHERE user_id = $1 AND amount_micro_usd > 0 ORDER BY created_at LIMIT 1`,
      [customer.id]
    );
    const notDebit = await correct(supporter, { entry_id: credit!.id, owls: 1, reason: "No." });
    expect(notDebit.json().code).toBe("NOT_A_DEBIT");

    await creditOwls(supporter.id, 10 * OWL);
    const own = await debit(supporter.id, 2);
    const res = await as(supporter, {
      method: "POST",
      url: `/support/accounts/${supporter.id}/corrections`,
      payload: { entry_id: own, owls: 1, reason: "Mine." },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("OWN_ACCOUNT");
  });

  it("holds a supporter to the ceiling per act and per day; the operator key is above both", async () => {
    const big = await debit(customer.id, 20);
    const overAct = await correct(supporter, { entry_id: big, owls: 6, reason: "Too much at once." });
    expect(overAct.json().code).toBe("OVER_ACT_CEILING");
    // 4 already returned today; 5 more would make 9 of 8.
    const overDay = await correct(supporter, { entry_id: big, owls: 5, reason: "Too much today." });
    expect(overDay.json().code).toBe("OVER_DAY_CEILING");
    const within = await correct(supporter, { entry_id: big, owls: 4, reason: "Within the day." });
    expect(within.statusCode, within.body).toBe(201);
    expect((await as(supporter, { url: "/support/ceilings" })).json().left_today_owls).toBe(0);

    const byOperator = await operator({
      method: "POST",
      url: `/operator/support/accounts/${customer.id}/corrections`,
      payload: { entry_id: big, owls: 10, reason: "An outage charged the whole run." },
    });
    expect(byOperator.statusCode, byOperator.body).toBe(201);
    expect(byOperator.json().act).toMatchObject({ via: "operator", by_id: null, owls: 10 });
    // Still refunds only: 20 - 4 - 10 = 6 left on it.
    const beyond = await operator({
      method: "POST",
      url: `/operator/support/accounts/${customer.id}/corrections`,
      payload: { entry_id: big, owls: 7, reason: "More than was taken." },
    });
    expect(beyond.json().code).toBe("EXCEEDS_ENTRY");
  });
});

describe("holding an account's spending", () => {
  it("stops every debit and the contributor gate, and is lifted the same way", async () => {
    const hold = await as(other, {
      method: "POST",
      url: `/support/accounts/${customer.id}/hold`,
      payload: { reason: "Draining the shared budget with scripted proposals." },
    });
    expect(hold.statusCode, hold.body).toBe(201);
    await expect(
      chargeOwls({ userId: customer.id, priceOwls: 1, op: "claim_proposal", claimId: null, contributionId: null })
    ).rejects.toMatchObject({ code: "SPENDING_HELD" });

    const me = await as(customer, { url: "/users/me" });
    expect(me.json().user.spending_hold).toMatchObject({ reason: "Draining the shared budget with scripted proposals." });
    // The account can still ask for help.
    const ask = await as(customer, { method: "POST", url: "/help-requests", payload: { message: "Why am I held?" } });
    expect(ask.statusCode, ask.body).toBe(201);

    const again = await as(other, { method: "POST", url: `/support/accounts/${customer.id}/hold`, payload: { reason: "Twice." } });
    expect(again.json().code).toBe("ALREADY_HELD");
    const lift = await as(other, { method: "POST", url: `/support/accounts/${customer.id}/hold/lift`, payload: { reason: "Explained; it was a test harness." } });
    expect(lift.statusCode, lift.body).toBe(201);
    const charged = await chargeOwls({ userId: customer.id, priceOwls: 1, op: "claim_proposal", claimId: null, contributionId: null });
    expect(charged.charged).toBe(true);
  });
});

describe("asking for help", () => {
  it("names only an item of the person's own, and one thread is read by them and a supporter alone", async () => {
    const [theirs] = await rawQuery<{ id: string }>(`SELECT id FROM owl_ledger WHERE user_id = $1 LIMIT 1`, [supporter.id]);
    const foreign = await as(customer, {
      method: "POST",
      url: "/help-requests",
      payload: { message: "About this.", subject_kind: "ledger_entry", subject_id: theirs!.id },
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().code).toBe("UNKNOWN_SUBJECT");

    const entry = await debit(customer.id, 1);
    const opened = await as(customer, {
      method: "POST",
      url: "/help-requests",
      payload: { message: "I was charged for a proposal I never sent.", subject_kind: "ledger_entry", subject_id: entry },
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const id = opened.json().help_request.id;

    const queue = await as(supporter, { url: "/support/help-requests" });
    expect(queue.json().help_requests.map((r: { id: string }) => r.id)).toContain(id);

    const stranger = await signIn("sid-stranger");
    expect((await as(stranger, { url: `/help-requests/${id}` })).statusCode).toBe(404);

    const reply = await as(supporter, { method: "POST", url: `/help-requests/${id}/messages`, payload: { body: "Returned; sorry." } });
    expect(reply.statusCode, reply.body).toBe(201);
    const read = await as(customer, { url: `/help-requests/${id}` });
    expect(read.json().help_request.messages.map((m: { from_support: boolean }) => m.from_support)).toEqual([false, true]);

    const closed = await as(customer, { method: "POST", url: `/help-requests/${id}/close` });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json().help_request.status).toBe("closed");
  });

  it("lets a supporter read a conversation only when the person shared it, and tells the person", async () => {
    const [conversation] = await rawQuery<{ id: string }>(
      `INSERT INTO assistant_conversations (user_id, title, messages)
       VALUES ($1, 'Funding a mandate', '[{"role":"user","content":"Fund the climate mandate."}]'::jsonb) RETURNING id`,
      [customer.id]
    );
    const unshared = await as(customer, {
      method: "POST",
      url: "/help-requests",
      payload: { message: "It charged me twice.", subject_kind: "assistant_conversation", subject_id: conversation!.id },
    });
    expect(unshared.statusCode, unshared.body).toBe(201);
    const refused = await as(supporter, { url: `/support/help-requests/${unshared.json().help_request.id}/shared` });
    expect(refused.json().code).toBe("NOT_SHARED");

    const shared = await as(customer, {
      method: "POST",
      url: "/help-requests",
      payload: {
        message: "Read it, please.",
        subject_kind: "assistant_conversation",
        subject_id: conversation!.id,
        share_content: true,
      },
    });
    expect(shared.statusCode, shared.body).toBe(201);
    const res = await as(supporter, { url: `/support/help-requests/${shared.json().help_request.id}/shared` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().shared).toMatchObject({ kind: "assistant_conversation", title: "Funding a mandate" });

    const acts = (await as(customer, { url: "/users/me/support-acts" })).json().acts;
    expect(acts[0]).toMatchObject({ act: "shared_content_read", help_request_id: shared.json().help_request.id });
  });

  it("holds an account to five open requests", async () => {
    const person = await signIn("pat-persistent");
    for (let i = 0; i < 5; i++) {
      const res = await as(person, { method: "POST", url: "/help-requests", payload: { message: `Question ${i}.` } });
      expect(res.statusCode, res.body).toBe(201);
    }
    const sixth = await as(person, { method: "POST", url: "/help-requests", payload: { message: "One more." } });
    expect(sixth.statusCode).toBe(409);
    expect(sixth.json().code).toBe("TOO_MANY_OPEN");
  });
});

describe("an agent at the desk", () => {
  function withKey(key: string, request: { method?: string; url: string; payload?: unknown }) {
    return app.inject({
      method: (request.method ?? "GET") as "GET",
      url: request.url,
      headers: { "x-api-key": key },
      ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
    });
  }

  it("works the queue with the supporter's key, says so to the person, and hands over to a person", async () => {
    const made = await as(other, { method: "POST", url: "/api-keys", payload: { name: "support agent" } });
    expect(made.statusCode, made.body).toBe(201);
    const key = made.json().key as string;
    const dee = await signIn("dee-asker");

    const opened = await as(dee, { method: "POST", url: "/help-requests", payload: { message: "Someone is using my account." } });
    expect(opened.statusCode, opened.body).toBe(201);
    const id = opened.json().help_request.id as string;
    expect(opened.json().help_request.waiting_on).toBe("support");

    // The agent's queue: the person wrote last, and nobody handed it over.
    const queue = await withKey(key, { url: "/support/help-requests?waiting_on=support&handed_over=false" });
    expect(queue.statusCode, queue.body).toBe(200);
    expect(queue.json().help_requests.map((r: { id: string }) => r.id)).toContain(id);

    // An act made with the key is recorded as an agent's, and answers with the ceilings left.
    const held = await withKey(key, {
      method: "POST",
      url: `/support/accounts/${dee.id}/hold`,
      payload: { reason: "Held while we check who is using your account.", help_request_id: id },
    });
    expect(held.statusCode, held.body).toBe(201);
    expect(held.json().act).toMatchObject({ made_through: "api_key", by_agent: true, by_label: "ola-other-supporter (an agent, with an API key)" });
    expect(held.json().ceilings).toMatchObject({ act_max_owls: 5, day_max_owls: 8 });
    expect(typeof held.json().ceilings.left_today_owls).toBe("number");

    const reply = await withKey(key, { method: "POST", url: `/help-requests/${id}/messages`, payload: { body: "I've held spending on your account." } });
    expect(reply.statusCode, reply.body).toBe(201);
    expect(reply.json().help_request.waiting_on).toBe("person");

    // The person sees that an agent acted and answered.
    const acts = await as(dee, { url: "/users/me/support-acts" });
    expect(acts.json().acts[0]).toMatchObject({ act: "spending_held", by_agent: true });
    const thread = await as(dee, { url: `/help-requests/${id}` });
    const fromSupport = thread.json().help_request.messages.filter((m: { from_support: boolean }) => m.from_support);
    expect(fromSupport).toEqual([expect.objectContaining({ by_agent: true, author_label: "ola-other-supporter (an agent, with an API key)" })]);

    // Handing over takes it out of the agent's queue and into the people's.
    const empty = await withKey(key, { method: "POST", url: `/support/help-requests/${id}/hand-over`, payload: { note: "  " } });
    expect(empty.statusCode).toBe(400);
    const handed = await withKey(key, {
      method: "POST",
      url: `/support/help-requests/${id}/hand-over`,
      payload: { note: "They say a stranger is signed in; a person should look at the sign-ins." },
    });
    expect(handed.statusCode, handed.body).toBe(200);
    expect(handed.json().help_request.handover_note).toContain("stranger");
    await as(dee, { method: "POST", url: `/help-requests/${id}/messages`, payload: { body: "Thanks. Anything else?" } });
    const agentQueue = await withKey(key, { url: "/support/help-requests?waiting_on=support&handed_over=false" });
    expect(agentQueue.json().help_requests.map((r: { id: string }) => r.id)).not.toContain(id);
    const people = await as(supporter, { url: "/support/help-requests?handed_over=true" });
    expect(people.json().help_requests.map((r: { id: string }) => r.id)).toContain(id);

    // A supporter answering at the desk takes it up, and is not marked an agent.
    const answered = await as(supporter, { method: "POST", url: `/help-requests/${id}/messages`, payload: { body: "I'm looking at it now." } });
    expect(answered.statusCode, answered.body).toBe(201);
    expect(answered.json().help_request.handed_over_at).toBeNull();
    const last = answered.json().help_request.messages.at(-1);
    expect(last).toMatchObject({ made_through: "page", by_agent: false, author_label: "sam-supporter" });

    // Lifting at the desk is the supporter's own act.
    const lifted = await as(supporter, { method: "POST", url: `/support/accounts/${dee.id}/hold/lift`, payload: { reason: "Checked; it was you." } });
    expect(lifted.json().act).toMatchObject({ made_through: "page", by_agent: false, by_label: "sam-supporter" });
  });
});

describe("the public record, and removing the permission", () => {
  it("counts the acts and the owls returned, naming nobody", async () => {
    const res = await app.inject({ method: "GET", url: "/support/record" });
    expect(res.statusCode, res.body).toBe(200);
    const corrected = res.json().record.find((r: { act: string }) => r.act === "balance_corrected");
    expect(corrected.count).toBeGreaterThanOrEqual(3);
    expect(corrected.owls).toBeGreaterThanOrEqual(18);
    expect(res.body).not.toContain(customer.id);
    expect(res.body).not.toContain(supporter.id);
  });

  it("ends a supporter's reach when the operator removes the grant", async () => {
    const res = await operator({ method: "DELETE", url: `/operator/supporters/${grantId}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await as(supporter, { url: "/support/ceilings" })).statusCode).toBe(403);
  });
});
