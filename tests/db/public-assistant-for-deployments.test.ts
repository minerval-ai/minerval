/**
 * The public graph's Assistant, asked by a connected deployment for its
 * organization (docs/outward-acts.md, "Asking the public Assistant"), the
 * public graph's side, against the real app and tables: the deployment opens,
 * reads and presses in conversations that are the organization's own, on the
 * grants its admins gave it; the Assistant's own calls in them run as that
 * deployment and are checked against its grants as they are when each call is
 * made; and nothing it holds runs without a press.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "public-assistant-deployments-web-tier-key";
const HOST = "api.test";

vi.hoisted(() => {
  delete process.env.READS;
  process.env.API_KEYS = "public-assistant-deployments-web-tier-key";
  process.env.LOG_LEVEL = "fatal";
});

import { rawQuery } from "../../src/db/client.js";
import { generateSigningKey, parseSigningKey } from "../../src/services/mirror-batch.js";
import { signRequest } from "../../src/services/request-signature.js";
import { assistantAuthFor } from "../../src/llm/tools/assistant-tools.js";
import { dispatchToRoute } from "../../src/mcp/dispatch.js";
import { organizationNote } from "../../src/llm/permissions-note.js";

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
}

interface Key {
  privateKey: ReturnType<typeof parseSigningKey>;
  publicKey: string;
  keyId: string;
}

function newKey(): Key {
  const made = generateSigningKey();
  return { privateKey: parseSigningKey(made.privateKeyPem), publicKey: made.publicKey, keyId: made.keyId };
}

async function signIn(name: string): Promise<Person> {
  const externalId = `github:${name}-${randomUUID()}`;
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

function as(person: Person, request: { method?: string; url: string; payload?: unknown }, actingFor?: string) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: {
      "x-api-key": SERVICE_KEY,
      "x-acting-user": person.externalId,
      ...(actingFor ? { "x-acting-organization": actingFor } : {}),
    },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

/** A request signed with a deployment's key, as the deployment sends it. */
function signed(key: Key, request: { method?: string; url: string; body?: unknown }) {
  const method = request.method ?? "GET";
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  const authorization = signRequest(key.privateKey, key.publicKey, { host: HOST, method, path: request.url, body });
  return app.inject({
    method: method as "GET",
    url: request.url,
    headers: { host: HOST, authorization, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { payload: body } : {}),
  });
}

async function makeOrganization(admin: Person): Promise<string> {
  const res = await as(admin, { method: "POST", url: "/organizations", payload: { name: "Halden Works" } });
  expect(res.statusCode, res.body).toBe(201);
  const org = res.json().organization.id as string;
  // Public owls for the organization, as bought.
  await rawQuery(`INSERT INTO owl_ledger (user_id, amount_micro_usd, reason) VALUES ($1, 50000000, 'purchase')`, [org]);
  return org;
}

/** A deployment connected for an organization with the grants given. */
async function connected(admin: Person, org: string, grants: string[]): Promise<{ key: Key; deploymentId: string }> {
  const key = newKey();
  const asked = await signed(key, {
    method: "POST",
    url: "/deployments/connect",
    body: { public_key: key.publicKey, name: "Research", hosting: "own_machines", grants, report_identifier: randomUUID() },
  });
  expect(asked.statusCode, asked.body).toBe(201);
  const ok = await as(admin, { method: "POST", url: `/connect-requests/${asked.json().code}/approve`, payload: { organization_id: org, grants } });
  expect(ok.statusCode, ok.body).toBe(200);
  const [row] = await rawQuery<{ id: string }>(`SELECT id FROM deployments WHERE key_id = $1`, [key.keyId]);
  return { key, deploymentId: row!.id };
}

async function grantOf(admin: Person, org: string, deploymentId: string, permission: string): Promise<string> {
  const grants = (await as(admin, { url: `/organizations/${org}/grants` })).json().grants as Array<{ id: string; permission: string; deployment_id: string | null }>;
  return grants.find((g) => g.permission === permission && g.deployment_id === deploymentId)!.id;
}

