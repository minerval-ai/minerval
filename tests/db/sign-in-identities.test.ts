/**
 * Signing in more than one way (docs/accounts.md), against the real app and
 * tables: a second provider whose address an account already holds reaches
 * that account only where both vouched for the address; otherwise the
 * sign-in is refused, naming the providers that do reach it, and no second
 * account is made.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "sign-ins-web-tier-key";

vi.hoisted(() => {
  delete process.env.READS;
  process.env.API_KEYS = "sign-ins-web-tier-key";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";

let app: FastifyInstance;

function provision(payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload,
  });
}

function me(externalId: string) {
  return app.inject({
    method: "GET",
    url: "/users/me",
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": externalId },
  });
}

/** A fresh person: a GitHub subject, a Google subject and one address. */
function person() {
  const tag = randomUUID();
  return { github: `github:${tag}`, google: `google:${tag}`, email: `ada-${tag}@example.com` };
}

beforeAll(async () => {
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

describe("a second provider on the same address", () => {
  it("reaches the account when both providers vouched for the address", async () => {
    const p = person();
    const first = await provision({ external_id: p.github, display_name: "Ada", email: p.email, email_verified: true });
    expect(first.statusCode).toBe(200);
    const accountId = first.json().user.id;

    const second = await provision({ external_id: p.google, display_name: "Ada L", email: p.email, email_verified: true });
    expect(second.statusCode).toBe(200);
    expect(second.json().user.id).toBe(accountId);
    // The session carries the account's own subject.
    expect(second.json().user.external_id).toBe(p.github);
    expect(second.json().linked).toBe(true);
    // The account keeps the name its own sign-in gave it.
    expect(second.json().user.display_name).toBe("Ada");

    // And the next time, it is simply that account, no longer a link.
    const again = await provision({ external_id: p.google, display_name: "Ada L", email: p.email, email_verified: true });
    expect(again.json().user.id).toBe(accountId);
    expect(again.json().linked).toBeUndefined();

    const count = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM contributors WHERE email = $1`, [p.email]);
    expect(count[0]!.n).toBe(1);

    const listed = (await me(p.github)).json().sign_ins.map((s: { provider: string }) => s.provider);
    expect(listed).toEqual(["github", "google"]);
  });

  it("matches the address whatever its case", async () => {
    const p = person();
    const first = await provision({ external_id: p.github, display_name: "Ada", email: p.email, email_verified: true });
    const second = await provision({
      external_id: p.google,
      display_name: "Ada",
      email: p.email.toUpperCase(),
      email_verified: true,
    });
    expect(second.json().user.id).toBe(first.json().user.id);
  });

  it("is refused, naming the account's providers, when the new sign-in did not vouch for the address", async () => {
    const p = person();
    await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    const second = await provision({ external_id: p.github, display_name: "Ada", email: p.email });
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe("EMAIL_HELD_BY_ANOTHER_SIGN_IN");
    expect(second.json().providers).toEqual(["google"]);
    const made = await rawQuery(`SELECT 1 FROM contributors WHERE external_id = $1`, [p.github]);
    expect(made).toEqual([]);
  });

  it("is refused when the account's own sign-in never vouched for the address", async () => {
    // Someone who set the address on a provider that never confirmed it
    // does not get the address's owner signed in to their account.
    const p = person();
    const first = await provision({ external_id: p.github, display_name: "Squatter", email: p.email });
    const second = await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    expect(second.statusCode).toBe(409);
    expect(second.json().providers).toEqual(["github"]);

    // Once the account's own sign-in vouches for it, the link is made.
    await provision({ external_id: p.github, display_name: "Ada", email: p.email, email_verified: true });
    const third = await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    expect(third.statusCode).toBe(200);
    expect(third.json().user.id).toBe(first.json().user.id);
  });

  it("is refused for an account made before sign-ins were kept, until it signs in once more", async () => {
    const p = person();
    const [legacy] = await rawQuery<{ id: string }>(
      `INSERT INTO contributors (external_id, display_name, email) VALUES ($1, 'Ada', $2) RETURNING id`,
      [p.github, p.email]
    );
    const refused = await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().providers).toEqual(["github"]);
    // Listed on its own page all the same.
    const listed = (await me(p.github)).json().sign_ins;
    expect(listed.map((s: { provider: string }) => s.provider)).toEqual(["github"]);
    expect(listed[0].last_sign_in_at).toBeNull();

    await provision({ external_id: p.github, display_name: "Ada", email: p.email, email_verified: true });
    const linked = await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    expect(linked.json().user.id).toBe(legacy!.id);
  });
});

describe("an account that became an organization's", () => {
  it("is reached by no sign-in that was joined to it", async () => {
    const p = person();
    const first = await provision({ external_id: p.github, display_name: "Ada", email: p.email, email_verified: true });
    await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    const accountId = first.json().user.id;
    // As a conversion leaves it, were its sign-ins not removed with it.
    await rawQuery(
      `UPDATE contributors SET kind = 'organization', external_id = $2, email = NULL WHERE id = $1`,
      [accountId, `org:${accountId}`]
    );
    const again = await provision({ external_id: p.google, display_name: "Ada", email: p.email, email_verified: true });
    expect(again.statusCode).toBe(200);
    expect(again.json().user.id).not.toBe(accountId);
    expect(again.json().user.external_id).toBe(p.google);
    const [row] = await rawQuery<{ account_id: string }>(
      `SELECT account_id FROM sign_in_identities WHERE external_id = $1`,
      [p.google]
    );
    expect(row!.account_id).toBe(again.json().user.id);
  });
});

describe("a sign-in with no address in common", () => {
  it("makes its own account, and keeps making the same one", async () => {
    const p = person();
    const first = await provision({ external_id: p.github, display_name: "Ada", email: p.email, email_verified: true });
    const again = await provision({ external_id: p.github, display_name: "Ada Lovelace", email: p.email });
    expect(again.json().user.id).toBe(first.json().user.id);
    expect(again.json().user.display_name).toBe("Ada Lovelace");
    // A sign-in that no longer vouches for the address clears what it vouched.
    const [row] = await rawQuery<{ email_verified_at: Date | null }>(
      `SELECT email_verified_at FROM sign_in_identities WHERE external_id = $1`,
      [p.github]
    );
    expect(row!.email_verified_at).toBeNull();
  });
});
