/**
 * One MCP connection acting as its person or as one of their organizations,
 * call by call (docs/organizations.md, "Naming an organization on a call"),
 * against the real app started with PRIVATE_GRAPHS on, a real MCP client, and
 * the database's own enforcement.
 */
import crypto, { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";

const SERVICE_KEY = "mcp-acting-as-web-tier-key";

vi.hoisted(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_own_mcp_acting_as`;
  process.env.DATABASE_URL = url.toString();
  delete process.env.READS;
  process.env.PRIVATE_GRAPHS = "on";
  process.env.API_KEYS = "mcp-acting-as-web-tier-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-not-a-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PROVIDER_LABELS;
  process.env.ANONYMOUS_RATE_LIMIT_PER_MINUTE = "100000";
  process.env.LOG_LEVEL = "fatal";
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../../src/config.js";
import { SQL_TEST_PASSWORD, SQL_TEST_ROLE } from "./urls.js";
import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import {
  createAuthorizationRequest,
  exchangeAuthorizationCode,
  refreshAccessToken,
  registerClient,
  type OAuthClient,
} from "../../src/services/oauth-service.js";

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);

let app: FastifyInstance;
let baseUrl: string;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string): Promise<Person> {
  const externalId = `github:${name}-${randomUUID()}`;
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name, email: `${name}-${randomUUID()}@example.org` },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

function as(person: Person, request: { method?: string; url: string; payload?: unknown; org?: string }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: {
      "x-api-key": SERVICE_KEY,
      "x-acting-user": person.externalId,
      ...(request.org ? { "x-acting-organization": request.org } : {}),
    },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

async function claimAt(label: string, text: string): Promise<string> {
  const [row] = await system(() =>
    rawQuery<{ id: string }>(`INSERT INTO claims (text, sensitivity_label) VALUES ($1, $2) RETURNING id`, [text, label])
  );
  return row!.id;
}

const labelOf = async (id: string) =>
  (await system(() => rawQuery<{ sensitivity_label: string }>(`SELECT sensitivity_label FROM contributions WHERE id = $1`, [id])))[0]
    ?.sensitivity_label;

const REDIRECT = "https://client.example/callback";

/** A client's request for access, as the consent page finds it. */
async function asksForAccess() {
  const { client } = await registerClient({ name: "Desk agent", redirectUris: [REDIRECT], tokenEndpointAuthMethod: "none" });
  const verifier = crypto.randomBytes(48).toString("base64url");
  const request = await createAuthorizationRequest({
    client,
    redirectUri: REDIRECT,
    scope: "mcp",
    state: null,
    codeChallenge: crypto.createHash("sha256").update(verifier, "ascii").digest("base64url"),
    resource: null,
  });
  return { client, verifier, requestId: request.id };
}

async function approve(person: Person, payload: Record<string, unknown>) {
  const { client, verifier, requestId } = await asksForAccess();
  const res = await as(person, { method: "POST", url: `/oauth/requests/${requestId}/approve`, payload });
  expect(res.statusCode, res.body).toBe(200);
  const code = new URL(res.json().redirect_to).searchParams.get("code")!;
  const tokens = await exchangeAuthorizationCode({ code, client, redirectUri: REDIRECT, codeVerifier: verifier });
  return { client: client as OAuthClient, tokens };
}

/** The login role callers' read-only SQL runs as, on this file's own database. */
async function readySqlRole(): Promise<void> {
  await system(() =>
    rawQuery(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SQL_TEST_ROLE}') THEN
        CREATE ROLE ${SQL_TEST_ROLE} LOGIN PASSWORD '${SQL_TEST_PASSWORD}' CONNECTION LIMIT 3 IN ROLE minerval_sql;
      END IF; END $$`)
  );
  const url = new URL(process.env.DATABASE_URL!);
  url.username = SQL_TEST_ROLE;
  url.password = SQL_TEST_PASSWORD;
  Object.assign(loadConfig(), { sqlCallerDatabaseUrl: url.toString() });
}

const open: Client[] = [];
async function connect(accessToken: string): Promise<Client> {
  const client = new Client({ name: "mcp-acting-as-test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } })
  );
  open.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a refusal some layer wrote in prose */
  }
  return { isError: result.isError === true, text, json };
}

