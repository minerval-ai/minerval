/**
 * A members-only deployment (src/permissions.ts,
 * src/server/plugins/members-only.ts), against the real app and real tables:
 * what is served to someone not signed in, how the first administrator is
 * established, what a grant lets a person do, the log, parties and labels,
 * and what an MCP caller and the Assistant are offered.
 *
 * The public graph's side of the same setting is in
 * tests/unit/server/members-only.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "members-web-tier-key";
const OPERATOR_KEY = "members-operator-key";
const FIRST_ADMINISTRATOR = "oidc:dbtest-first-administrator";

// Set before any module reads config.
vi.hoisted(() => {
  process.env.READS = "members";
  process.env.API_KEYS = "members-web-tier-key";
  process.env.MINERVAL_OPERATOR_KEY = "members-operator-key";
  process.env.FIRST_ADMINISTRATOR = "oidc:dbtest-first-administrator";
  // The first test asks every route as nobody, more than the anonymous limit
  // allows a minute from one address; the limit is tested on its own
  // (anonymous-rate-limit tests), and here it would refuse what follows.
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { currentClearance } from "../../src/llm/usage-context.js";
import { assistantAuth, openAccountTools } from "../../src/llm/tools/assistant-tools.js";
import { permissionsNote } from "../../src/llm/permissions-note.js";
import { MCP_EXCLUDED_ROUTES, ROUTE_TOOLS } from "../../src/mcp/route-tools.js";
import { routeKey } from "../../src/server/plugins/route-catalog.js";
import {
  NOT_A_MEMBER_MESSAGE,
  OPEN_TO_ANYONE,
  OWN_CREDENTIAL,
  SERVICE_WITHOUT_A_PERSON,
  SIGNED_IN,
  SIGN_IN_REQUIRED_MESSAGE,
} from "../../src/server/plugins/members-only.js";
import { createApiKey } from "../../src/services/api-key-service.js";
import { resolveStanding } from "../../src/services/permission-service.js";
import { getOrCreateSource } from "../../src/services/source-service.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const concrete = (url: string) => url.replace(/:[A-Za-z_]+/g, UUID);

let app: FastifyInstance;
/** Labels a test defined through the API, removed again when the file is done. */
const definedLabels: string[] = [];

interface Person {
  id: string;
  externalId: string;
}

