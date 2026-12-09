/**
 * Following a Correspondent by email (#1281) over real SQL and the real
 * routes, with the mail captured instead of sent: signed out, nothing is
 * sent until the mailed link is followed; then each output is mailed once;
 * the weekly email gathers an address's weekly follows; a stranger cannot
 * change another person's cadence; confirmations to one address are
 * throttled; the one-click unsubscribe works with no sign-in, and the weekly
 * one ends the weekly email; a bounce ends an address's follows; a signed-in
 * account's verified address needs no confirmation and the account manages
 * it; and only correspondents at the public label can be followed.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "email-web-tier-key";
vi.hoisted(() => {
  process.env.API_KEYS = "email-web-tier-key";
  process.env.LOG_LEVEL = "fatal";
  process.env.EMAIL_ENABLED = "true";
});

import { rawQuery } from "../../src/db/client.js";
import {
  createCorrespondent,
  publishCorrespondentUpdate,
  recordCorrespondentRun,
} from "../../src/services/correspondent-service.js";
import {
  CONFIRMS_PER_ADDRESS_PER_DAY,
  emailTick,
  setMailSender,
  suppressAddress,
  type MailMessage,
} from "../../src/services/email-service.js";
import { seedGrantWithJob, seedUser } from "./helpers.js";

let app: FastifyInstance;
const sent: MailMessage[] = [];
beforeAll(async () => {
  setMailSender(async (m) => {
    sent.push(m);
    return { messageId: `test-${sent.length}` };
  });
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
});
afterAll(async () => {
  setMailSender(null);
  await app?.close();
});
beforeEach(() => {
  sent.length = 0;
});

function addr(): string {
  return `reader-${randomUUID().slice(0, 8)}@example.org`;
}
function to(address: string): MailMessage[] {
  return sent.filter((m) => m.to === address);
}
function tokenIn(m: MailMessage, path: "confirm" | "unsubscribe"): string {
  const match = new RegExp(`/email/${path}/([A-Za-z0-9_%-]+)`).exec(m.text);
  if (!match) throw new Error(`no ${path} link in: ${m.text}`);
  return decodeURIComponent(match[1]!);
}

function as(who: { externalId: string } | null, method: string, url: string, payload?: unknown) {
  return app.inject({
    method: method as "GET",
    url,
    headers: who ? { "x-api-key": SERVICE_KEY, "x-acting-user": who.externalId } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

async function correspondent(title: string) {
  const funder = await seedUser("email funder");
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 10_000_000 });
  const res = await createCorrespondent({
    grantId,
    title,
    name: null,
    brief: "Tell the readers what moved on the nodes in scope, and why it matters to them, plainly.",
    audience: "people following this in the email test",
    heartbeatHours: 168,
    createdBy: "seed",
  });
  if (!res.ok) throw new Error(res.message);
  return { id: res.correspondentId, grantId };
}

async function publish(c: { id: string; grantId: string }, title: string) {
  const { updateId } = await publishCorrespondentUpdate({
    correspondentId: c.id,
    grantId: c.grantId,
    title,
    summary: `${title}, in a line`,
    body: `The body of ${title}, in Markdown.`,
    items: [],
    notCovered: { changes: [], changes_total: 0, more_after_window: false, unexamined: "" },
    changesFrom: "a",
    changesTo: "b",
  });
  await recordCorrespondentRun({ correspondentId: c.id, note: "Published.", cursorTo: null, updateId });
  return updateId;
}

async function followSignedOut(c: { id: string }, address: string, cadence: "each" | "weekly" = "each") {
  const res = await as(null, "POST", `/correspondents/${c.id}/email-subscriptions`, { address, cadence });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().outcome).toBe("confirmation_sent");
  const [mail] = to(address);
  expect(mail, "a confirmation was sent").toBeDefined();
  return tokenIn(mail!, "confirm");
}

async function confirm(token: string) {
  const res = await as(null, "POST", `/email/confirm/${encodeURIComponent(token)}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

describe("following by email, signed out", () => {
  it("sends nothing before the link is followed, then mails each output once", async () => {
    const c = await correspondent(`Email: each output ${randomUUID().slice(0, 6)}`);
    const address = addr();
    const token = await followSignedOut(c, address);

    await publish(c, "Before confirming");
    await emailTick();
    expect(to(address).filter((m) => !/confirm/i.test(m.subject))).toHaveLength(0);

    expect((await confirm(token)).cadence).toBe("each");
    const again = await as(null, "POST", `/email/confirm/${encodeURIComponent(token)}`);
    expect(again.statusCode, "a confirmation link works once").toBe(404);

    sent.length = 0;
    await publish(c, "After confirming");
    await emailTick();
    await emailTick();
    const mails = to(address);
    expect(mails.map((m) => m.subject)).toEqual(["After confirming"]);
    const m = mails[0]!;
    expect(m.text).toContain("The body of After confirming");
    expect(m.text).toMatch(/Who pays for it/i);
    expect(m.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(m.headers?.["List-Unsubscribe"]).toMatch(/\/email\/unsubscribe\//);
  });

  it("does not let a stranger change the cadence of a confirmed follow", async () => {
    const c = await correspondent(`Email: cadence ${randomUUID().slice(0, 6)}`);
    const address = addr();
    await confirm(await followSignedOut(c, address, "each"));

    sent.length = 0;
    const token = await followSignedOut(c, address, "weekly");
    const [row] = await rawQuery<{ cadence: string }>(
      `SELECT cadence FROM email_subscriptions WHERE address = $1 AND correspondent_id = $2`,
      [address, c.id]
    );
    expect(row!.cadence, "unchanged until the address confirms").toBe("each");
    expect((await confirm(token)).cadence).toBe("weekly");
  });

  it("throttles confirmations to one address", async () => {
    const c = await correspondent(`Email: throttle ${randomUUID().slice(0, 6)}`);
    const address = addr();
    for (let i = 0; i < CONFIRMS_PER_ADDRESS_PER_DAY; i++) {
      const res = await as(null, "POST", `/correspondents/${c.id}/email-subscriptions`, { address });
      expect(res.statusCode, res.body).toBe(200);
    }
    const res = await as(null, "POST", `/correspondents/${c.id}/email-subscriptions`, { address });
    expect(res.statusCode, res.body).toBe(429);
    expect(to(address)).toHaveLength(CONFIRMS_PER_ADDRESS_PER_DAY);
  });

  it("refuses an address that is not one", async () => {
    const c = await correspondent(`Email: bad address ${randomUUID().slice(0, 6)}`);
    const res = await as(null, "POST", `/correspondents/${c.id}/email-subscriptions`, { address: "not an address" });
    expect(res.statusCode).toBe(400);
  });
});

describe("unsubscribing and bounces", () => {
  it("ends a follow by the one-click link, with no sign-in", async () => {
    const c = await correspondent(`Email: unsubscribe ${randomUUID().slice(0, 6)}`);
    const address = addr();
    await confirm(await followSignedOut(c, address));
    sent.length = 0;
    await publish(c, "One to unsubscribe from");
    await emailTick();
    const [m] = to(address);
    const url = new URL(m!.headers!["List-Unsubscribe"]!.slice(1, -1));
    const res = await as(null, "POST", url.pathname + url.search);
    expect(res.statusCode, res.body).toBe(200);

    sent.length = 0;
    await publish(c, "After unsubscribing");
    await emailTick();
    expect(to(address)).toHaveLength(0);
  });

  it("ends every follow of an address that bounced, and sends it nothing more", async () => {
    const c = await correspondent(`Email: bounce ${randomUUID().slice(0, 6)}`);
    const address = addr();
    await confirm(await followSignedOut(c, address));
    await suppressAddress(address.toUpperCase(), "Permanent bounce");
    const [row] = await rawQuery<{ unsubscribed_at: Date | null }>(
      `SELECT unsubscribed_at FROM email_subscriptions WHERE address = $1`,
      [address]
    );
    expect(row!.unsubscribed_at).not.toBeNull();

    sent.length = 0;
    const res = await as(null, "POST", `/correspondents/${c.id}/email-subscriptions`, { address });
    expect(res.statusCode, "the answer does not say the address is suppressed").toBe(200);
    expect(to(address)).toHaveLength(0);
  });
});

describe("the weekly email", () => {
  it("gathers an address's weekly follows into one message, and its one-click ends the weekly email", async () => {
    const a = await correspondent(`Email: weekly A ${randomUUID().slice(0, 6)}`);
    const b = await correspondent(`Email: weekly B ${randomUUID().slice(0, 6)}`);
    const address = addr();
    await confirm(await followSignedOut(a, address, "weekly"));
    sent.length = 0;
    await confirm(await followSignedOut(b, address, "weekly"));
    await rawQuery(`UPDATE email_subscriptions SET confirmed_at = now() - interval '8 days' WHERE address = $1`, [address]);

    sent.length = 0;
    await publish(a, "Weekly from A");
    await publish(b, "Weekly from B");
    await emailTick();
    await emailTick();
    const mails = to(address);
    expect(mails, "one message for the week").toHaveLength(1);
    expect(mails[0]!.text).toContain("Weekly from A");
    expect(mails[0]!.text).toContain("Weekly from B");

    const url = new URL(mails[0]!.headers!["List-Unsubscribe"]!.slice(1, -1));
    expect(url.searchParams.get("scope")).toBe("weekly");
    const res = await as(null, "POST", url.pathname + url.search);
    expect(res.statusCode, res.body).toBe(200);
    const live = await rawQuery(
      `SELECT 1 FROM email_subscriptions WHERE address = $1 AND unsubscribed_at IS NULL`,
      [address]
    );
    expect(live).toHaveLength(0);
  });
});

describe("following by email, signed in", () => {
  it("uses the account's verified address at once, and the account manages it", async () => {
    const c = await correspondent(`Email: signed in ${randomUUID().slice(0, 6)}`);
    const id = await seedUser("email reader");
    const [row] = await rawQuery<{ external_id: string }>(`SELECT external_id FROM contributors WHERE id = $1`, [id]);
    const who = { externalId: row!.external_id };
    const address = addr();
    await rawQuery(
      `INSERT INTO sign_in_identities (external_id, account_id, email, email_verified_at) VALUES ($1, $2, $3, now())`,
      [`email-test:${randomUUID()}`, id, address]
    );

    const res = await as(who, "POST", `/correspondents/${c.id}/email-subscriptions`, { cadence: "weekly" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().outcome).toBe("subscribed");
    expect(to(address)).toHaveLength(0);

    const list = await as(who, "GET", `/email/subscriptions`);
    const [sub] = list.json().subscriptions;
    expect(sub).toMatchObject({ address, correspondent_id: c.id, cadence: "weekly", confirmed: true });

    expect((await as(who, "PATCH", `/email/subscriptions/${sub.id}`, { cadence: "each" })).statusCode).toBe(200);
    expect((await as(who, "DELETE", `/email/subscriptions/${sub.id}`)).statusCode).toBe(200);
    expect((await as(who, "GET", `/email/subscriptions`)).json().subscriptions).toHaveLength(0);
  });

  it("does not let an account manage another person's address once they confirm it", async () => {
    const c = await correspondent(`Email: not yours ${randomUUID().slice(0, 6)}`);
    const id = await seedUser("email stranger");
    const [row] = await rawQuery<{ external_id: string }>(`SELECT external_id FROM contributors WHERE id = $1`, [id]);
    const who = { externalId: row!.external_id };
    const address = addr();
    const res = await as(who, "POST", `/correspondents/${c.id}/email-subscriptions`, { address });
    expect(res.json().outcome).toBe("confirmation_sent");
    await confirm(tokenIn(to(address)[0]!, "confirm"));
    expect((await as(who, "GET", `/email/subscriptions`)).json().subscriptions).toHaveLength(0);
  });
});

describe("what can be followed by email", () => {
  it("is a correspondent at the public label only", async () => {
    const c = await correspondent(`Email: private ${randomUUID().slice(0, 6)}`);
    await rawQuery(`INSERT INTO labels (name, description) VALUES ('email-dbtest', 'dbtest') ON CONFLICT DO NOTHING`);
    await rawQuery(`UPDATE correspondents SET sensitivity_label = 'email-dbtest' WHERE id = $1`, [c.id]);
    const address = addr();
    const res = await as(null, "POST", `/correspondents/${c.id}/email-subscriptions`, { address });
    // A signed-out caller reads the public label, where this correspondent is not.
    expect([404, 409], res.body).toContain(res.statusCode);
    expect(to(address)).toHaveLength(0);
    const rows = await rawQuery(`SELECT 1 FROM email_subscriptions WHERE address = $1`, [address]);
    expect(rows).toHaveLength(0);
  });
});