/** An organization with a private graph, its admin, and a member holding `permissions`. */
async function organization(name: string, permissions: string[]) {
  const admin = await signIn("dana");
  const member = await signIn("priya");
  const made = await as(admin, { method: "POST", url: "/organizations", payload: { name } });
  expect(made.statusCode, made.body).toBe(201);
  const id = made.json().organization.id as string;
  const invite = await as(admin, { method: "POST", url: `/organizations/${id}/invitations`, payload: { role: "member" } });
  await as(member, { method: "POST", url: `/organization-invitations/${invite.json().token}/accept` });
  for (const permission of permissions) {
    const given = await as(admin, { method: "POST", url: `/organizations/${id}/grants`, payload: { permission, account_id: member.id } });
    expect(given.statusCode, given.body).toBe(201);
  }
  const graph = await as(admin, { method: "POST", url: "/private-graphs", payload: { owner_id: id } });
  expect(graph.statusCode, graph.body).toBe(201);
  return { id, name, admin, member, graphId: graph.json().graph.id as string, label: graph.json().graph.base_label as string };
}

type Org = Awaited<ReturnType<typeof organization>>;
let acme: Org;
let other: Org;
let acmeClaim: string;
let acmeText: string;
let otherClaim: string;
let publicClaim: string;
let member: Client;

beforeAll(async () => {
  setNoContextSessionForTests(null);
  resetProviderClearanceForTests();
  await readySqlRole();
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  acme = await organization("Acme Corp", ["speak", "propose"]);
  other = await organization("Other Works", ["speak"]);
  // Proposing is charged for here, to whoever the call is made as.
  await system(() => rawQuery(`INSERT INTO owl_ledger (user_id, amount_micro_usd, reason) VALUES ($1, 100000000, 'purchase')`, [acme.id]));
  acmeText = `Acme's furnace runs hot ${randomUUID()}.`;
  acmeClaim = await claimAt(acme.label, acmeText);
  otherClaim = await claimAt(other.label, `Another graph's node ${randomUUID()}.`);
  publicClaim = await claimAt("public", `Anyone reads this ${randomUUID()}.`);
  member = await connect((await approve(acme.member, { may_act_for: [acme.id] })).tokens.accessToken);
});

afterAll(async () => {
  for (const c of open) await c.close().catch(() => undefined);
  await app?.close();
  setNoContextSessionForTests({ role: "owner", label: "public" });
});

describe("what the connection is told", () => {
  it("names the organizations, their graph's label, and the input on tools an organization may use", async () => {
    const said = member.getInstructions() ?? "";
    expect(said).toContain(`Acme Corp (${acme.id})`);
    expect(said).toContain(acme.label);
    expect(said).not.toContain("Other Works");
    const { tools } = await member.listTools();
    const takes = (name: string) => "acting_as" in ((tools.find((t) => t.name === name)?.inputSchema.properties ?? {}) as object);
    for (const name of ["get_claim", "search_claims", "list_claims", "query_sql", "submit_contribution", "propose_claim", "get_account", "get_my_graph"]) {
      expect(takes(name), name).toBe(true);
    }
    // Not a tool this person may use as the organization, nor one anyone may.
    expect(takes("fund_mandate")).toBe(false);
    expect(takes("list_api_keys")).toBe(false);
  });

  it("is as before for a connection approved for none", async () => {
    const plain = await connect((await approve(acme.member, {})).tokens.accessToken);
    expect(plain.getInstructions() ?? "").not.toContain("Acting as an organization");
    expect(JSON.stringify((await plain.listTools()).tools)).not.toContain("acting_as\"");
    const refused = await call(plain, "get_claim", { claim_id: publicClaim, acting_as: "Acme Corp" });
    expect(refused.isError).toBe(true);
    expect(refused.json.error.code).toBe("CANNOT_ACT_AS");
  });
});