/** Sign a person in the way the web tier does: provision with the service key. */
async function signIn(
  name: string,
  groups?: string[],
  externalId = `oidc:${name}-${randomUUID()}`,
  emailDomain?: string | null
): Promise<Person> {
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: {
      external_id: externalId,
      display_name: name,
      ...(groups ? { groups } : {}),
      ...(emailDomain !== undefined ? { email_domain: emailDomain } : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

/** A request from the web tier acting for a signed-in person: session trust. */
function as(person: Person, request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

async function grant(admin: Person, body: Record<string, unknown>) {
  const res = await as(admin, { method: "POST", url: "/permissions/grants", payload: body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().grant as { id: string };
}

let admin: Person;

beforeAll(async () => {
  // Start from a deployment that has never had an administrator.
  await rawQuery(`DELETE FROM administrative_events`);
  await rawQuery(`DELETE FROM permission_grants`);
  await rawQuery(`DELETE FROM account_groups`);
  await rawQuery(`DELETE FROM account_email_domains`);
  await rawQuery(`UPDATE sources SET party_id = NULL WHERE party_id IS NOT NULL`);
  await rawQuery(`DELETE FROM parties`);
  await rawQuery(
    `INSERT INTO labels (name, description) VALUES ('internal', 'dbtest'), ('restricted', 'dbtest'), ('partner-a', 'dbtest')
     ON CONFLICT DO NOTHING`
  );
  await rawQuery(`DELETE FROM label_reads`);

  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  // Two routes of the test's own, to read the clearance the way a service
  // deep in a request would: from the async context, with no parameter.
  app.get("/__clearance", async () => ({ clearance: currentClearance() }));
  app.post("/__clearance", async () => ({ clearance: currentClearance() }));
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  // The scratch database is shared with every other file in the suite, and
  // the labels tests count rows: leave the tables this file wrote as an
  // open deployment has them.
  await rawQuery(`DELETE FROM administrative_events`);
  await rawQuery(`DELETE FROM permission_grants`);
  await rawQuery(`DELETE FROM account_groups`);
  await rawQuery(`DELETE FROM account_email_domains`);
  await rawQuery(`UPDATE sources SET party_id = NULL WHERE party_id IS NOT NULL`);
  await rawQuery(`DELETE FROM parties`);
  await rawQuery(`DELETE FROM label_reads`);
  await rawQuery(`DELETE FROM labels WHERE name = ANY($1::text[])`, [["restricted", "partner-a", ...definedLabels]]);
});

describe("someone who is not signed in", () => {
  it("is served nothing: every route outside the written list answers 401", async () => {
    const reachable = new Set([...Object.keys(OPEN_TO_ANYONE), ...Object.keys(OWN_CREDENTIAL)]);
    let refused = 0;
    for (const route of app.routeCatalog) {
      const key = routeKey(route.method, route.url);
      const operatorOnly = app.signInClasses.get(key) === "own_credential";
      if (reachable.has(key) || operatorOnly) continue;
      const res = await app.inject({ method: route.method as "GET", url: concrete(route.url) });
      expect(res.statusCode, key).toBe(401);
      if (!route.url.startsWith("/mcp")) {
        expect(res.json(), key).toEqual({ error: SIGN_IN_REQUIRED_MESSAGE, code: "SIGN_IN_REQUIRED" });
      }
      refused += 1;
    }
    // Vacuous otherwise: the claim page, the search, the run log and the rest.
    expect(refused).toBeGreaterThan(150);
    for (const key of ["GET /claims/:claim_id", "GET /claims/search/:query", "GET /setup/features", "GET /sources/:source_id/document", "GET /runs/:run_id/steps", "POST /mcp"]) {
      expect(app.signInClasses.get(key), key).toBe("member");
    }
  });

  it("is refused before learning whether an address exists", async () => {
    const res = await app.inject({ url: "/no/such/route" });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe("SIGN_IN_REQUIRED");
  });

  it("reaches exactly the routes sign-in and the health check need", async () => {
    expect(Object.keys(OPEN_TO_ANYONE).sort()).toEqual([
      "GET /.well-known/oauth-authorization-server",
      "GET /.well-known/oauth-authorization-server/mcp",
      "GET /.well-known/oauth-protected-resource",
      "GET /.well-known/oauth-protected-resource/mcp",
      "GET /health",
      "GET /oauth/authorize",
      // Which version of Minerval the server runs, and nothing else (docs/releases.md).
      "GET /setup/version",
      "POST /oauth/register",
      "POST /oauth/token",
    ]);
    expect(Object.keys(OWN_CREDENTIAL)).toEqual([
      "POST /billing/webhook",
      // SNS's signed bounce notices, and the links in an email, whose token is the proof.
      "POST /email/sns",
      "POST /email/confirm/:token",
      "POST /email/unsubscribe/:token",
    ]);
    expect(Object.keys(SERVICE_WITHOUT_A_PERSON)).toEqual(["POST /users/provision"]);
    // The third is how the first person becomes the first administrator, before the deployment has a member.
    expect(Object.keys(SIGNED_IN).sort()).toEqual(["GET /permissions/mine", "GET /users/me", "POST /setup/first-administrator"]);

    // Every name in the lists is a route this app mounts.
    const mounted = new Set(app.routeCatalog.map((r) => routeKey(r.method, r.url)));
    for (const key of [OPEN_TO_ANYONE, OWN_CREDENTIAL, SERVICE_WITHOUT_A_PERSON, SIGNED_IN].flatMap(Object.keys)) {
      expect(mounted.has(key), key).toBe(true);
    }

    const health = await app.inject({ url: "/health" });
    expect(health.statusCode).toBe(200);
    const discovery = await app.inject({ url: "/.well-known/oauth-protected-resource/mcp" });
    expect(discovery.statusCode).toBe(200);
    // The routes that take a credential of their own check it themselves.
    const webhook = await app.inject({ method: "POST", url: "/billing/webhook", payload: {} });
    expect(webhook.statusCode).toBe(400);
    const operator = await app.inject({ method: "POST", url: "/operator/administrators", payload: { external_id: "oidc:x" } });
    expect(operator.statusCode).toBe(403);
    expect(operator.json().code).toBe("OPERATOR_KEY_REQUIRED");
  });

  it("is not let in by a made-up key, or by the web tier's key with nobody named", async () => {
    const fake = await app.inject({ url: `/claims/${UUID}`, headers: { "x-api-key": "made-up" } });
    expect(fake.statusCode).toBe(401);
    const nobody = await app.inject({ url: `/claims/${UUID}`, headers: { "x-api-key": SERVICE_KEY } });
    expect(nobody.statusCode).toBe(401);
    expect(nobody.json().code).toBe("SIGN_IN_REQUIRED");
    const unknown = await app.inject({
      url: `/claims/${UUID}`,
      headers: { "x-api-key": SERVICE_KEY, "x-acting-user": "oidc:never-signed-in" },
    });
    expect(unknown.statusCode).toBe(401);
  });

  it("gets the OAuth challenge from the MCP endpoint, so a client can find where to sign in", async () => {
    const res = await app.inject({ method: "POST", url: "/mcp", payload: {} });
    expect(res.statusCode).toBe(401);
    expect(String(res.headers["www-authenticate"])).toMatch(/resource_metadata=/);
  });
});

describe("an account that has signed in and holds nothing", () => {
  it("exists, is told who it is and that it holds nothing, and is served nothing else", async () => {
    const person = await signIn("newcomer");
    const me = await as(person, { url: "/users/me" });
    expect(me.statusCode).toBe(200);

    const mine = await as(person, { url: "/permissions/mine" });
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toMatchObject({
      account: { id: person.id, external_id: person.externalId },
      member: false,
      permissions: [],
      clearance: ["public"],
    });

    // A route with its own 403 schema refuses in the same words (POST /sources).
    const post = await as(person, { method: "POST", url: "/sources", payload: { url: "https://example.org/x" } });
    expect(post.statusCode).toBe(403);
    expect(post.json()).toEqual({ error: NOT_A_MEMBER_MESSAGE, code: "NOT_A_MEMBER" });
    for (const url of [`/claims/${UUID}`, "/claims", "/permissions", "/permissions/log", "/setup/features"]) {
      const res = await as(person, { url });
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toEqual({ error: NOT_A_MEMBER_MESSAGE, code: "NOT_A_MEMBER" });
    }
  });
});

describe("a second provider on an address an account holds", () => {
  it("is refused, though both vouched for it: a second provider would keep the last single sign-on's groups", async () => {
    const tag = randomUUID();
    const email = `bob-${tag}@example.com`;
    const provision = (externalId: string) =>
      app.inject({
        method: "POST",
        url: "/users/provision",
        headers: { "x-api-key": SERVICE_KEY },
        payload: { external_id: externalId, display_name: "Bob", email, email_verified: true, groups: [] },
      });
    expect((await provision(`oidc:bob-${tag}`)).statusCode).toBe(200);
    const second = await provision(`google:bob-${tag}`);
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe("EMAIL_HELD_BY_ANOTHER_SIGN_IN");
    expect(second.json().providers).toEqual(["oidc"]);
  });
});

describe("the first administrator", () => {
  it("is nobody until the person the setting names signs in", async () => {
    await signIn("someone-else");
    const [{ n }] = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM permission_grants`);
    expect(n).toBe(0);
  });

  it("is granted every permission on first sign-in, logged as made by the setting", async () => {
    admin = await signIn("first-admin", undefined, FIRST_ADMINISTRATOR);
    const rows = await rawQuery<{ permission: string; label: string | null; granted_via: string; granted_by: string | null }>(
      `SELECT permission, label, granted_via, granted_by FROM permission_grants WHERE account_id = $1`,
      [admin.id]
    );
    expect(rows.every((r) => r.granted_via === "first_administrator" && r.granted_by === null)).toBe(true);
    const held = rows.map((r) => (r.label ? `${r.permission}@${r.label}` : r.permission)).sort();
    expect(held).toEqual(expect.arrayContaining(["administer", "direct", "fund", "read@internal", "read@restricted", "read_sources@internal", "read_sources@partner-a"]));
    expect(held).not.toContain("read@public");
    // The organization itself is a party from setup, and the person who set the deployment up releases for it.
    const own = await rawQuery<{ name: string; holds: boolean }>(
      `SELECT p.name, EXISTS (SELECT 1 FROM permission_grants g WHERE g.party_id = p.id AND g.account_id = $1 AND g.permission = 'consent' AND g.removed_at IS NULL) AS holds
         FROM parties p WHERE p.is_own_organization`,
      [admin.id]
    );
    expect(own).toEqual([{ name: "This organization", holds: true }]);

    const mine = (await as(admin, { url: "/permissions/mine" })).json();
    expect(mine.member).toBe(true);
    expect(mine.permissions).toEqual(["direct", "consent", "fund", "read", "read_sources", "administer", "clear_providers", "support", "operate"]);
  });

  it("is established once: signing in again grants nothing more", async () => {
    const before = await rawQuery(`SELECT id FROM permission_grants`);
    await signIn("first-admin", undefined, FIRST_ADMINISTRATOR);
    expect((await rawQuery(`SELECT id FROM permission_grants`)).length).toBe(before.length);
  });

  it("stays established: the setting does nothing once an administrator has existed, even a removed one", async () => {
    const second = await signIn("second-admin");
    await grant(admin, { permission: "administer", account_id: second.id });
    const [own] = await rawQuery<{ id: string }>(
      `SELECT id FROM permission_grants WHERE account_id = $1 AND permission = 'administer'`,
      [admin.id]
    );
    const removed = await as(second, { method: "DELETE", url: `/permissions/grants/${own!.id}` });
    expect(removed.statusCode, removed.body).toBe(200);

    await signIn("first-admin", undefined, FIRST_ADMINISTRATOR);
    expect((await resolveStanding(admin.id)).grants.some((g) => g.permission === "administer")).toBe(false);

    // The operator key is the way back in, and its grant says so.
    const back = await app.inject({
      method: "POST",
      url: "/operator/administrators",
      headers: { "x-operator-key": OPERATOR_KEY },
      payload: { external_id: FIRST_ADMINISTRATOR },
    });
    expect(back.statusCode, back.body).toBe(201);
    expect(back.json().grant).toMatchObject({ permission: "administer", granted_via: "operator", granted_by: null });
  });
});

describe("grants", () => {
  it("make a member, with the clearance its reading grants add up to", async () => {
    await rawQuery(`INSERT INTO label_reads (label, reads) VALUES ('restricted', 'internal')`);
    const reader = await signIn("reader");
    await grant(admin, { permission: "read", account_id: reader.id, label: "restricted" });

    const mine = (await as(reader, { url: "/permissions/mine" })).json();
    expect(mine.member).toBe(true);
    expect(mine.permissions).toEqual(["read"]);
    // restricted reads internal; partner-a is read by nothing it holds.
    expect(mine.clearance).toEqual(["internal", "public", "restricted"]);
    // Opening raw sources is its own grant, label by label.
    expect(mine.raw_source_labels).toEqual(["public"]);

    expect((await as(reader, { url: "/permissions" })).statusCode).toBe(200);
  });

  it("put the clearance where a read can find it without being handed it", async () => {
    const reader = await signIn("context-reader");
    await grant(admin, { permission: "read", account_id: reader.id, label: "restricted" });
    const viaGet = await as(reader, { url: "/__clearance" });
    expect(viaGet.json().clearance).toEqual(["internal", "public", "restricted"]);
    const viaPost = await as(reader, { method: "POST", url: "/__clearance", payload: { some: "body" } });
    expect(viaPost.json().clearance).toEqual(["internal", "public", "restricted"]);

    // Over a real socket too, where the body arrives on its own events.
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${address}/__clearance`, {
      method: "POST",
      headers: { "x-api-key": SERVICE_KEY, "x-acting-user": reader.externalId, "content-type": "application/json" },
      body: JSON.stringify({ some: "body", padding: "x".repeat(50_000) }),
    });
    expect(((await res.json()) as { clearance: string[] }).clearance).toEqual(["internal", "public", "restricted"]);

    // Two requests at once keep their own.
    const other = await signIn("context-other");
    await grant(admin, { permission: "read", account_id: other.id, label: "partner-a" });
    const [a, b] = await Promise.all([as(reader, { url: "/__clearance" }), as(other, { url: "/__clearance" })]);
    expect(a.json().clearance).toEqual(["internal", "public", "restricted"]);
    expect(b.json().clearance).toEqual(["partner-a", "public"]);
    // Outside any request there is none, which reads as public alone.
    expect(currentClearance()).toEqual(["public"]);
  });

  it("reach an account through a group its sign-in carried, while that sign-in vouches for it", async () => {
    const staff = await signIn("staffer", ["staff", " analysts ", ""]);
    expect((await as(staff, { url: `/claims/${UUID}` })).statusCode).toBe(403);

    await grant(admin, { permission: "read", group: "staff", label: "internal" });
    const mine = (await as(staff, { url: "/permissions/mine" })).json();
    expect(mine).toMatchObject({ member: true, groups: ["analysts", "staff"], clearance: ["internal", "public"] });
    expect(mine.grants).toEqual([{ permission: "read", label: "internal", through_group: "staff" }]);

    // The next sign-in no longer carries the group: the grant no longer reaches them.
    await signIn("staffer", ["analysts"], staff.externalId);
    expect((await as(staff, { url: "/permissions/mine" })).json().member).toBe(false);

    // A sign-in older than SIGN_IN_VALID_HOURS vouches for nothing.
    await signIn("staffer", ["staff"], staff.externalId);
    expect((await as(staff, { url: "/permissions/mine" })).json().member).toBe(true);
    await rawQuery(`UPDATE account_groups SET asserted_at = now() - interval '13 hours' WHERE account_id = $1`, [staff.id]);
    const lapsed = (await as(staff, { url: "/permissions/mine" })).json();
    expect(lapsed).toMatchObject({ member: false, groups: [] });
  });

  it("reach an account through the verified email domain its sign-in carried, exactly, while that sign-in vouches for it", async () => {
    const domain = `dbtest-${randomUUID().slice(0, 8)}.example`;
    const worker = await signIn("domain-worker", undefined, undefined, domain);
    const outsider = await signIn("domain-outsider", undefined, undefined, `eu.${domain}`);
    const unverified = await signIn("domain-unverified", undefined, undefined, null);

    // Before any grant, a person who holds nothing is told which domains are let in: none.
    const before = (await as(worker, { url: "/permissions/mine" })).json();
    expect(before).toMatchObject({ member: false, email_domain: domain, email_domains_let_in: [] });

    // Granted with capitals and an @: stored as the bare lower-case domain.
    const made = await grant(admin, { permission: "read", email_domain: `@${domain.toUpperCase()}`, label: "internal" });
    const [row] = await rawQuery<{ email_domain: string }>(`SELECT email_domain FROM permission_grants WHERE id = $1`, [made.id]);
    expect(row!.email_domain).toBe(domain);

    const mine = (await as(worker, { url: "/permissions/mine" })).json();
    expect(mine).toMatchObject({ member: true, email_domain: domain, clearance: ["internal", "public"] });
    expect(mine.grants).toEqual([{ permission: "read", label: "internal", through_email_domain: domain }]);
    expect(mine.email_domains_let_in).toBeUndefined();

    // A subdomain is not the domain, and a sign-in that vouched for none gets nothing.
    const sub = (await as(outsider, { url: "/permissions/mine" })).json();
    expect(sub).toMatchObject({ member: false, email_domain: `eu.${domain}` });
    expect(sub.email_domains_let_in).toContain(domain);
    expect((await as(unverified, { url: "/permissions/mine" })).json()).toMatchObject({ member: false, email_domain: null });

    // The administrators see the domain on the grant, on the account, and in the log.
    const grants = (await as(admin, { url: "/permissions/grants" })).json().grants as Array<{ id: string; email_domain: string | null }>;
    expect(grants.find((g) => g.id === made.id)?.email_domain).toBe(domain);
    const accounts = (await as(admin, { url: `/permissions/accounts?q=domain-worker` })).json().accounts;
    expect(accounts[0].email_domain).toMatchObject({ name: domain, current: true });
    const log = (await as(admin, { url: `/permissions/log?q=${domain}` })).json().entries;
    expect(log[0]).toMatchObject({ event: "granted", email_domain: domain, permission: "read" });

    // The next sign-in vouches for no domain: the grant no longer reaches them.
    await signIn("domain-worker", undefined, worker.externalId, null);
    expect((await as(worker, { url: "/permissions/mine" })).json().member).toBe(false);

    // A sign-in older than SIGN_IN_VALID_HOURS vouches for nothing.
    await signIn("domain-worker", undefined, worker.externalId, domain);
    expect((await as(worker, { url: "/permissions/mine" })).json().member).toBe(true);
    await rawQuery(`UPDATE account_email_domains SET asserted_at = now() - interval '13 hours' WHERE account_id = $1`, [worker.id]);
    expect((await as(worker, { url: "/permissions/mine" })).json()).toMatchObject({ member: false, email_domain: null });

    // A sign-in that says nothing of a domain leaves the last one as it was.
    await signIn("domain-worker", undefined, worker.externalId, domain);
    await signIn("domain-worker", undefined, worker.externalId);
    expect((await as(worker, { url: "/permissions/mine" })).json().member).toBe(true);

    // Removed, it reaches nobody.
    expect((await as(admin, { method: "DELETE", url: `/permissions/grants/${made.id}` })).statusCode).toBe(200);
    expect((await as(worker, { url: "/permissions/mine" })).json().member).toBe(false);
  });

  it("are refused when malformed, unknown, or already held", async () => {
    const person = await signIn("grantee");
    const post = (payload: Record<string, unknown>) => as(admin, { method: "POST", url: "/permissions/grants", payload });
    expect((await post({ permission: "read", account_id: person.id })).json().code).toBe("INVALID_SCOPE");
    expect((await post({ permission: "fund", account_id: person.id, label: "internal" })).json().code).toBe("INVALID_SCOPE");
    expect((await post({ permission: "read", account_id: person.id, label: "no-such" })).json().code).toBe("UNKNOWN_LABEL");
    expect((await post({ permission: "consent", account_id: person.id, party_id: UUID })).json().code).toBe("UNKNOWN_PARTY");
    expect((await post({ permission: "fund" })).json().code).toBe("INVALID_SUBJECT");
    expect((await post({ permission: "fund", account_id: person.id, group: "g" })).json().code).toBe("INVALID_SUBJECT");
    expect((await post({ permission: "fund", group: "g", email_domain: "example.com" })).json().code).toBe("INVALID_SUBJECT");
    for (const bad of ["example", "not a domain", "person@example.com", "-x.example.com", "*.example.com"]) {
      const res = await post({ permission: "fund", email_domain: bad });
      expect(res.statusCode, bad).toBe(400);
      expect(res.json().code, bad).toBe("INVALID_EMAIL_DOMAIN");
    }
    expect((await post({ permission: "fund", account_id: UUID })).json().code).toBe("UNKNOWN_ACCOUNT");
    expect((await post({ permission: "fund", account_id: person.id })).statusCode).toBe(201);
    const again = await post({ permission: "fund", account_id: person.id });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("ALREADY_HELD");
  });

  it("are made and removed only by an administrator, from a signed-in session", async () => {
    const person = await signIn("not-an-admin");
    await grant(admin, { permission: "fund", account_id: person.id });
    const byMember = await as(person, { method: "POST", url: "/permissions/grants", payload: { permission: "fund", group: "x" } });
    expect(byMember.statusCode).toBe(403);
    expect(byMember.json()).toMatchObject({ code: "PERMISSION_REQUIRED", permission: "administer" });
    expect((await as(person, { url: "/permissions/grants" })).statusCode).toBe(403);
    expect((await as(person, { url: "/permissions/accounts" })).statusCode).toBe(403);
    expect((await as(person, { url: "/parties" })).statusCode).toBe(403);
    expect((await as(person, { url: "/labels" })).statusCode).toBe(403);
    // A person who directs names the party whose material a source or a set of files is, so they read the
    // parties by name and nothing else of them.
    const director = await signIn("a-director-reading-parties");
    await grant(admin, { permission: "direct", account_id: director.id });
    const named = await as(director, { url: "/parties" });
    expect(named.statusCode).toBe(200);
    for (const party of named.json().parties) expect(Object.keys(party).sort()).toEqual(["id", "is_own_organization", "name"]);

    // The administrator's own API key reads, and cannot write.
    const key = await createApiKey({ userId: admin.id, name: "dbtest admin key" });
    const headers = { "x-api-key": key.plaintext };
    expect((await app.inject({ url: "/permissions/grants", headers })).statusCode).toBe(200);
    const byKey = await app.inject({ method: "POST", url: "/permissions/grants", headers, payload: { permission: "fund", group: "x" } });
    expect(byKey.statusCode).toBe(403);
    expect(byKey.json().code).toBe("SESSION_REQUIRED");
  });

  it("are never deleted: a removal marks the row, and the last administrator cannot be removed", async () => {
    const person = await signIn("removed-later");
    const made = await grant(admin, { permission: "direct", account_id: person.id });
    expect((await resolveStanding(person.id)).member).toBe(true);

    const removed = await as(admin, { method: "DELETE", url: `/permissions/grants/${made.id}` });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().grant).toMatchObject({ id: made.id, removed_by: { id: admin.id } });
    expect(removed.json().grant.removed_at).toBeTruthy();
    expect((await resolveStanding(person.id)).member).toBe(false);
    const [row] = await rawQuery<{ removed_at: Date | null }>(`SELECT removed_at FROM permission_grants WHERE id = $1`, [made.id]);
    expect(row!.removed_at).not.toBeNull();
    expect((await as(admin, { method: "DELETE", url: `/permissions/grants/${made.id}` })).json().code).toBe("ALREADY_REMOVED");
    // Held again later is a new row; the old one stays as it was.
    await grant(admin, { permission: "direct", account_id: person.id });

    const live = await rawQuery<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM permission_grants WHERE permission = 'administer' AND removed_at IS NULL`
    );
    for (const g of live.filter((g) => g.account_id !== admin.id)) {
      expect((await as(admin, { method: "DELETE", url: `/permissions/grants/${g.id}` })).statusCode).toBe(200);
    }
    const last = live.find((g) => g.account_id === admin.id)!;
    const refused = await as(admin, { method: "DELETE", url: `/permissions/grants/${last.id}` });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("LAST_ADMINISTRATOR");
  });
});

describe("what a permission guards", () => {
  it("is written on the routes, one place each", () => {
    const guarded = Object.fromEntries(
      app.routeCatalog.filter((r) => r.permissions.length > 0).map((r) => [routeKey(r.method, r.url), r.permissions])
    );
    expect(guarded).toEqual({
      "POST /grant-conversations": ["direct"],
      "POST /grant-conversations/:id/messages": ["direct"],
      "POST /grants": ["direct", "fund"],
      "POST /grants/:id/approve": ["direct"],
      "POST /correspondents/:id/poke": ["direct"],
      "POST /common-notes/:id/decision": ["direct"],
      "POST /sources": ["direct"],
      "POST /eval-sessions": ["fund"],
      "POST /experiment-sessions": ["fund"],
      "POST /claims/:claim_id/stated-views": ["direct"],
      "POST /releases": ["direct"],
      "POST /releases/:release_id/end": ["direct"],
      "POST /releases/:release_id/pages/:page_id/hold": ["direct"],
      "POST /releases/:release_id/pages/:page_id/commission": ["fund"],
      "GET /gate/queue": ["consent"],
      "POST /gate/decisions": ["consent"],
      "POST /gate/offers": ["direct"],
      "PUT /gates/:gate_id": ["administer"],
      "PUT /redaction-policies": ["administer"],
      "POST /outbound/send": ["direct"],
      "POST /outbound/packages/:package_id/file": ["direct"],
      "POST /outbound/proposals": ["direct"],
      "POST /outbound/registration": ["administer"],
      "POST /outbound/registration/send": ["administer"],
      "POST /outside/connection": ["administer"],
      "DELETE /outside/connection": ["administer"],
      "POST /outside/connection/key": ["administer"],
      "POST /outside/connection/by-hand": ["administer"],
      "PUT /outside/naming": ["administer"],
      "POST /mirror/follow": ["administer"],
      "POST /mirror/pause": ["administer"],
      "POST /mirror/check": ["administer"],
      "POST /mirror/feed-keys/read": ["administer"],
      "POST /mirror/feed-keys/:key_id/accept": ["administer"],
      // Acts on the public graph in the organization's name take the permission the deployment names for them (PUBLIC_ACTS_BY, `direct` unless set).
      "GET /outside/mandates/conversations": ["direct"],
      "GET /outside/mandates/conversations/:conversation_id": ["direct"],
      "GET /outside/assistant/conversations": ["direct"],
      "GET /outside/assistant/conversations/:conversation_id": ["direct"],
      "POST /outside/assistant/conversations": ["direct"],
      "POST /outside/assistant/conversations/:conversation_id/messages": ["direct"],
      "POST /outside/assistant/conversations/:conversation_id/held/:action_id": ["direct"],
      "POST /outside/assistant/conversations/:conversation_id/stop": ["direct"],
      "POST /outside/requests/:public_request_id/adopt": ["direct"],
      "POST /outside/requests/:public_request_id/pass": ["direct"],
      "DELETE /outside/requests/:public_request_id/pass": ["direct"],
      "POST /outside/requests/adopted/:adoption_id/take-up": ["direct"],
      "POST /outside/requests/adopted/:adoption_id/decline": ["direct"],
      "POST /outside/mandates": ["direct"],
      "POST /outside/mandates/conversations/:conversation_id/messages": ["direct"],
      "POST /outside/mandates/conversations/:conversation_id/fund": ["direct"],
      "POST /outside/mandates/:mandate_id/back": ["direct"],
      "POST /outside/nodes/:node_id/fund": ["direct"],
      "POST /outside/nodes/:node_id/raise": ["direct"],
      "POST /grant-conversations/:id/fund": ["fund"],
      "POST /grants/:id/topup": ["fund"],
      "POST /mandates/:id/contribute": ["fund"],
      "POST /claims/:claim_id/order": ["fund"],
      "POST /claims/:claim_id/contribute": ["fund"],
      "POST /claims/:claim_id/decompose": ["fund"],
      "POST /claims/:claim_id/fund": ["fund"],
      "POST /requests/:request_id/adopt": ["direct"],
      "POST /requests/:request_id/contribute": ["fund"],
      "POST /budget-jobs/:id/topup": ["fund"],
      "GET /permissions/grants": ["administer"],
      "POST /permissions/grants": ["administer"],
      "DELETE /permissions/grants/:grant_id": ["administer"],
      "GET /permissions/accounts": ["administer"],
      "POST /parties": ["administer"],
      "PUT /sources/:source_id/party": ["administer"],
      "GET /labels": ["administer"],
      "POST /labels": ["administer"],
      "POST /labels/:label/reads": ["administer"],
      "DELETE /labels/:label/reads/:reads": ["administer"],
      // A label's face, by which work is asked of it from below (tests/db/work-from-below.test.ts).
      "GET /labels/faces": ["administer"],
      "PUT /labels/:label/face": ["administer"],
      "DELETE /labels/:label/face/:at": ["administer"],
      "PUT /labels/:label/providers": ["clear_providers"],
      "POST /asks": ["fund"],
      // Connections to an organization's systems (tests/db/connections.test.ts).
      "GET /connections": ["administer"],
      "GET /connections/:connection_id": ["administer"],
      "GET /connections/:connection_id/calls": ["administer"],
      "GET /connections/:connection_id/writes": ["administer"],
      "POST /connections": ["administer"],
      "PATCH /connections/:connection_id": ["administer"],
      "POST /connections/:connection_id/look": ["administer"],
      "POST /connections/:connection_id/writes/:call_id/decision": ["administer"],
      "PUT /connections/:connection_id/tools": ["administer"],
      "PUT /connections/:connection_id/credential": ["administer"],
      "DELETE /connections/:connection_id/credential": ["administer"],
      // Sets of files for the agents to read (tests/db/file-sets.test.ts).
      "POST /file-sets": ["direct"],
      "PUT /file-sets/:file_set_id/files/*": ["direct"],
      "POST /file-sets/:file_set_id/close": ["direct"],
      "PATCH /file-sets/:file_set_id": ["direct"],
      // Registering a directory decides what label files already on the
      // deployment's disk get, which is an administrator's to decide.
      "POST /file-sets/register": ["administer"],
      "POST /file-sets/:file_set_id/rehash": ["administer"],
      "POST /standing-mandates/:name": ["administer"],
      "GET /usage-reports/outgoing": ["administer"],
      "POST /usage-reports/outgoing/send": ["administer"],
      // The setup checklist (tests/db/setup-checklist.test.ts).
      "GET /setup/checklist": ["administer"],
      // The deployment's settings (tests/db/settings.test.ts).
      "GET /settings": ["administer"],
      "GET /settings/file": ["administer"],
      "PUT /settings/:key": ["administer"],
      "DELETE /settings/:key": ["administer"],
      "POST /setup/restart": ["administer"],
      "PATCH /parties/:id": ["administer"],
      // A deployment's own copy of the list of Minerval's releases (tests/db/product-releases.test.ts).
      "POST /setup/releases/upload": ["administer"],
      "POST /setup/releases/steps": ["administer"],
      // Supporting accounts (tests/db/support.test.ts, docs/support.md).
      "GET /support/accounts": ["support"],
      "GET /support/accounts/:account_id": ["support"],
      "GET /support/accounts/:account_id/ledger": ["support"],
      "GET /support/accounts/:account_id/purchases": ["support"],
      "GET /support/accounts/:account_id/work": ["support"],
      "GET /support/accounts/:account_id/credentials": ["support"],
      "GET /support/accounts/:account_id/contributions": ["support"],
      "GET /support/accounts/:account_id/acts": ["support"],
      "GET /support/ceilings": ["support"],
      "POST /support/accounts/:account_id/corrections": ["support"],
      "POST /support/accounts/:account_id/jobs/:job_id/release": ["support"],
      "POST /support/accounts/:account_id/orders/:order_id/release": ["support"],
      "POST /support/accounts/:account_id/purchases/:session_id/fulfil": ["support"],
      "POST /support/accounts/:account_id/api-keys/:key_id/revoke": ["support"],
      "POST /support/accounts/:account_id/oauth-grants/:grant_id/revoke": ["support"],
      "POST /support/accounts/:account_id/hold": ["support"],
      "POST /support/accounts/:account_id/hold/lift": ["support"],
      "GET /support/help-requests": ["support"],
      "GET /support/help-requests/:id/shared": ["support"],
      "POST /support/help-requests/:id/hand-over": ["support"],
      // Operating support and reports (tests/db/operations.test.ts, docs/operating.md).
      "GET /operate/overview": ["operate"],
      "GET /operate/reports": ["operate"],
      "GET /operate/reports/:id": ["operate"],
      "PATCH /operate/reports/:id": ["operate"],
      "GET /operate/supporters": ["operate"],
      "POST /operate/supporters": ["operate"],
      "DELETE /operate/supporters/:grant_id": ["operate"],
      "GET /operate/corrections": ["operate"],
    });
    // The routes that any one of several permissions opens: the reads of
    // the file sets, for a person who directs, who uploads sets, or an
    // administrator, who registers directories as sets.
    expect(
      Object.fromEntries(
        app.routeCatalog.filter((r) => (r.anyPermissions ?? []).length > 0).map((r) => [routeKey(r.method, r.url), r.anyPermissions])
      )
    ).toEqual({
      "GET /file-sets": [["direct", "administer"]],
      "GET /file-sets/:file_set_id": [["direct", "administer"]],
      "GET /file-sets/:file_set_id/files": [["direct", "administer"]],
      "GET /file-sets/:file_set_id/commands": [["direct", "administer"]],
      // The parties, in full for an administrator and by name for a person who directs.
      "GET /parties": [["administer", "direct"]],
      // Which providers each label may be sent to: for an administrator, and for whoever clears them.
      "GET /labels/providers": [["administer", "clear_providers"]],
      // The deployment's sources, for whoever adds them and for an administrator, who says whose material each is.
      "GET /sources": [["direct", "administer"]],
    });
  });

  it("refuses a member who lacks it, naming it, and lets through one who holds it", async () => {
    const reader = await signIn("reads-only");
    await grant(admin, { permission: "read", account_id: reader.id, label: "internal" });

    const fund = await as(reader, { method: "POST", url: `/mandates/${UUID}/contribute`, payload: { owls: 1 } });
    expect(fund.statusCode).toBe(403);
    expect(fund.json()).toEqual({
      error:
        "This needs the permission to fund work, which this account does not hold. " +
        "An administrator of this deployment grants it.",
      code: "PERMISSION_REQUIRED",
      permission: "fund",
    });
    const direct = await as(reader, { method: "POST", url: `/grants/${UUID}/approve` });
    expect(direct.json()).toMatchObject({ code: "PERMISSION_REQUIRED", permission: "direct" });
    const source = await as(reader, { method: "POST", url: "/sources", payload: { url: "https://example.org/a" } });
    expect(source.json()).toMatchObject({ code: "PERMISSION_REQUIRED", permission: "direct" });

    await grant(admin, { permission: "fund", account_id: reader.id });
    await grant(admin, { permission: "direct", account_id: reader.id });
    // Past the guard, the route's own answer: there is no such mandate.
    expect((await as(reader, { method: "POST", url: `/mandates/${UUID}/contribute`, payload: { owls: 1 } })).statusCode).toBe(404);
    expect((await as(reader, { method: "POST", url: `/grants/${UUID}/approve` })).statusCode).toBe(404);
  });

  it("never stands between a person and their own money: withdrawing and cancelling ask for no permission", async () => {
    const reader = await signIn("withdraws");
    await grant(admin, { permission: "read", account_id: reader.id, label: "internal" });
    for (const url of [`/mandates/${UUID}/withdraw`, `/grants/${UUID}/cancel`, `/budget-jobs/${UUID}/cancel`]) {
      const res = await as(reader, { method: "POST", url, payload: {} });
      expect(res.json().code, url).not.toBe("PERMISSION_REQUIRED");
      expect(res.statusCode, url).not.toBe(403);
    }
  });
});

describe("parties and labels", () => {
  it("adds parties, one of them the organization itself, and says whose material a source is", async () => {
    const own = await as(admin, { method: "POST", url: "/parties", payload: { name: "Halden  Evaluations", is_own_organization: true } });
    expect(own.statusCode, own.body).toBe(201);
    expect(own.json().party).toMatchObject({ name: "Halden Evaluations", is_own_organization: true });
    const second = await as(admin, { method: "POST", url: "/parties", payload: { name: "Another", is_own_organization: true } });
    expect(second.json().code).toBe("OWN_ORGANIZATION_EXISTS");
    const orrin = (await as(admin, { method: "POST", url: "/parties", payload: { name: "Orrin Labs" } })).json().party;
    expect((await as(admin, { method: "POST", url: "/parties", payload: { name: "orrin labs" } })).json().code).toBe("NAME_TAKEN");
    expect((await as(admin, { url: "/parties" })).json().parties.map((p: { name: string }) => p.name)).toEqual([
      "Halden Evaluations",
      "Orrin Labs",
    ]);

    const source = await getOrCreateSource({ url: `https://example.org/members-only/${randomUUID()}`, title: "A report" });
    const set = await as(admin, { method: "PUT", url: `/sources/${source.id}/party`, payload: { party_id: orrin.id } });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json()).toMatchObject({ source_id: source.id, party: { id: orrin.id, name: "Orrin Labs" } });
    const moved = await as(admin, { method: "PUT", url: `/sources/${source.id}/party`, payload: { party_id: own.json().party.id } });
    expect(moved.statusCode).toBe(200);
    const events = await rawQuery<{ detail: Record<string, string | null> }>(
      `SELECT detail FROM administrative_events WHERE action = 'source_party_set' AND detail->>'source_id' = $1 ORDER BY created_at`,
      [source.id]
    );
    expect(events.map((e) => e.detail)).toEqual([
      { source_id: source.id, party_id: orrin.id, previous_party_id: null },
      { source_id: source.id, party_id: own.json().party.id, previous_party_id: orrin.id },
    ]);
    expect((await as(admin, { method: "PUT", url: `/sources/${UUID}/party`, payload: { party_id: orrin.id } })).statusCode).toBe(404);

    // The source's own reads say nothing of it yet.
    const facts = await as(admin, { url: `/sources/${source.id}` });
    expect(facts.statusCode).toBe(200);
    expect(facts.body).not.toMatch(/party_id|sensitivity_label/);

    // Release is held for one party.
    const reviewer = await signIn("orrin-reviewer");
    await grant(admin, { permission: "consent", account_id: reviewer.id, party_id: orrin.id });
    expect((await as(reviewer, { url: "/permissions/mine" })).json().grants).toEqual([
      { permission: "consent", party: { id: orrin.id, name: "Orrin Labs" } },
    ]);
  });

  it("defines labels and which reads which, and never lets public read anything", async () => {
    const name = `l${randomUUID().slice(0, 8)}`;
    definedLabels.push(name);
    const made = await as(admin, { method: "POST", url: "/labels", payload: { name, description: "For a test.", reads: ["internal", "public"] } });
    expect(made.statusCode, made.body).toBe(201);
    const label = made.json().labels.find((l: { name: string }) => l.name === name);
    expect(label.reads).toEqual(["internal", "public"]);
    expect(made.json().labels[0].name).toBe("public");

    expect((await as(admin, { method: "POST", url: "/labels", payload: { name, description: "Again." } })).json().code).toBe("LABEL_EXISTS");
    expect((await as(admin, { method: "POST", url: "/labels", payload: { name: "Not A Name", description: "x" } })).statusCode).toBe(400);
    const open = await as(admin, { method: "POST", url: "/labels/public/reads", payload: { reads: "internal" } });
    expect(open.statusCode).toBe(400);
    expect(open.json().code).toBe("PUBLIC_READS_NOTHING");
    expect((await as(admin, { method: "POST", url: `/labels/${name}/reads`, payload: { reads: name } })).json().code).toBe("READS_ITSELF");
    expect((await as(admin, { method: "POST", url: `/labels/${name}/reads`, payload: { reads: "nope" } })).json().code).toBe("UNKNOWN_LABEL");

    expect((await as(admin, { method: "POST", url: `/labels/${name}/reads`, payload: { reads: "partner-a" } })).statusCode).toBe(201);
    expect((await as(admin, { method: "POST", url: `/labels/${name}/reads`, payload: { reads: "partner-a" } })).json().code).toBe("ALREADY_READS");
    expect((await as(admin, { method: "DELETE", url: `/labels/${name}/reads/partner-a` })).statusCode).toBe(200);
    expect((await as(admin, { method: "DELETE", url: `/labels/${name}/reads/partner-a` })).json().code).toBe("NOT_READ");

    const actions = await rawQuery<{ action: string }>(
      `SELECT action FROM administrative_events WHERE detail->>'label' = $1 ORDER BY created_at, id`,
      [name]
    );
    expect(actions.map((a) => a.action).sort()).toEqual(
      ["label_defined", "label_read_added", "label_read_added", "label_read_added", "label_read_removed"].sort()
    );

    // A read grant at the new label reaches what it reads, and what that reads.
    const reader = await signIn("new-label-reader");
    await grant(admin, { permission: "read", account_id: reader.id, label: name });
    expect((await resolveStanding(reader.id)).clearance).toEqual([name, "internal", "public"].sort());
  });
});

describe("the log", () => {
  it("is open to every member, and withholds only the names a reader is not entitled to", async () => {
    const [orrin] = await rawQuery<{ id: string }>(`SELECT id FROM parties WHERE name = 'Orrin Labs'`);
    const outsider = await signIn("log-reader");
    await grant(admin, { permission: "read", account_id: outsider.id, label: "internal" });
    const subject = await signIn("log-subject");
    await grant(admin, { permission: "read", account_id: subject.id, label: "partner-a" });
    await grant(admin, { permission: "consent", account_id: subject.id, party_id: orrin!.id });

    type Entry = Record<string, unknown>;
    const entriesFor = async (person: Person) =>
      (await as(person, { url: "/permissions/log?limit=500" })).json().entries as Entry[];

    const seen = await entriesFor(outsider);
    const about = seen.filter((e) => e.account === "log-subject");
    // That the grants happened, to whom, by whom and when is shown.
    expect(about.map((e) => `${e.event}:${e.permission}`).sort()).toEqual(["granted:consent", "granted:read"]);
    expect(about.every((e) => e.by === "first-admin" && typeof e.at === "string")).toBe(true);
    // The label they are not cleared for and the outside party's name are not.
    expect(about.find((e) => e.permission === "read")!.label).toEqual({ withheld: true });
    expect(about.find((e) => e.permission === "consent")!.party).toEqual({ withheld: true });
    // Their own label is named, and so is the organization itself.
    expect(seen.find((e) => e.account === "log-reader")!.label).toBe("internal");
    expect(JSON.stringify(seen)).not.toContain("Orrin Labs");
    expect(JSON.stringify(seen)).not.toContain("partner-a");
    expect(seen.some((e) => e.event === "party_added" && e.party === "Halden Evaluations")).toBe(true);
    // Nothing in it identifies a person beyond a display name.
    expect(JSON.stringify(seen)).not.toMatch(/oidc:|external_id|@/);

    // The first administrator's own grants say how they came to be.
    expect(seen.some((e) => e.event === "granted" && e.via === "first_administrator" && e.by === null)).toBe(true);
    expect(seen.some((e) => e.event === "removed")).toBe(true);
    // Newest first.
    const times = seen.map((e) => Date.parse(e.at as string));
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    // The holder of consent for a party is shown its name; an administrator, everything.
    const own = await entriesFor(subject);
    expect(own.find((e) => e.account === "log-subject" && e.permission === "consent")!.party).toBe("Orrin Labs");
    const all = await entriesFor(admin);
    expect(JSON.stringify(all)).not.toContain("withheld");

    const page = (await as(outsider, { url: `/permissions/log?limit=2&before=${encodeURIComponent(seen[1]!.at as string)}` })).json().entries as Entry[];
    expect(page.length).toBe(2);
    expect(Date.parse(page[0]!.at as string)).toBeLessThan(Date.parse(seen[1]!.at as string));
  });
});

describe("the log, filtered", () => {
  it("is kept to a kind, an actor and a text before the limit, and names a source only to a reader of its label", async () => {
    const { withSystemClearance } = await import("../../src/db/clearance.js");
    const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test files a source at a label and removes it.", fn);
    const [orrin] = await rawQuery<{ id: string }>(`SELECT id FROM parties WHERE name = 'Orrin Labs'`);
    const reader = await signIn("filters-the-log");
    await grant(admin, { permission: "read", account_id: reader.id, label: "internal" });
    type Entry = Record<string, unknown>;
    const log = async (person: Person, query: string) => {
      const res = await as(person, { url: `/permissions/log?${query}` });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { entries: Entry[]; next_before: string | null };
    };

    // A source at a label the reader does not read, said to be Orrin's.
    const source = await getOrCreateSource({ url: `https://example.org/members-only-log/${randomUUID()}`, title: "The restricted survey" });
    await system(() => rawQuery(`UPDATE sources SET sensitivity_label = 'restricted' WHERE id = $1`, [source.id]));
    try {
      expect((await as(admin, { method: "PUT", url: `/sources/${source.id}/party`, payload: { party_id: orrin!.id } })).statusCode).toBe(200);

      // Every entry carries its kind.
      const all = (await log(reader, "limit=500")).entries;
      expect(all.every((e) => typeof e.type === "string")).toBe(true);
      expect(all.find((e) => e.event === "granted")!.type).toBe("access");
      expect(all.find((e) => e.event === "party_added")!.type).toBe("parties");

      // By kind, before the limit: one entry of a kind, though newer entries of other kinds abound.
      const parties = await log(reader, "type=parties&limit=1");
      expect(parties.entries).toHaveLength(1);
      expect(parties.entries[0]!.event).toBe("source_party_set");
      expect(parties.next_before).toBe(parties.entries[0]!.at);
      const both = (await log(reader, "type=access,labels&limit=500")).entries;
      expect(both.length).toBeGreaterThan(0);
      expect(new Set(both.map((e) => e.type))).toEqual(new Set(["access", "labels"]));
      expect((await as(reader, { url: "/permissions/log?type=nonsense" })).statusCode).toBe(400);

      // The source's title, to a reader of its label only.
      expect(parties.entries[0]!.source_id).toBe(source.id);
      expect(parties.entries[0]!.source_title).toEqual({ withheld: true });
      const forAdmin = (await log(admin, "type=parties&limit=1")).entries[0]!;
      expect(forAdmin.source_title).toBe("The restricted survey");

      // By who acted: an account by its id, or what acts where no person does.
      const byAdmin = (await log(reader, `by=${admin.id}&limit=500`)).entries;
      expect(byAdmin.length).toBeGreaterThan(0);
      expect(byAdmin.every((e) => e.by === "first-admin")).toBe(true);
      const bySetting = (await log(reader, "by=first_administrator&limit=500")).entries;
      expect(bySetting.length).toBeGreaterThan(0);
      expect(bySetting.every((e) => e.by === null && e.via === "first_administrator")).toBe(true);
      expect((await log(reader, `by=${randomUUID()}`)).entries).toEqual([]);
      expect((await log(reader, "by=someone")).entries).toEqual([]);

      // By text, in the words the reader is shown: never a withheld name.
      const named = (await log(reader, "q=FILTERS-THE-LOG&limit=500")).entries;
      expect(named.length).toBeGreaterThan(0);
      expect(named.every((e) => e.account === "filters-the-log")).toBe(true);
      expect((await log(reader, "q=restricted survey")).entries).toEqual([]);
      expect((await log(reader, "q=Orrin Labs")).entries).toEqual([]);
      expect((await log(admin, "q=Orrin Labs")).entries.length).toBeGreaterThan(0);
      expect((await log(admin, "q=restricted survey")).entries.map((e) => e.event)).toEqual(["source_party_set"]);
      const nothing = await log(reader, "q=no entry says this");
      expect(nothing).toEqual({ entries: [], next_before: null });
    } finally {
      await rawQuery(`UPDATE sources SET party_id = NULL WHERE id = $1`, [source.id]);
      await system(() => rawQuery(`DELETE FROM sources WHERE id = $1`, [source.id]));
    }
  });
});

describe("an MCP caller and the Assistant", () => {
  it("are offered only the tools the person's permissions allow, and the Assistant is told why", async () => {
    const reader = await signIn("assistant-user");
    await grant(admin, { permission: "read", account_id: reader.id, label: "internal" });

    const limited = await openAccountTools(app, assistantAuth({ id: reader.id, externalId: reader.externalId }), "t1");
    const names = limited.definitions.map((d) => d.name);
    for (const tool of ["fund_mandate", "fund_grant", "order_assessment", "start_grant_conversation", "submit_source", "list_permission_grants", "list_labels"]) {
      expect(names, tool).not.toContain(tool);
    }
    for (const tool of ["search_claims", "get_claim", "propose_claim", "withdraw_from_mandate", "cancel_grant", "get_my_permissions", "get_permission_log", "list_permissions"]) {
      expect(names, tool).toContain(tool);
    }
    expect(limited.withheld!.map((w) => `${w.tool}:${w.permission}`)).toEqual(expect.arrayContaining([
      "fund_mandate:fund",
      "start_grant_conversation:direct",
      "list_parties:administer",
    ]));
    // A tool that is offered works: the call carries the standing it was opened with.
    const mine = await limited.call("get_my_permissions", {});
    expect(mine.isError).toBe(false);
    expect(JSON.parse(mine.text)).toMatchObject({ member: true, permissions: ["read"] });

    const note = permissionsNote(limited.withheld!);
    expect(note).toContain("your user does not hold all of them");
    expect(note).toMatch(/Without the permission to direct the graph: .*start_grant_conversation/);
    expect(note).toMatch(/Without the permission to fund work: .*fund_mandate/);
    expect(note).toMatch(/Without the permission to administer the deployment: .*list_permission_grants/);
    expect(note).toMatch(/Without the permission to consent for one party: get_gate_queue, decide_at_gate/);
    expect(note).not.toMatch(/read at a label/);
    await limited.close();

    await grant(admin, { permission: "fund", account_id: reader.id });
    await grant(admin, { permission: "direct", account_id: reader.id });
    const wider = await openAccountTools(app, assistantAuth({ id: reader.id, externalId: reader.externalId }), "t2");
    expect(wider.definitions.map((d) => d.name)).toEqual(expect.arrayContaining(["fund_mandate", "start_grant_conversation", "submit_source"]));
    // Releasing is granted for one party, and this person holds it for none.
    expect(wider.withheld!.every((w) => ["administer", "consent", "support", "operate"].includes(w.permission))).toBe(true);
    await wider.close();

    const everything = await openAccountTools(app, assistantAuth({ id: admin.id, externalId: admin.externalId }), "t3");
    expect(everything.withheld).toEqual([]);
    expect(permissionsNote(everything.withheld!)).toBe("");
    // No one is offered a tool that changes who may do what: those take a session.
    const all = everything.definitions.map((d) => d.name);
    expect(all.filter((n) => /grant_permission|remove_permission|add_party|define_label|set_source_party/.test(n))).toEqual([]);
    expect(all).toEqual(expect.arrayContaining(["list_permission_grants", "list_accounts", "list_parties", "list_labels"]));
    await everything.close();
  });

  it("decides every members-only route: the reads are tools, the writes are excluded with the reason", () => {
    const mine = app.routeCatalog
      .map((r) => routeKey(r.method, r.url))
      .filter((key) => /^\S+ \/(permissions|parties|labels)(\/|$)|\/party$|^POST \/operator\/administrators$/.test(key));
    expect(mine.length).toBe(22);
    for (const key of mine) {
      const isRead = key.startsWith("GET ");
      expect(key in ROUTE_TOOLS, key).toBe(isRead);
      expect(key in MCP_EXCLUDED_ROUTES, key).toBe(!isRead);
    }
  });
});

describe("release a page to readers who do not read its label, over HTTP", () => {
  it("is asked for by a person who directs, read on the other side in fixed words, and released only by a holder of release", async () => {
    const { withSystemClearance } = await import("../../src/db/clearance.js");
    const { runAtLabel, withAgent } = await import("../../src/llm/usage-context.js");
    const { executeRedactorTool } = await import("../../src/llm/tools/redactor-tools.js");
    const { executeAuditTool } = await import("../../src/llm/tools/audit-tools.js");
    const { ensureEnforcement } = await import("../../src/db/enforcement.js");
    await ensureEnforcement();
    const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);
    const SECRET = "the vault code 9931";

    const director = await signIn("shows-a-page");
    await grant(admin, { permission: "read", account_id: director.id, label: "restricted" });
    await grant(admin, { permission: "direct", account_id: director.id });
    const reader = await signIn("reads-internal-only");
    await grant(admin, { permission: "read", account_id: reader.id, label: "internal" });
    const releaser = await signIn("releases-for-the-organization");
    await grant(admin, { permission: "read", account_id: releaser.id, label: "internal" });

    const made = await as(admin, { method: "POST", url: "/parties", payload: { name: "The Release Organization", is_own_organization: true } });
    const [org] = await rawQuery<{ id: string }>(`SELECT id FROM parties WHERE is_own_organization`);
    expect([201, 409]).toContain(made.statusCode);
    await grant(admin, { permission: "consent", account_id: releaser.id, party_id: org!.id });

    const node = await system(async () => {
      const [claim] = await rawQuery<{ id: string }>(
        `INSERT INTO claims (text, steward_state, tagged_at, sensitivity_label) VALUES ($1, 'done', now(), 'restricted') RETURNING id`,
        [`The vault was resealed (${randomUUID()})`]
      );
      await rawQuery(
        `INSERT INTO assessments (claim_id, status, confidence, summary, reasoning_trace, is_current, sensitivity_label)
         VALUES ($1, 'verified', 0.9, 'The seal log shows it.', $2, true, 'restricted')`,
        [claim!.id, `The seal log records the reseal.\n\nThe log also gives ${SECRET}.`]
      );
      return claim!.id;
    });
    try {
      // Asking takes the permission to direct and a page the person reads.
      const body = { node_id: node, page_label: "restricted", to_label: "internal", form: "standing", scope: "node" };
      const byReader = await as(reader, { method: "POST", url: "/releases", payload: body });
      expect(byReader.statusCode).toBe(403);
      expect(byReader.json().permission).toBe("direct");
      const noDestination = await as(director, { method: "POST", url: "/releases", payload: { ...body, to_label: undefined } });
      expect(noDestination.json()).toEqual({ error: "Say where the pages are to go: to_label, or outside.", code: "NO_DESTINATION" });
      const asked = await as(director, { method: "POST", url: "/releases", payload: body });
      expect(asked.statusCode, asked.body).toBe(201);
      const releaseId = asked.json().release_id as string;
      // A gate starts from the Redactor's decision. This one is set to a person's decision as well, which is an
      // administrator's to set for the gate as a whole; a person who directs, or who releases, may not.
      const gateId = asked.json().boundary_id as string;
      expect((await as(director, { method: "PUT", url: `/gates/${gateId}/settings`, payload: { mode: "person" } })).statusCode).toBe(403);
      expect((await as(releaser, { method: "PUT", url: `/gates/${gateId}/settings`, payload: { mode: "person" } })).json().code).toBe("NOT_YOURS_TO_SET");
      const set = await as(admin, { method: "PUT", url: `/gates/${gateId}/settings`, payload: { mode: "person" } });
      expect(set.statusCode, set.body).toBe(200);
      expect(set.json()).toMatchObject({ changed: true, let_through_now: 0 });
      // The other side is shown that one item waits, and on what, in counts.
      const backlog = (await as(reader, { url: "/gate/backlog" })).json();
      expect(backlog.gates).toHaveLength(1);
      expect(backlog.gates[0]).toMatchObject({ to: "internal", items_waiting: 1 });
      expect(backlog.gates[0].from).toBeUndefined();
      expect(JSON.stringify(backlog)).not.toContain("restricted");

      // The other side reads the release at once, with the page held and none of its words.
      const listed = (await as(reader, { url: "/releases" })).json();
      expect(listed.received.map((s: { release_id: string }) => s.release_id)).toContain(releaseId);
      expect(listed.asked).toEqual([]);
      const record = (await as(reader, { url: `/releases/${releaseId}` })).json();
      expect(record.asked_by).toBe("shows-a-page");
      expect(record.asked_holding).toEqual(["direct"]);
      expect(record.nodes[0]).toMatchObject({ state: "held", text: null });
      const pageId = record.nodes[0].versions[0].page_id as string;
      expect((await as(reader, { url: `/releases/${releaseId}/pages/${pageId}` })).json()).toMatchObject({ state: "held", verification: null });
      expect((await as(reader, { url: "/redaction-policies" })).json().policies).toHaveLength(1);

      // The Redactor and Audit, at the page's label.
      const at = <T>(agent: string, fn: () => Promise<T>) => runAtLabel("restricted", "a test's run", () => withAgent(agent, fn));
      const redacted = JSON.parse(await at("redactor", () => executeRedactorTool("redact", { part: 4, passage: SECRET, category: "security detail", note: "A code." }, { pageId })));
      expect(redacted.success, JSON.stringify(redacted)).toBe(true);
      expect(JSON.parse(await at("redactor", () => executeRedactorTool("finish_redaction", { least_sure: [] }, { pageId }))).success).toBe(true);
      expect(JSON.parse(await at("audit", () => executeAuditTool("record_fidelity_outcome", { page_id: pageId, outcome: "pass", answer: "supports", reasons: "One code removed." }, {}))).success).toBe(true);

      // The gate: a person who directs does not release. A holder of consent for the organization who does not read the
      // label is shown each part as it would be shown if released, and not what the Redactor removed: a part that rests
      // on no outside party's material is the organization's by default, and what was removed from it stays at its label.
      expect((await as(director, { url: "/gate/queue" })).statusCode).toBe(403);
      const queue = (await as(releaser, { url: "/gate/queue" })).json();
      expect(queue.items.map((i: { part: number | null }) => i.part)).toEqual([null, 1, 2, 3, 4]);
      expect(queue.items[4].as_it_would_be_released).toBe("The log also gives [redacted: security detail].");
      expect(queue.items[1].as_it_would_be_released).toMatch(/^The vault was resealed/);
      expect(queue.items[4].wording_as_it_would_be_released).toBe(queue.items[1].as_it_would_be_released);
      expect(JSON.stringify(queue)).not.toContain(SECRET);
      // The code on its own, not four hex digits that happen to fall inside an id.
      expect(JSON.stringify(queue)).not.toMatch(/(?<![0-9a-f])9931(?![0-9a-f])/);
      expect(JSON.stringify(queue)).not.toContain("A code.");
      expect(queue.items.every((i: Record<string, unknown>) => i.removals === undefined && i.as_written === undefined && typeof i.seen_as_released === "string")).toBe(true);
      expect(queue.items[4].removals_by_category).toEqual({ "security detail": 1 });
      const refusedForDirector = await as(director, { method: "POST", url: "/gate/decisions", payload: { party_id: org!.id, decision: "consent", items: [{ page_id: pageId }] } });
      expect(refusedForDirector.statusCode).toBe(403);
      const decided = await as(releaser, {
        method: "POST",
        url: "/gate/decisions",
        payload: { party_id: org!.id, decision: "consent", items: [{ page_id: pageId }, ...[1, 2, 3, 4].map((part) => ({ page_id: pageId, part }))] },
      });
      expect(decided.statusCode, decided.body).toBe(200);
      expect(decided.json()).toMatchObject({ decided: 5, refused: [], released: [pageId] });
      // The same call sent again changes nothing: a script may retry.
      const again = await as(releaser, { method: "POST", url: "/gate/decisions", payload: { decision: "consent", items: [{ item_id: pageId }] } });
      expect(again.json()).toMatchObject({ decided: 0, unchanged: 1, refused: [] });
      // The person at the gate may act through a key of their own account, with no session: their agent or a script.
      const gatekeeperKey = await createApiKey({ userId: releaser.id, name: "dbtest gatekeeper's script" });
      const scripted = { "x-api-key": gatekeeperKey.plaintext };
      expect((await app.inject({ url: "/gate/queue", headers: scripted })).statusCode).toBe(200);
      const byKey = await app.inject({ method: "POST", url: "/gate/decisions", headers: scripted, payload: { decision: "consent", items: [{ item_id: pageId }] } });
      expect(byKey.statusCode, byKey.body).toBe(200);
      expect(byKey.json()).toMatchObject({ decided: 0, unchanged: 1, refused: [] });
      // A key carries its account's permissions and no others: the reader's key is refused.
      const readerKey = await createApiKey({ userId: reader.id, name: "dbtest reader's script" });
      expect((await app.inject({ method: "POST", url: "/gate/decisions", headers: { "x-api-key": readerKey.plaintext }, payload: { decision: "consent", items: [{ item_id: pageId }] } })).statusCode).toBe(403);

      const shown = (await as(reader, { url: `/releases/${releaseId}/pages/${pageId}` })).json();
      expect(shown.state).toBe("released_whole");
      expect(shown.verification).toEqual({ ok: true, problems: [], checked: 5, held: 0 });
      expect(shown.parts[0]).toMatchObject({ kind: "wording" });
      expect(shown.parts[3].text).toBe("The log also gives [redacted: security detail].");
      // Nothing of the removed passage is served, in any field. The page
      // also carries a salt and a fingerprint for each part, which are
      // random hex and now and then contain "9931" by chance, so the code
      // is looked for in the words served and not in those: every string
      // that is not hex alone or an id.
      const words: string[] = [];
      const collect = (node: unknown): void => {
        if (typeof node === "string") {
          if (!/^[0-9a-f]{16,}$/i.test(node) && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(node)) words.push(node);
        } else if (Array.isArray(node)) node.forEach(collect);
        else if (node && typeof node === "object") Object.values(node).forEach(collect);
      };
      collect(shown);
      expect(words.length).toBeGreaterThan(5);
      expect(words.filter((w) => w.includes("9931"))).toEqual([]);
      expect(JSON.stringify(shown)).not.toContain("vault code");
      const after = (await as(reader, { url: `/releases/${releaseId}` })).json();
      expect(after.acts.filter((a: { what: string }) => a.what === "consented").every((a: { by: string; holding: string[] }) => a.by === "releases-for-the-organization" && a.holding.length === 1)).toBe(true);

      // A hold after the release is refused, and so is a hold of the page by the person who directs.
      const hold = await as(director, { method: "POST", url: `/releases/${releaseId}/pages/${pageId}/hold`, payload: { reason: "timing" } });
      expect(hold.statusCode).toBe(409);
      expect(hold.json().code).toBe("ALREADY_RELEASED");

      // The policy: an administrator saves a version, and one worded by favor is refused with the reason.
      const policyBody = { from_label: "restricted", to_label: "internal" };
      const byDirector = await as(director, { method: "PUT", url: "/redaction-policies", payload: { ...policyBody, categories: [] } });
      expect(byDirector.statusCode).toBe(403);
      const byFavor = await as(admin, { method: "PUT", url: "/redaction-policies", payload: { ...policyBody, categories: [{ name: "awkward findings", covers: "Whatever is embarrassing to us." }] } });
      expect(byFavor.statusCode).toBe(400);
      expect(byFavor.json().code).toBe("POLICY_REFUSED");
      const saved = await as(admin, { method: "PUT", url: "/redaction-policies", payload: { ...policyBody, categories: [{ name: "security detail", covers: "Codes and keys.", examples: "A door code." }] } });
      expect(saved.statusCode, saved.body).toBe(201);
      expect(saved.json().version).toBe(2);
      // Every version of the boundary, with who saved each: once each, from the side the reader reads.
      for (const person of [admin, reader]) {
        const versions = await as(person, { url: `/redaction-policies?boundary_id=${gateId}&all=true` });
        expect(versions.statusCode, versions.body).toBe(200);
        expect(versions.json().policies.map((p: Record<string, unknown>) => [p.version, p.in_force, p.saved_by])).toEqual([
          [2, true, "first-admin"],
          [1, false, null],
        ]);
      }
      const reads = (await as(reader, { url: `/redaction-policies?boundary_id=${gateId}&all=true` })).json().policies;
      expect(reads.every((p: Record<string, unknown>) => p.from_label === undefined)).toBe(true);
      expect((await as(reader, { url: `/redaction-policies?boundary_id=${gateId}` })).json().policies.map((p: { version: number }) => p.version)).toEqual([2]);
      const one = (await as(reader, { url: `/redaction-policies/${reads[1].policy_id}` })).json();
      expect(one).toMatchObject({ version: 1, in_force: false, saved_by: null, starting_text: true });
      expect((await as(reader, { url: `/redaction-policies/${reads[0].policy_id}` })).json()).toMatchObject({ version: 2, in_force: true, saved_by: "first-admin" });
      expect(JSON.stringify(reads)).not.toMatch(/oidc:|external_id/);

      // Ending it is the director's, with a reason from the list.
      const ended = await as(director, { method: "POST", url: `/releases/${releaseId}/end`, payload: { reason: "no_longer_needed" } });
      expect(ended.statusCode, ended.body).toBe(200);
      expect(ended.json().ended_because).toBe("it is no longer needed");
    } finally {
      await system(async () => {
        const tables = (
          await rawQuery<{ t: string }>(
            `SELECT c.relname::text AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind = 'r'
                AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'sensitivity_label' AND NOT a.attisdropped)`
          )
        ).map((r) => r.t);
        for (let pass = 0; pass < 5; pass++) {
          for (const table of tables) await rawQuery(`DELETE FROM "${table}" WHERE sensitivity_label = 'restricted'`).catch(() => undefined);
        }
        for (const table of ["release_acts", "received_parts", "received_pages", "received_nodes", "received_releases", "gates", "redaction_policies"]) {
          await rawQuery(`DELETE FROM ${table} WHERE sensitivity_label = 'internal'`).catch(() => undefined);
        }
        await rawQuery(`DELETE FROM sources WHERE source_type = 'released_page'`).catch(() => undefined);
        await rawQuery(`DELETE FROM claims WHERE id = $1`, [node]).catch(() => undefined);
      });
    }
  });
});