beforeAll(async () => {
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

describe("a conversation a connected deployment holds with the public Assistant", () => {
  it("is opened with spend, is the organization's own, and is read and listed by the deployment", async () => {
    const dana = await signIn("dana");
    const org = await makeOrganization(dana);
    const { key } = await connected(dana, org, ["read_feed", "spend"]);

    const opened = await signed(key, { method: "POST", url: "/assistant/conversations", body: { message: "What does the graph hold on grid storage?" } });
    expect(opened.statusCode, opened.body).toBe(201);
    const id = opened.json().conversation.id as string;
    const [row] = await rawQuery<{ user_id: string; acting_for: string | null }>(`SELECT user_id, acting_for FROM assistant_conversations WHERE id = $1`, [id]);
    expect(row).toEqual({ user_id: org, acting_for: org });

    const one = await signed(key, { url: `/assistant/conversations/${id}` });
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json().conversation.messages[0]).toMatchObject({ role: "user", content: "What does the graph hold on grid storage?" });
    const list = await signed(key, { url: "/assistant/conversations" });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().conversations.map((c: { id: string }) => c.id)).toContain(id);

    // A member acting as the organization on minerval.ai has conversations of their own; the deployment's are not among them.
    const mine = await as(dana, { url: "/assistant/conversations" }, org);
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json().conversations.map((c: { id: string }) => c.id)).not.toContain(id);
  });

  it("is not opened by a deployment without spend", async () => {
    const dana = await signIn("dana");
    const org = await makeOrganization(dana);
    const { key } = await connected(dana, org, ["read_feed"]);
    const refused = await signed(key, { method: "POST", url: "/assistant/conversations", body: { message: "Hello" } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "GRANT_NOT_HELD", grant: "spend" });
  });

  it("runs the Assistant as the deployment, on its grants as they are at each call, and tells it where its user is", async () => {
    const dana = await signIn("dana");
    const org = await makeOrganization(dana);
    const { deploymentId } = await connected(dana, org, ["read_feed", "spend", "speak"]);

    const auth = await assistantAuthFor({ id: org, externalId: null, actingFor: { id: org, externalId: null }, deployment: { id: deploymentId } });
    expect(auth).not.toBeNull();
    expect(auth!.userId).toBe(org);
    expect(auth!.deployment?.id).toBe(deploymentId);
    expect(auth!.actingMember).toBeUndefined();
    expect(auth!.actingStanding).toMatchObject({ role: "member", viaDeployment: true });
    // The grants a member can hold are the Assistant's; reading the feed is the deployment's own work.
    expect([...auth!.actingStanding!.permissions].sort()).toEqual(["speak", "spend"]);

    const note = organizationNote({ ...auth!.actingStanding!, withheld: [] });
    expect(note).toContain("private deployment");
    expect(note).toContain("has no account here");
    expect(note).not.toContain("its log shows your user");

    // Without the request that says which deployment holds it, it does not run.
    expect(await assistantAuthFor({ id: org, externalId: null, actingFor: { id: org, externalId: null } })).toBeNull();

    // A call that needs spend is refused once an admin withdraws the deployment's spend, though the run began holding it.
    const contribute = { method: "POST", url: `/mandates/${randomUUID()}/contribute`, body: { owls: 1 } };
    const before = await dispatchToRoute(app, auth!, contribute);
    expect(before.statusCode).not.toBe(403);
    const spend = await grantOf(dana, org, deploymentId, "spend");
    expect((await as(dana, { method: "DELETE", url: `/organizations/${org}/grants/${spend}` })).statusCode).toBe(200);
    const after = await dispatchToRoute(app, auth!, contribute);
    expect(after.statusCode, after.body).toBe(403);
    expect(JSON.parse(after.body)).toMatchObject({ code: "PERMISSION_NOT_HELD", permission: "spend" });
    // Reading the public graph needs nothing more.
    expect((await dispatchToRoute(app, auth!, { method: "GET", url: "/claims?limit=1" })).statusCode).toBe(200);

    // Retired, it no longer acts at all: a call it would have held a grant for is refused too.
    const speakRoute = { method: "POST", url: `/claims/${randomUUID()}/stated-views`, body: { statement: "The organization holds that grid storage halves curtailment on its own sites.", stance: "open" } };
    expect((await dispatchToRoute(app, auth!, speakRoute)).statusCode).not.toBe(403);
    await rawQuery(`UPDATE deployments SET retired_at = now() WHERE id = $1`, [deploymentId]);
    const retired = await dispatchToRoute(app, auth!, speakRoute);
    expect(retired.statusCode, retired.body).toBe(403);
    expect(await assistantAuthFor({ id: org, externalId: null, actingFor: { id: org, externalId: null }, deployment: { id: deploymentId } })).toBeNull();
  });

  it("presses each card it holds: a deployment never lets a kind of act run without asking", async () => {
    const dana = await signIn("dana");
    const org = await makeOrganization(dana);
    const { key } = await connected(dana, org, ["spend"]);
    const opened = await signed(key, { method: "POST", url: "/assistant/conversations", body: { message: "Propose a claim for me" } });
    expect(opened.statusCode, opened.body).toBe(201);
    const id = opened.json().conversation.id as string;
    const [held] = await rawQuery<{ id: string }>(
      `INSERT INTO assistant_held_actions (conversation_id, user_id, tool, kind, input, sensitivity_label)
       VALUES ($1, $2, 'propose_claim', 'publish', '{"text":"Grid storage halves curtailment"}'::jsonb, 'public') RETURNING id`,
      [id, org]
    );

    const declined = await signed(key, {
      method: "POST",
      url: `/assistant/conversations/${id}/held/${held!.id}`,
      body: { decision: "decline", allow: { scope: "always" } },
    });
    expect(declined.statusCode, declined.body).toBe(200);
    expect(declined.json().conversation.held_actions.find((h: { id: string }) => h.id === held!.id).status).toBe("declined");
    // `allow` was not taken from a deployment: nothing runs without asking.
    const [allowance] = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM assistant_allowances WHERE user_id = $1`, [org]);
    expect(allowance!.n).toBe(0);

    // The allowance route is a person's own, and a deployment may not call it.
    const allow = await signed(key, { method: "PUT", url: "/assistant/allowance", body: { kinds: [] } });
    expect(allow.statusCode).toBe(403);
  });
});