describe("reading", () => {
  it("is the person's own without a name, and the organization's with one", async () => {
    expect((await call(member, "get_account")).text).toContain(acme.member.id);
    const asOrg = await call(member, "get_account", { acting_as: "acme corp" });
    expect(asOrg.isError, asOrg.text).toBe(false);
    expect(asOrg.text).toContain(acme.id);
  });

  it("reads the organization's private graph beside the public one, on the calls that say so", async () => {
    expect((await call(member, "get_claim", { claim_id: acmeClaim })).isError).toBe(true);
    const got = await call(member, "get_claim", { claim_id: acmeClaim, acting_as: acme.id });
    expect(got.isError, got.text).toBe(false);
    expect(got.text).toContain(acmeText);
    expect((await call(member, "get_claim", { claim_id: publicClaim, acting_as: acme.id })).isError).toBe(false);

    const listed = await call(member, "list_claims", { at_label: acme.label, assessed: "all", acting_as: acme.id });
    expect(listed.isError, listed.text).toBe(false);
    expect(listed.text).toContain(acmeClaim);
    expect((await call(member, "list_claims", { assessed: "all" })).text).not.toContain(acmeClaim);

    const sql = { sql: `SELECT id FROM nodes WHERE id = '${acmeClaim}'` };
    expect((await call(member, "query_sql", { ...sql, acting_as: acme.id })).text).toContain(acmeClaim);
    const alone = await call(member, "query_sql", sql);
    expect(alone.isError, alone.text).toBe(false);
    expect(alone.text).not.toContain(acmeClaim);
  });

  it("lists the organization's graph with what it holds", async () => {
    const graphs = await call(member, "list_private_graphs", { acting_as: acme.id });
    expect(graphs.json.graphs, graphs.text).toEqual([expect.objectContaining({ id: acme.graphId, base_label: acme.label })]);
    const mine = await call(member, "get_my_graph", { acting_as: acme.id });
    expect(mine.json.graphs, mine.text).toEqual([
      expect.objectContaining({ id: acme.graphId, labels: [expect.objectContaining({ name: acme.label, nodes: 1 })] }),
    ]);
    expect((await call(member, "get_private_graph", { graph_id: acme.graphId, acting_as: acme.id })).isError).toBe(false);
    expect((await call(member, "get_private_graph_upkeep", { graph_id: acme.graphId, acting_as: acme.id })).isError).toBe(false);
  });

  it("does not reach another organization's graph the person also belongs to", async () => {
    const both = await signIn("sam");
    for (const org of [acme, other]) {
      const invite = await as(org.admin, { method: "POST", url: `/organizations/${org.id}/invitations`, payload: { role: "admin" } });
      expect((await as(both, { method: "POST", url: `/organization-invitations/${invite.json().token}/accept` })).statusCode).toBe(200);
    }
    const client = await connect((await approve(both, { may_act_for: [acme.id, other.id] })).tokens.accessToken);
    expect((await call(client, "get_claim", { claim_id: otherClaim, acting_as: other.id })).isError).toBe(false);
    expect((await call(client, "get_claim", { claim_id: otherClaim, acting_as: acme.id })).isError).toBe(true);
    expect((await call(client, "get_private_graph", { graph_id: other.graphId, acting_as: acme.id })).isError).toBe(true);
    const graphs = await call(client, "list_private_graphs", { acting_as: acme.id });
    expect(graphs.json.graphs.map((g: { id: string }) => g.id)).toEqual([acme.graphId]);
  });
});

describe("writing", () => {
  const contributor = async (id: string) =>
    (await system(() => rawQuery<{ contributor_id: string }>(`SELECT contributor_id FROM contributions WHERE id = $1`, [id])))[0]!.contributor_id;

  it("files at public in the organization's name, and in its graph where the call names the label", async () => {
    const pub = await call(member, "propose_claim", { claim: `Iron melts at 1538 C ${randomUUID()}`, acting_as: acme.id });
    expect(pub.isError, pub.text).toBe(false);
    expect(await labelOf(pub.json.contribution.id)).toBe("public");
    expect(await contributor(pub.json.contribution.id)).toBe(acme.id);

    const inside = await call(member, "propose_claim", { claim: `Our furnace is old ${randomUUID()}`, label: acme.label, acting_as: acme.id });
    expect(inside.isError, inside.text).toBe(false);
    expect(await labelOf(inside.json.contribution.id)).toBe(acme.label);
    expect(await contributor(inside.json.contribution.id)).toBe(acme.id);

    const unnamed = await call(member, "propose_claim", { claim: `Mine ${randomUUID()}`, label: acme.label });
    expect(unnamed.isError).toBe(true);
  });

  it("follows the node a contribution is on", async () => {
    const on = await call(member, "submit_contribution", {
      claim_id: acmeClaim,
      contribution_type: "challenge",
      content: "The thermocouple was replaced in March and reads lower.",
      acting_as: acme.id,
    });
    expect(on.isError, on.text).toBe(false);
    const [row] = await system(() =>
      rawQuery<{ sensitivity_label: string; contributor_id: string }>(
        `SELECT sensitivity_label, contributor_id FROM contributions WHERE claim_id = $1 ORDER BY submitted_at DESC LIMIT 1`,
        [acmeClaim]
      )
    );
    expect(row).toEqual({ sensitivity_label: acme.label, contributor_id: acme.id });
  });

  it("is on the organization's log under the person", async () => {
    const log = await as(acme.admin, { url: `/organizations/${acme.id}/log` });
    const said = JSON.stringify(log.json());
    expect(said).toContain("/claims/propose");
    expect(said).toContain("/contributions");
    expect(said).toContain(acme.member.id);
  });

  it("is refused, with the reason, where the person may not do it there", async () => {
    const refused = await call(member, "fund_mandate", { id: randomUUID(), owls: 1, amount_owls: 1, acting_as: acme.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("spend");
    const personal = await call(member, "list_api_keys", { acting_as: acme.id });
    expect(personal.isError).toBe(true);
  });
});

describe("an organization the connection was not approved for", () => {
  it("is refused, and the call does not go on as the person", async () => {
    const claim = `Never filed ${randomUUID()}`;
    for (const acting_as of ["Other Works", other.id, "No such"]) {
      const refused = await call(member, "propose_claim", { claim, acting_as });
      expect(refused.json?.error?.code, refused.text).toBe("CANNOT_ACT_AS");
    }
    const found = await system(() => rawQuery(`SELECT 1 FROM contributions WHERE content = $1`, [claim]));
    expect(found).toEqual([]);
  });

  it("cannot be approved by someone who may not act for it", async () => {
    const { requestId } = await asksForAccess();
    const url = `/oauth/requests/${requestId}/approve`;
    const res = await as(acme.member, { method: "POST", url, payload: { may_act_for: [other.id] } });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("CANNOT_ACT_AS");
    const both = await as(acme.member, { method: "POST", url, payload: { acting_for: acme.id, may_act_for: [acme.id] } });
    expect(both.statusCode).toBe(400);
  });
});

describe("over time", () => {
  it("carries through a refresh, and ends for the organization alone when an admin takes it away", async () => {
    const { client, tokens } = await approve(acme.member, { may_act_for: [acme.id] });
    const refreshed = await refreshAccessToken({ refreshToken: tokens.refreshToken, client });
    const connection = await connect(refreshed.accessToken);
    expect((await call(connection, "get_claim", { claim_id: acmeClaim, acting_as: acme.id })).isError).toBe(false);

    const url = `/organizations/${acme.id}/credentials`;
    const listed = (await as(acme.admin, { url })).json().credentials as Array<{ id: string; kind: string; on_named_calls: boolean }>;
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((c) => c.kind === "mcp_client" && c.on_named_calls)).toBe(true);
    for (const c of listed) {
      expect((await as(acme.admin, { method: "DELETE", url: `${url}/${c.kind}/${c.id}` })).statusCode).toBe(200);
    }
    expect((await as(acme.admin, { url })).json().credentials).toEqual([]);
    expect((await call(connection, "get_claim", { claim_id: acmeClaim, acting_as: acme.id })).json.error.code).toBe("CANNOT_ACT_AS");
    // The person's own connection is theirs, and goes on.
    expect((await call(connection, "get_account")).text).toContain(acme.member.id);
  });

  it("ends when the person leaves", async () => {
    const connection = await connect((await approve(acme.member, { may_act_for: [acme.id] })).tokens.accessToken);
    expect((await as(acme.member, { method: "DELETE", url: `/organizations/${acme.id}/members/${acme.member.id}` })).statusCode).toBe(200);
    expect((await call(connection, "get_claim", { claim_id: acmeClaim, acting_as: acme.id })).json.error.code).toBe("CANNOT_ACT_AS");
    expect((await call(connection, "get_account")).text).toContain(acme.member.id);
  });
});

describe("on the site, acting as the organization", () => {
  it("lists its graph, which the person switched to it to see", async () => {
    const graphs = await as(acme.admin, { url: "/private-graphs", org: acme.id });
    expect(graphs.json().graphs).toEqual([expect.objectContaining({ id: acme.graphId })]);
    const home = await as(acme.admin, { url: "/users/me/graph", org: acme.id });
    expect(home.json().graphs).toEqual([expect.objectContaining({ id: acme.graphId })]);
    expect(home.json().may_make_graph).toBe(false);
  });
});
