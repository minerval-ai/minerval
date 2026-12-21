/**
 * A person's request works at a label (src/server/request-labels.ts), on a
 * members-only deployment with more than one, against the real app and the
 * real policies.
 *
 * The deployment here has `rl-a` and `rl-b`, which read `public` and not
 * each other, and `rl-top`, which reads `rl-a`. One person is cleared for
 * both `rl-a` and `rl-b`: the hard case, since no one label covers what
 * they read. The tests try each way a request gets a label (from the row it
 * is about, from the person, from the key it came with) and each way it
 * could land in the wrong place.
 *
 * The agents are scripts: no model is called. Each script records the label
 * its run was opened at, read from the same context the database client
 * reads.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";

const SERVICE_KEY = "request-labels-web-tier-key";
const FIRST_ADMINISTRATOR = "oidc:dbtest-request-labels-administrator";

const fileSetDirs = vi.hoisted(() => {
  // A store for uploaded sets and a root to register directories from, so
  // that the file-set routes get as far as writing.
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "request-labels-file-sets-"));
  const store = path.join(base, "store");
  const root = path.join(base, "root");
  fs.mkdirSync(store);
  fs.mkdirSync(path.join(root, "registered"), { recursive: true });
  fs.writeFileSync(path.join(root, "registered", "a.txt"), "a\n");
  process.env.FILE_SET_STORE_DIR = store;
  process.env.FILE_SET_DIRECTORY_ROOT = root;
  return { base, store, root };
});

vi.hoisted(() => {
  process.env.READS = "members";
  process.env.API_KEYS = "request-labels-web-tier-key";
  process.env.FIRST_ADMINISTRATOR = "oidc:dbtest-request-labels-administrator";
  process.env.LOG_LEVEL = "fatal";
  // The last test reads a run's log, which is recorded only when tracing is on.
  process.env.TRACE_LEVEL = "full";
});

type AssistantInput = {
  account: { call: (name: string, input: Record<string, unknown>) => Promise<{ text: string; isError: boolean }> };
  hold: (tool: string, kind: string, input: Record<string, unknown>) => Promise<unknown>;
};

const agents = vi.hoisted(() => ({
  /** Every run a script opened: which agent, at which label, reading which labels. */
  runs: [] as Array<{ agent: string; label: string | undefined; reads: string[] | null }>,
  assistant: null as null | ((input: never) => Promise<void>),
  /** What the Grantmaker's next turn returns besides its reply. */
  mandate: null as null | Record<string, unknown>,
}));

vi.mock("../../src/llm/agents/assistant.js", async () => {
  const { withAgent, getUsageContext } = await import("../../src/llm/usage-context.js");
  const { currentReadClearance } = await import("../../src/db/client.js");
  return {
    runAssistantTurn: (input: never) =>
      withAgent("assistant", async () => {
        agents.runs.push({ agent: "assistant", label: getUsageContext().label, reads: await currentReadClearance() });
        if (agents.assistant) await agents.assistant(input);
        return { reply: "A reply.", stopped: null, toolUses: [], runId: null };
      }),
  };
});

vi.mock("../../src/llm/agents/grantmaker.js", async () => {
  const { withAgent, getUsageContext } = await import("../../src/llm/usage-context.js");
  const { currentReadClearance } = await import("../../src/db/client.js");
  return {
    runGrantmakerTurn: () =>
      withAgent("grantmaker", async () => {
        agents.runs.push({ agent: "grantmaker", label: getUsageContext().label, reads: await currentReadClearance() });
        return { reply: "Here is a draft.", ...(agents.mandate ? { mandate: agents.mandate } : {}) };
      }),
  };
});

// The small model that names an Assistant conversation.
vi.mock("../../src/llm/client.js", async (original) => ({
  ...(await original<typeof import("../../src/llm/client.js")>()),
  complete: vi.fn(async () => ({ content: "A name", model: "test", usage: {}, stopReason: "end_turn" })),
}));

import { rawQuery } from "../../src/db/client.js";
import { ensureEnforcement } from "../../src/db/enforcement.js";
import { REQUEST_LABELS } from "../../src/server/request-labels.js";
import { LABEL_MESSAGES } from "../../src/server/plugins/request-label.js";
import { KEY_LABEL_NOTE } from "../../src/routes/api-keys.js";
import { settleAssistantTurns } from "../../src/services/assistant-service.js";
import {
  resetGrantConversationRateLimiter,
  settleGrantConversationTurns,
} from "../../src/services/grant-conversation-service.js";
import { resetContributionRateLimiter } from "../../src/services/reputation-service.js";
import {
  createAuthorizationRequest,
  exchangeAuthorizationCode,
  refreshAccessToken,
  registerClient,
} from "../../src/services/oauth-service.js";
import { connectionLabelNote } from "../../src/mcp/server.js";
import { withheldRunSourceText, withheldSourceText } from "../../src/raw-sources.js";
import { getUsageContext, markCurrentRunPrivate, runAtLabel, withAgent } from "../../src/llm/usage-context.js";
import { REDACTION_CHECK_REASON } from "../../src/llm/run-visibility.js";
import { recordAgentStep } from "../../src/services/trace-service.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import crypto from "node:crypto";
import { creditOwls, OWL, readViewsAs } from "./helpers.js";

/** The party this file adds as the organization itself, where the database has none, and removes at the end. */
const OWN_ORGANIZATION = "The organization (request-labels test)";
const A = "rl-a";
const B = "rl-b";
const TOP = "rl-top";
const MINE = [A, B, TOP];

let app: FastifyInstance;
let baseUrl: string;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string, externalId = `oidc:${name}-${randomUUID()}`): Promise<Person> {
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

type Call = { method?: string; url: string; payload?: unknown };

/** The web tier acting for a signed-in person: a session. */
function as(person: Person, request: Call) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

/** A request made with an API key. */
function withKey(key: string, request: Call) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": key },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

async function grant(body: Record<string, unknown>): Promise<string> {
  const res = await as(admin, { method: "POST", url: "/permissions/grants", payload: body });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().grant.id as string;
}

/** A member who reads at `labels`, may direct and fund, and has owls to spend. */
async function member(name: string, labels: string[]): Promise<Person> {
  const person = await signIn(name);
  for (const label of labels) await grant({ permission: "read", account_id: person.id, label });
  await grant({ permission: "direct", account_id: person.id });
  await grant({ permission: "fund", account_id: person.id });
  await creditOwls(person.id, 500 * OWL);
  return person;
}

async function mintKey(person: Person, label?: string): Promise<{ key: string; id: string }> {
  const res = await as(person, {
    method: "POST",
    url: "/api-keys",
    payload: { name: `key ${label ?? ""}`, ...(label ? { label } : {}) },
  });
  expect(res.statusCode, res.body).toBe(201);
  return { key: res.json().key, id: res.json().id };
}

async function seedClaimAt(label: string): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO claims (text, steward_state, tagged_at, sensitivity_label)
     VALUES ($1, 'done', now(), $2) RETURNING id`,
    [`A request-labels claim at ${label} ${randomUUID()}`, label]
  );
  return row!.id;
}

const labelOf = async (table: string, id: string): Promise<string | undefined> =>
  (await rawQuery<{ sensitivity_label: string }>(`SELECT sensitivity_label FROM ${table} WHERE id = $1`, [id]))[0]
    ?.sensitivity_label;

let admin: Person;
/** Reads `rl-a` and `rl-b`, which do not read each other. */
let both: Person;
/** Reads `rl-a` only. */
let onlyA: Person;
/** Reads `rl-top`, and so `rl-a`. */
let top: Person;
const claimAt: Record<string, string> = {};

beforeAll(async () => {
  await rawQuery(`DELETE FROM administrative_events`);
  await rawQuery(`DELETE FROM permission_grants`);
  await rawQuery(`DELETE FROM account_groups`);
  await rawQuery(
    `INSERT INTO labels (name, description)
     VALUES ($1, 'One partner''s material.'), ($2, 'Another partner''s material.'), ($3, 'Reads the first partner''s.')
     ON CONFLICT (name) DO NOTHING`,
    MINE
  );
  await rawQuery(
    `INSERT INTO label_reads (label, reads) VALUES ($1, 'public'), ($2, 'public'), ($3, $1), ($3, 'public')
     ON CONFLICT DO NOTHING`,
    MINE
  );
  await ensureEnforcement();

  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;

  admin = await signIn("request-labels-admin", FIRST_ADMINISTRATOR);
  both = await member("both", [A, B]);
  onlyA = await member("only-a", [A]);
  top = await member("top", [TOP]);
  for (const label of ["public", ...MINE]) claimAt[label] = await seedClaimAt(label);
});

afterAll(async () => {
  await settleAssistantTurns();
  await settleGrantConversationTurns();
  await app?.close();
  await rawQuery(`DELETE FROM administrative_events`);
  await rawQuery(`DELETE FROM permission_grants`);
  await rawQuery(`DELETE FROM account_groups`);
  await rawQuery(`DELETE FROM label_reads WHERE label = ANY($1::text[])`, [MINE]);
  // What the sweep added that hangs from a party, so that the party can go and the files after this one can
  // empty the parties table: the connections, and the sets of files where the deployment has them. And the
  // standing mandates it set up at this file's labels, so that later files find none they did not make.
  await rawQuery(`DELETE FROM connections WHERE url = 'http://127.0.0.1:9/mcp'`).catch(() => undefined);
  await rawQuery(`DELETE FROM file_sets WHERE stake = 'The organization holds these files.'`).catch(() => undefined);
  await rawQuery(`UPDATE grants SET status = 'completed' WHERE is_platform = true AND sensitivity_label = ANY($1::text[])`, [MINE]).catch(
    () => undefined
  );
  // The organization's own party, made when this file's first administrator signed in.
  await rawQuery(`DELETE FROM parties WHERE name = $1 OR (is_own_organization AND created_by IS NULL)`, [OWN_ORGANIZATION]).catch(() => undefined);
});

beforeEach(() => {
  agents.runs = [];
  agents.assistant = null;
  agents.mandate = null;
  resetGrantConversationRateLimiter();
  resetContributionRateLimiter();
});

/** An MCP client over HTTP, as an outside agent connects. */
async function connect(headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } });
  const client = new Client({ name: "request-labels-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function toolJson(result: { content?: unknown }): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]!.text);
}

// ---------------------------------------------------------------------------

describe("starting something new, from a signed-in session", () => {
  it("is refused until a label is named, and says which may be named", async () => {
    const res = await as(both, { method: "POST", url: "/grant-conversations", payload: { message: "Look into this." } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      code: "LABEL_REQUIRED",
      error: LABEL_MESSAGES.required(["public", A, B]),
      labels: ["public", A, B],
    });
    // Nothing was started.
    expect(agents.runs).toEqual([]);
    expect((await as(both, { url: "/grant-conversations" })).json().conversations).toEqual([]);
  });

  it("is refused at a label the person may not read, in words that do not say whether it exists", async () => {
    const unreadable = await as(onlyA, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Look into this.", label: B },
    });
    const undefinedLabel = await as(onlyA, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Look into this.", label: "no-such-label" },
    });
    expect(unreadable.statusCode).toBe(403);
    expect(unreadable.json().code).toBe("LABEL_NOT_READABLE");
    expect(unreadable.json().error).toBe(LABEL_MESSAGES.notReadable(B, ["public", A]));
    expect(undefinedLabel.statusCode).toBe(403);
    expect(undefinedLabel.json().error).toBe(LABEL_MESSAGES.notReadable("no-such-label", ["public", A]));
  });

  it("opens a granting conversation at the label named, and its Grantmaker runs there and reads no further", async () => {
    const res = await as(both, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Look into the second partner's figures.", label: B },
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().conversation.id as string;
    await settleGrantConversationTurns();
    expect(await labelOf("grant_conversations", id)).toBe(B);
    // The person reads rl-a as well. The run does not: it reads what its label reads.
    expect(agents.runs).toEqual([{ agent: "grantmaker", label: B, reads: [B, "public"].sort() }]);
  });

  it("files a submitted source, and the proposal that carries it, at the label named", async () => {
    const url = `https://example.org/request-labels/${randomUUID()}`;
    const res = await as(both, {
      method: "POST",
      url: "/sources",
      payload: { url, title: "A partner's memo", content: "The memo's text.", label: A },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(await labelOf("sources", res.json().source_id)).toBe(A);
    expect(await labelOf("contributions", res.json().contribution_id)).toBe(A);
    // And nobody who reads rl-b alone can see it was filed.
    const b = await member("only-b", [B]);
    expect((await as(b, { url: `/sources/${res.json().source_id}` })).statusCode).toBe(404);
  });

  it("files a proposed node at the label named", async () => {
    const res = await as(both, {
      method: "POST",
      url: "/claims/propose",
      payload: { claim: `The second partner shipped on time ${randomUUID()}`, label: B },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(await labelOf("contributions", res.json().contribution.id)).toBe(B);
  });
});

describe("a request about something that is already there", () => {
  it("carries that row's label, whichever of the person's labels it is", async () => {
    for (const label of [A, B, "public"]) {
      const res = await as(both, {
        method: "POST",
        url: "/contributions",
        payload: { claim_id: claimAt[label], contribution_type: "challenge", content: `A challenge at ${label}.` },
      });
      expect(res.statusCode, `${label}: ${res.body}`).toBe(201);
      expect(await labelOf("contributions", res.json().contribution.id), label).toBe(label);
    }
  });

  it("is told the row does not exist when the person may not read it", async () => {
    const res = await as(onlyA, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: claimAt[B], contribution_type: "challenge", content: "A challenge." },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "NOT_FOUND", error: "Node not found" });
    // The same answer as for an id that names nothing.
    const none = await as(onlyA, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: randomUUID(), contribution_type: "challenge", content: "A challenge." },
    });
    expect(none.json()).toEqual(res.json());
  });

  it("refuses a label named beside the row that disagrees with it", async () => {
    const res = await as(both, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: claimAt[A], contribution_type: "challenge", content: "A challenge.", label: B },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("LABEL_FOLLOWS_ROW");
  });

  it("asks for a label when a contribution names no node, because then it is new", async () => {
    const payload = { contribution_type: "propose_request", content: "Someone should measure this." };
    const unnamed = await as(both, { method: "POST", url: "/contributions", payload });
    expect(unnamed.statusCode).toBe(400);
    expect(unnamed.json().code).toBe("LABEL_REQUIRED");
    const named = await as(both, { method: "POST", url: "/contributions", payload: { ...payload, label: A } });
    expect(named.statusCode, named.body).toBe(201);
    expect(await labelOf("contributions", named.json().contribution.id)).toBe(A);
  });

  it("orders an assessment at the node's label", async () => {
    const res = await as(both, { method: "POST", url: `/claims/${claimAt[B]}/order` });
    expect(res.statusCode, res.body).toBe(201);
    expect(await labelOf("assessment_orders", res.json().order.id)).toBe(B);
  });
});

describe("a granting conversation and its mandate", () => {
  it("answers each later message at the conversation's label, and funds the mandate there", async () => {
    const started = await as(both, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Draft a mandate.", label: A },
    });
    const id = started.json().conversation.id as string;
    await settleGrantConversationTurns();

    agents.mandate = {
      title: "The first partner's delivery record",
      objective: "Assess what the first partner delivered.",
      expected_cost_owls: 5,
      plan: { items: [] },
    };
    const sent = await as(both, {
      method: "POST",
      url: `/grant-conversations/${id}/messages`,
      payload: { message: "Go ahead and draft it." },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    await settleGrantConversationTurns();
    expect(agents.runs.map((r) => r.label)).toEqual([A, A]);

    const funded = await as(both, { method: "POST", url: `/grant-conversations/${id}/fund`, payload: { budget_owls: 5 } });
    expect(funded.statusCode, funded.body).toBe(200);
    expect(await labelOf("grants", funded.json().grant_id)).toBe(A);
    const [job] = await rawQuery<{ sensitivity_label: string }>(
      `SELECT j.sensitivity_label FROM budget_jobs j JOIN grants g ON g.budget_job_id = j.id WHERE g.id = $1`,
      [funded.json().grant_id]
    );
    expect(job!.sensitivity_label).toBe(A);
  });

  it("is not there for a person who may not read its label", async () => {
    const started = await as(both, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Draft a mandate.", label: B },
    });
    const id = started.json().conversation.id as string;
    await settleGrantConversationTurns();
    agents.runs = [];
    const res = await as(onlyA, {
      method: "POST",
      url: `/grant-conversations/${id}/messages`,
      payload: { message: "Let me in." },
    });
    expect(res.statusCode).toBe(404);
    expect(agents.runs).toEqual([]);
  });
});

describe("an API key", () => {
  it("is minted at a label the person names, and not without one", async () => {
    const unnamed = await as(both, { method: "POST", url: "/api-keys", payload: { name: "no label" } });
    expect(unnamed.statusCode).toBe(400);
    expect(unnamed.json().code).toBe("LABEL_REQUIRED");
    const unreadable = await as(onlyA, { method: "POST", url: "/api-keys", payload: { name: "b", label: B } });
    expect(unreadable.statusCode).toBe(403);

    const minted = await as(both, { method: "POST", url: "/api-keys", payload: { name: "for a", label: A } });
    expect(minted.statusCode, minted.body).toBe(201);
    expect(minted.json()).toMatchObject({ label: A, note: KEY_LABEL_NOTE });
    const listed = (await as(both, { url: "/api-keys" })).json();
    expect(listed.note).toBe(KEY_LABEL_NOTE);
    expect(listed.keys.find((k: { id: string }) => k.id === minted.json().id).label).toBe(A);
  });

  it("reads what its label reads and nothing else its holder may read", async () => {
    const { key } = await mintKey(both, A);
    expect((await withKey(key, { url: `/claims/${claimAt[A]}` })).statusCode).toBe(200);
    expect((await withKey(key, { url: `/claims/${claimAt.public}` })).statusCode).toBe(200);
    // The person reads rl-b. The key does not.
    expect((await as(both, { url: `/claims/${claimAt[B]}` })).statusCode).toBe(200);
    expect((await withKey(key, { url: `/claims/${claimAt[B]}` })).statusCode).toBe(404);
  });

  it("starts new things at the label it was made at when it names none, and at a label it reads when it names one", async () => {
    const { key } = await mintKey(top, TOP);
    const started = await withKey(key, { method: "POST", url: "/grant-conversations", payload: { message: "Draft." } });
    expect(started.statusCode, started.body).toBe(201);
    await settleGrantConversationTurns();
    expect(await labelOf("grant_conversations", started.json().conversation.id)).toBe(TOP);
    expect(agents.runs).toEqual([{ agent: "grantmaker", label: TOP, reads: [A, TOP, "public"].sort() }]);

    // rl-top reads rl-a, so the key may file at rl-a, as its person may from the site.
    agents.runs = [];
    const lower = await withKey(key, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Draft.", label: A },
    });
    expect(lower.statusCode, lower.body).toBe(201);
    await settleGrantConversationTurns();
    expect(await labelOf("grant_conversations", lower.json().conversation.id)).toBe(A);
    expect(agents.runs).toEqual([{ agent: "grantmaker", label: A, reads: [A, "public"].sort() }]);
  });

  it("names no label past the one it was made at, even one its person reads", async () => {
    const { key } = await mintKey(both, A);
    const other = await withKey(key, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Draft.", label: B },
    });
    expect(other.statusCode).toBe(403);
    expect(other.json()).toMatchObject({ code: "LABEL_NOT_READABLE", labels: [A, "public"].sort() });
  });

  it("acts on a row it reads at the row's own label, as its person does", async () => {
    const { key } = await mintKey(top, TOP);
    // rl-top reads rl-a, so the key reads the node, and what it adds there is at rl-a.
    const res = await withKey(key, {
      method: "POST",
      url: "/contributions",
      payload: { claim_id: claimAt[A], contribution_type: "challenge", content: "A challenge." },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(await labelOf("contributions", res.json().contribution.id)).toBe(A);

    // A message into a conversation at a label it reads goes there, and the
    // Grantmaker's turn runs at that conversation's label.
    const asPerson = await as(top, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Draft.", label: A },
    });
    expect(asPerson.statusCode, asPerson.body).toBe(201);
    await settleGrantConversationTurns();
    agents.runs = [];
    const sent = await withKey(key, {
      method: "POST",
      url: `/grant-conversations/${asPerson.json().conversation.id}/messages`,
      payload: { message: "One more thing." },
    });
    expect(sent.statusCode, sent.body).toBe(202);
    await settleGrantConversationTurns();
    expect(agents.runs.map((r) => r.label)).toEqual([A]);
  });

  it("minted before the deployment had a second label works at public", async () => {
    // The column's default is what such a key carries.
    const { createApiKey } = await import("../../src/services/api-key-service.js");
    const old = await createApiKey({ userId: both.id, name: "from before" });
    expect(old.key.workLabel).toBe("public");
    expect((await withKey(old.plaintext, { url: `/claims/${claimAt.public}` })).statusCode).toBe(200);
    expect((await withKey(old.plaintext, { url: `/claims/${claimAt[A]}` })).statusCode).toBe(404);
    const started = await withKey(old.plaintext, {
      method: "POST",
      url: "/grant-conversations",
      payload: { message: "Draft." },
    });
    expect(started.statusCode, started.body).toBe(201);
    expect(await labelOf("grant_conversations", started.json().conversation.id)).toBe("public");
  });

  it("is refused once its holder may no longer read its label", async () => {
    const person = await signIn("loses-a");
    const grantId = await grant({ permission: "read", account_id: person.id, label: A });
    await grant({ permission: "read", account_id: person.id, label: B });
    const { key } = await mintKey(person, A);
    expect((await withKey(key, { url: `/claims/${claimAt[A]}` })).statusCode).toBe(200);
    const removed = await as(admin, { method: "DELETE", url: `/permissions/grants/${grantId}` });
    expect(removed.statusCode, removed.body).toBe(200);
    const res = await withKey(key, { url: `/claims/${claimAt.public}` });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      code: "CREDENTIAL_LABEL_NOT_READABLE",
      error: LABEL_MESSAGES.credentialNotReadable({ label: A, of: "API key" }),
    });
  });
});

describe("an access token", () => {
  const REDIRECT = "https://client.example/callback";

  /** The authorize step an MCP client makes, up to the consent page. */
  async function pendingConsent() {
    const { client } = await registerClient({
      name: `request-labels ${randomUUID()}`,
      redirectUris: [REDIRECT],
      tokenEndpointAuthMethod: "none",
    });
    const verifier = crypto.randomBytes(48).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
    const request = await createAuthorizationRequest({
      client,
      redirectUri: REDIRECT,
      scope: "mcp",
      state: null,
      codeChallenge: challenge,
      resource: null,
    });
    return { client, verifier, requestId: request.id };
  }

  it("reaches as far as the label the person named when they approved the client, through every refresh", async () => {
    const consent = await pendingConsent();
    const unnamed = await as(both, { method: "POST", url: `/oauth/requests/${consent.requestId}/approve`, payload: {} });
    expect(unnamed.statusCode).toBe(400);
    expect(unnamed.json().code).toBe("LABEL_REQUIRED");
    const unreadable = await as(onlyA, {
      method: "POST",
      url: `/oauth/requests/${consent.requestId}/approve`,
      payload: { label: B },
    });
    expect(unreadable.statusCode).toBe(403);

    const approved = await as(both, {
      method: "POST",
      url: `/oauth/requests/${consent.requestId}/approve`,
      payload: { label: B },
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const code = new URL(approved.json().redirect_to).searchParams.get("code")!;
    const first = await exchangeAuthorizationCode({
      code,
      client: consent.client,
      redirectUri: REDIRECT,
      codeVerifier: consent.verifier,
    });
    const second = await refreshAccessToken({ refreshToken: first.refreshToken, client: consent.client });
    const labels = await rawQuery<{ work_label: string }>(
      `SELECT work_label FROM oauth_tokens WHERE user_id = $1 AND client_id = $2`,
      [both.id, consent.client.id]
    );
    expect(labels.map((l) => l.work_label)).toEqual([B, B, B, B]);

    // The client is told its label up front, and its calls are held to it.
    const client = await connect({ Authorization: `Bearer ${second.accessToken}` });
    expect(client.getInstructions()).toContain(connectionLabelNote(B));
    const tools = (await client.listTools()).tools;
    const inputs = (name: string) => {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeTruthy();
      return Object.keys((tool!.inputSchema as { properties?: object }).properties ?? {});
    };
    // A tool that starts something new may name a label; one that adds to
    // what is there takes that thing's.
    for (const name of ["start_grant_conversation", "propose_claim", "submit_source", "save_page", "order_assessment"]) {
      expect(inputs(name), name).toContain("label");
    }
    for (const name of ["submit_contribution", "send_grant_message"]) expect(inputs(name), name).not.toContain("label");
    const mine = toolJson(await client.callTool({ name: "get_my_labels", arguments: {} }));
    expect(mine).toMatchObject({ must_choose: false, works_at: B });
    expect((mine.labels as Array<{ name: string }>).map((l) => l.name)).toEqual(["public", B]);

    const started = toolJson(await client.callTool({ name: "start_grant_conversation", arguments: { message: "Draft." } }));
    await settleGrantConversationTurns();
    expect(await labelOf("grant_conversations", (started.conversation as { id: string }).id)).toBe(B);

    // The hand-written contribution tool follows the same rule as the route.
    const unreadableNode = await client.callTool({
      name: "submit_contribution",
      arguments: { claim_id: claimAt[A], contribution_type: "challenge", content: "A challenge." },
    });
    expect(unreadableNode.isError).toBe(true);
    expect(JSON.stringify(unreadableNode.content)).toContain("NOT_FOUND");
    // On a node at a label rl-b reads, what it adds carries the node's label,
    // through the hand-written tool as through the route.
    const elsewhere = toolJson(
      await client.callTool({
        name: "submit_contribution",
        arguments: { claim_id: claimAt.public, contribution_type: "challenge", content: "A challenge." },
      })
    );
    expect(await labelOf("contributions", (elsewhere.contribution as { id: string }).id)).toBe("public");
    // And a tool that starts something may name a label rl-b reads, and no other.
    const lower = toolJson(
      await client.callTool({ name: "start_grant_conversation", arguments: { message: "Draft.", label: "public" } })
    );
    await settleGrantConversationTurns();
    expect(await labelOf("grant_conversations", (lower.conversation as { id: string }).id)).toBe("public");
    const past = await client.callTool({ name: "start_grant_conversation", arguments: { message: "Draft.", label: A } });
    expect(past.isError).toBe(true);
    expect(JSON.stringify(past.content)).toContain("LABEL_NOT_READABLE");
    const own = toolJson(
      await client.callTool({
        name: "submit_contribution",
        arguments: { claim_id: claimAt[B], contribution_type: "challenge", content: "A challenge." },
      })
    );
    expect(await labelOf("contributions", (own.contribution as { id: string }).id)).toBe(B);
    await client.close();
  });

  it("is not what a signed-in session uses: the MCP endpoint refuses a request with no label of its own", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        "x-api-key": SERVICE_KEY,
        "x-acting-user": both.externalId,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", method: "ping", id: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "CREDENTIAL_LABEL_REQUIRED", error: LABEL_MESSAGES.credentialRequired });
  });
});

describe("the Assistant", () => {
  const results: Array<{ tool: string; text: string; isError: boolean }> = [];
  const call = async (input: AssistantInput, tool: string, args: Record<string, unknown>) => {
    const result = await input.account.call(tool, args);
    results.push({ tool, ...result });
    return result;
  };

  it("works at the label its conversation was started at: its run, its tools and its cards", async () => {
    results.length = 0;
    agents.assistant = (async (input: AssistantInput) => {
      await call(input, "get_my_labels", {});
      await call(input, "start_grant_conversation", { message: "Draft a mandate for the first partner." });
      // A node at a label the conversation does not read is not there.
      await call(input, "get_claim", { claim_id: claimAt[B] });
      // One it reads at another label can be read and not written beside.
      await call(input, "submit_contribution", {
        claim_id: claimAt.public,
        contribution_type: "challenge",
        content: "Text read at rl-a.",
      });
      // Through the Assistant's own executor, as the model's calls go: a
      // held tool aimed at a node at another label is refused there and
      // then, and no card is made for it. One at its own label is held.
      const { createAssistantTools } = await import("../../src/llm/tools/assistant-tools.js");
      const tools = createAssistantTools(input.account as never, {
        hold: input.hold as never,
        note: () => undefined,
        used: () => undefined,
      });
      results.push({
        tool: "order_assessment elsewhere",
        text: await tools.execute("order_assessment", { claim_id: claimAt.public }),
        isError: true,
      });
      results.push({
        tool: "order_assessment",
        text: await tools.execute("order_assessment", { claim_id: claimAt[A] }),
        isError: false,
      });
    }) as never;

    const unnamed = await as(both, { method: "POST", url: "/assistant/conversations", payload: { message: "Hello." } });
    expect(unnamed.statusCode).toBe(400);
    expect(unnamed.json().code).toBe("LABEL_REQUIRED");

    const started = await as(both, {
      method: "POST",
      url: "/assistant/conversations",
      payload: { message: "Where does the first partner stand?", label: A },
    });
    expect(started.statusCode, started.body).toBe(201);
    const id = started.json().conversation.id as string;
    await settleAssistantTurns();
    await settleGrantConversationTurns();

    expect(await labelOf("assistant_conversations", id)).toBe(A);
    // The person reads rl-b too. Neither the Assistant's run nor the
    // Grantmaker it started does.
    expect(agents.runs).toEqual([
      { agent: "assistant", label: A, reads: [A, "public"].sort() },
      { agent: "grantmaker", label: A, reads: [A, "public"].sort() },
    ]);

    const by = (tool: string) => results.find((r) => r.tool === tool)!;
    expect(JSON.parse(by("get_my_labels").text)).toMatchObject({ must_choose: false, works_at: A });
    const convo = JSON.parse(by("start_grant_conversation").text).conversation as { id: string };
    expect(await labelOf("grant_conversations", convo.id)).toBe(A);
    expect(by("get_claim").isError).toBe(true);
    expect(by("submit_contribution").isError).toBe(true);
    expect(JSON.parse(by("submit_contribution").text).error).toEqual({
      code: "LABEL_MISMATCH",
      message: LABEL_MESSAGES.mismatch({ label: A, of: "Assistant conversation" }, "node", "public"),
    });

    // Starting work on a node is not a change to the node: a conversation
    // at A may order an assessment at A of a public node, which A reads.
    // Like any order it is a card first, and it will write at A.
    expect(JSON.parse(by("order_assessment elsewhere").text)).toMatchObject({ held: true });
    expect(JSON.parse(by("order_assessment").text)).toMatchObject({ held: true });

    // One card, for the call that can run. It says where it will write, and pressing it writes there.
    const read = (await as(both, { url: `/assistant/conversations/${id}` })).json().conversation;
    expect(read.label).toBe(A);
    expect(read.held_actions).toHaveLength(2);
    for (const card of read.held_actions) expect(card).toMatchObject({ tool: "order_assessment", status: "held", writes_at: A });
    for (const card of read.held_actions as Array<{ id: string }>) {
      const pressed = await as(both, {
        method: "POST",
        url: `/assistant/conversations/${id}/held/${card.id}`,
        payload: { decision: "run" },
      });
      expect(pressed.statusCode, pressed.body).toBe(200);
      const done = (pressed.json().conversation.held_actions as Array<{ id: string; status: string; result: unknown }>).find(
        (h) => h.id === card.id
      )!;
      expect(done.status, JSON.stringify(done.result)).toBe("done");
    }
    // Both orders are at the conversation's label: the one on the node at A,
    // and the one on the public node, which is an assessment at A of a
    // public claim and leaves public work on it alone.
    for (const claim of [claimAt[A], claimAt.public]) {
      const orders = await rawQuery<{ sensitivity_label: string }>(
        `SELECT sensitivity_label FROM assessment_orders WHERE user_id = $1 AND claim_id = $2`,
        [both.id, claim]
      );
      expect(orders).toEqual([{ sensitivity_label: A }]);
    }

    // The next message is answered at the conversation's label, not asked for one.
    agents.runs = [];
    agents.assistant = null;
    const next = await as(both, {
      method: "POST",
      url: `/assistant/conversations/${id}/messages`,
      payload: { message: "And now?" },
    });
    expect(next.statusCode, next.body).toBe(202);
    await settleAssistantTurns();
    expect(agents.runs).toEqual([{ agent: "assistant", label: A, reads: [A, "public"].sort() }]);
  });

  it("is refused a conversation whose label its person may no longer read", async () => {
    const person = await signIn("loses-b");
    await creditOwls(person.id, 50 * OWL);
    await grant({ permission: "read", account_id: person.id, label: A });
    const readB = await grant({ permission: "read", account_id: person.id, label: B });
    const started = await as(person, {
      method: "POST",
      url: "/assistant/conversations",
      payload: { message: "About the second partner.", label: B },
    });
    expect(started.statusCode, started.body).toBe(201);
    const id = started.json().conversation.id as string;
    await settleAssistantTurns();

    expect((await as(admin, { method: "DELETE", url: `/permissions/grants/${readB}` })).statusCode).toBe(200);
    agents.runs = [];
    const res = await as(person, {
      method: "POST",
      url: `/assistant/conversations/${id}/messages`,
      payload: { message: "Carry on." },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ code: "NOT_FOUND", error: "Conversation not found" });
    await settleAssistantTurns();
    // No run was opened for them at a label they cannot read.
    expect(agents.runs).toEqual([]);
    expect((await as(person, { url: `/assistant/conversations/${id}` })).statusCode).toBe(404);
  });
});

describe("the labels a person may choose", () => {
  it("are the ones they read, each with who reads it, and other labels are counted and not named", async () => {
    const mine = (await as(onlyA, { url: "/labels/mine" })).json();
    expect(mine.must_choose).toBe(true);
    expect(mine.works_at).toBeNull();
    expect(mine.labels.map((l: { name: string }) => l.name)).toEqual(["public", A]);
    const a = mine.labels[1];
    expect(a).toMatchObject({
      name: A,
      description: "One partner's material.",
      reads: ["public"],
      read_by_everyone: false,
      // rl-top reads rl-a, and this person does not read rl-top.
      also_read_from: [],
      also_read_from_others: 1,
    });
    expect(a.who_reads).toBe(
      `People granted the permission to read at "${A}" can read it, and so can people granted it at 1 label ` +
        `you are not cleared to read, which reads "${A}". A source filed here can be opened in full only by ` +
        `people who also hold the permission to open raw sources at "${A}". The others read what the agents ` +
        `wrote from it.`
    );
    expect(mine.labels[0]).toMatchObject({ name: "public", read_by_everyone: true, also_read_from: [], also_read_from_others: 0 });
    expect(JSON.stringify(mine)).not.toContain(TOP);
    expect(JSON.stringify(mine)).not.toContain(B);

    const upper = (await as(top, { url: "/labels/mine" })).json();
    expect(upper.labels.map((l: { name: string }) => l.name)).toEqual(["public", A, TOP]);
    expect(upper.labels[1]).toMatchObject({ name: A, also_read_from: [TOP], also_read_from_others: 0 });
  });
});

describe("opening raw sources", () => {
  let sourceId: string;
  let instanceId: string;
  /** Reads at rl-a, and holds no permission to open its sources. */
  let reader: Person;
  /** Reads at rl-a and may open its raw sources. */
  let opener: Person;
  /** Reads at rl-top (and so rl-a), and may open raw sources at rl-top alone. */
  let topOpener: Person;
  const TEXT = "Shipments rose in the first quarter.\n\nThe partner's own count was 4,112 units.";

  beforeAll(async () => {
    reader = await member("raw-reader", [A]);
    opener = await member("raw-opener", [A]);
    await grant({ permission: "read_sources", account_id: opener.id, label: A });
    topOpener = await member("raw-top-opener", [TOP]);
    await grant({ permission: "read_sources", account_id: topOpener.id, label: TOP });

    const [source] = await rawQuery<{ id: string }>(
      `INSERT INTO sources (url, title, raw_content, sensitivity_label)
       VALUES ($1, 'A partner''s quarterly memo', $2, $3) RETURNING id`,
      [`https://example.org/request-labels/raw/${randomUUID()}`, TEXT, A]
    );
    sourceId = source!.id;
    const { segmentSource } = await import("../../src/services/source-segment-service.js");
    await runAtLabel(A, "a test", () => segmentSource(sourceId));
    const [instance] = await rawQuery<{ id: string }>(
      `INSERT INTO claim_instances (claim_id, source_id, verbatim_text, stance, sensitivity_label)
       VALUES ($1, $2, 'The partner''s own count was 4,112 units.', 'affirms', $3) RETURNING id`,
      [claimAt[A], sourceId, A]
    );
    instanceId = instance!.id;
  });

  it("withholds the document's text from a reader without the permission, and says so", async () => {
    const res = await as(reader, { url: `/sources/${sourceId}/document` });
    expect(res.statusCode, res.body).toBe(200);
    const doc = res.json();
    expect(doc.text_withheld).toEqual(withheldSourceText(A));
    expect(doc.segments.length).toBeGreaterThan(0);
    for (const segment of doc.segments) {
      expect(segment.text).toBeNull();
      expect(segment.label).toBeNull();
    }
    // The document is not shown as empty, and what the agents quoted from it stays.
    expect(doc.total_chars).toBeGreaterThan(40);
    const quoted = [...doc.segments.flatMap((s: { instances: unknown[] }) => s.instances), ...doc.unanchored];
    expect(quoted).toEqual([expect.objectContaining({ instance_id: instanceId, verbatim_text: "The partner's own count was 4,112 units." })]);
    expect(res.body).not.toContain("Shipments rose");
  });

  it("opens it to a reader who holds the permission at the source's label", async () => {
    const doc = (await as(opener, { url: `/sources/${sourceId}/document` })).json();
    expect(doc.text_withheld).toBeUndefined();
    expect(doc.segments.map((s: { text: string | null }) => s.text).join(" ")).toContain("Shipments rose in the first quarter.");
  });

  it("does not follow what a label reads: the permission at rl-top does not open an rl-a source", async () => {
    const doc = (await as(topOpener, { url: `/sources/${sourceId}/document` })).json();
    expect(doc.text_withheld).toEqual(withheldSourceText(A));
  });

  it("holds an agent acting for the person to the same permission, over MCP", async () => {
    const { key } = await mintKey(reader, A);
    const client = await connect({ "x-api-key": key });
    const doc = toolJson(await client.callTool({ name: "get_source_document", arguments: { source_id: sourceId } }));
    expect(doc.text_withheld).toEqual(withheldSourceText(A));
    expect(JSON.stringify(doc)).not.toContain("Shipments rose");
    await client.close();
  });

  it("withholds a finding's segment heading in the examinations read as the document read does (review 3, finding 7)", async () => {
    const HEADING = "SECRETHEAD Quarterly shipments";
    const [segment] = await rawQuery<{ id: string }>(
      `UPDATE source_segments SET label = $2
        WHERE id = (SELECT id FROM source_segments WHERE source_id = $1 ORDER BY ordinal LIMIT 1) RETURNING id`,
      [sourceId, HEADING]
    );
    const [exam] = await rawQuery<{ id: string }>(
      `INSERT INTO examinations (scope, trigger, source_id, brief, facets, requested_by, sensitivity_label)
       VALUES ('document', 'mechanical', $1, 'Check the count.', ARRAY['numbers'], 'curator', $2) RETURNING id`,
      [sourceId, A]
    );
    await rawQuery(
      `INSERT INTO examination_findings (examination_id, segment_id, facet, statement, evidence, sensitivity_label)
       VALUES ($1, $2, 'numbers', 'The count is the partner''s own.', 'Stated in the memo.', $3)`,
      [exam!.id, segment!.id, A]
    );
    const read = async (who: Person) => {
      const res = await as(who, { url: `/sources/${sourceId}/examinations` });
      expect(res.statusCode, res.body).toBe(200);
      return { body: res.body, exam: res.json().examinations[0] };
    };
    // Without the permission: the finding as the agent wrote it, no heading, and a notice that says why.
    for (const who of [reader, topOpener]) {
      const { body, exam: seen } = await read(who);
      expect(seen.findings).toEqual([expect.objectContaining({ statement: "The count is the partner's own.", segment_id: segment!.id, segment_label: null })]);
      expect(seen.headings_withheld).toEqual(withheldSourceText(A));
      expect(body).not.toContain("SECRETHEAD");
    }
    // With it: the heading.
    const open = await read(opener);
    expect(open.exam.findings[0].segment_label).toBe(HEADING);
    expect(open.exam.headings_withheld).toBeUndefined();
    // The same over MCP, for an agent acting for the person.
    const { key } = await mintKey(reader, A);
    const client = await connect({ "x-api-key": key });
    const overMcp = toolJson(await client.callTool({ name: "get_source_examinations", arguments: { source_id: sourceId } }));
    expect(JSON.stringify(overMcp)).not.toContain("SECRETHEAD");
    expect(overMcp.examinations[0].headings_withheld).toEqual(withheldSourceText(A));
    await client.close();
  });

  it("leaves a public source open to every member", async () => {
    const [source] = await rawQuery<{ id: string }>(
      `INSERT INTO sources (url, title, raw_content, sensitivity_label)
       VALUES ($1, 'A public page', 'Anyone may read this page.', 'public') RETURNING id`,
      [`https://example.org/request-labels/raw/${randomUUID()}`]
    );
    await runAtLabel("public", "a test", async () => {
      const { segmentSource } = await import("../../src/services/source-segment-service.js");
      await segmentSource(source!.id);
    });
    const doc = (await as(reader, { url: `/sources/${source!.id}/document` })).json();
    expect(doc.text_withheld).toBeUndefined();
    expect(JSON.stringify(doc)).toContain("Anyone may read this page.");
  });

  it("withholds the parts of a run's log that hold source text, and shows the rest", async () => {
    let runId = "";
    await runAtLabel(A, "a test", () =>
      withAgent("steward", async () => {
        const trace = getUsageContext().trace!;
        runId = trace.runId;
        recordAgentStep(trace, "assistant", { content: [{ type: "text", text: "I will open the memo." }], stopReason: "tool_use" });
        recordAgentStep(trace, "tool_results", [
          { name: "provenance_read_source", input: { source_id: sourceId }, output: JSON.stringify({ text: TEXT }) },
          { name: "get_claim", input: { claim_id: claimAt[A] }, output: JSON.stringify({ claim: "kept" }) },
        ]);
        await trace.tail;
      })
    );
    expect(runId).not.toBe("");
    const steps = await rawQuery<{ seq: number; kind: string }>(
      `SELECT seq, kind FROM agent_steps WHERE run_id = $1 ORDER BY seq`,
      [runId]
    );
    const toolStep = steps.find((s) => s.kind === "tool_results")!.seq;
    const sayStep = steps.find((s) => s.kind === "assistant")!.seq;

    const withheld = (await as(reader, { url: `/runs/${runId}/steps/${toolStep}` })).json();
    expect(withheld.content[0]).toEqual({
      name: "provenance_read_source",
      input: { source_id: sourceId },
      output: withheldRunSourceText(A, [A]),
    });
    expect(withheld.content[1].output).toBe(JSON.stringify({ claim: "kept" }));
    expect(withheld.hash).toBeTruthy();
    const said = (await as(reader, { url: `/runs/${runId}/steps/${sayStep}` })).json();
    expect(said.content.content[0].text).toBe("I will open the memo.");
    const listed = (await as(reader, { url: `/runs/${runId}/steps` })).json();
    expect(JSON.stringify(listed)).not.toContain("Shipments rose");
    expect(JSON.stringify(listed)).toContain("(withheld: text from a source)");

    const open = (await as(opener, { url: `/runs/${runId}/steps/${toolStep}` })).json();
    expect(open.content[0].output).toBe(JSON.stringify({ text: TEXT }));
  });

  // A run with private reasons, at a label, and its log (services/run-view-service.ts; llm/run-visibility.ts,
  // REASONS_A_LABEL_COVERS). Each run is one model turn and one batch of tool results.
  async function privateRun(agent: string, reasons: string[], results: Array<{ name: string; output: string }>): Promise<{ id: string; toolStep: number; sayStep: number }> {
    let id = "";
    await runAtLabel(A, "a test", () =>
      withAgent(agent, async () => {
        const trace = getUsageContext().trace!;
        id = trace.runId;
        for (const reason of reasons) markCurrentRunPrivate(reason);
        recordAgentStep(trace, "assistant", { content: [{ type: "text", text: "I will look at what the system holds." }], stopReason: "tool_use" });
        recordAgentStep(trace, "tool_results", results.map((r) => ({ ...r, input: {} })));
        await trace.tail;
      })
    );
    const steps = await rawQuery<{ seq: number; kind: string }>(`SELECT seq, kind FROM agent_steps WHERE run_id = $1 ORDER BY seq`, [id]);
    return { id, toolStep: steps.find((s) => s.kind === "tool_results")!.seq, sayStep: steps.find((s) => s.kind === "assistant")!.seq };
  }
  const ROWS = JSON.stringify({ rows: [["widgets-sold", 4112]] });
  const PRINTED = JSON.stringify({ stdout: "4112 widgets-sold in runs/run-7.jsonl" });
  // What a withheld listing must not carry is looked for by a word no hash, id
  // or timestamp can hold: a run's step hashes are hex, and once in a few
  // hundred runs one of them contained "4112".
  const CAME_BACK = "widgets-sold";

  it("serves the log of a run that read an organization's data to a member who reads the run's label, with what came back held to read_sources", async () => {
    const run = await privateRun("steward", ["tool:warehouse__run_query", "tool:run_command", "tool:keep_reading"], [
      { name: "warehouse__run_query", output: ROWS },
      { name: "run_command", output: PRINTED },
      { name: "keep_reading", output: JSON.stringify({ address: "reading:1" }) },
    ]);
    const [row] = await rawQuery<{ private_reasons: string[] }>(`SELECT private_reasons FROM agent_runs WHERE id = $1`, [run.id]);
    expect(row!.private_reasons).toEqual(expect.arrayContaining(["tool:warehouse__run_query", "tool:run_command"]));

    // A member who reads rl-a and may not open its sources: the run, its reasoning and its calls, and not what came back.
    const summary = (await as(reader, { url: `/runs/${run.id}` })).json();
    expect(summary).toMatchObject({ id: run.id, agent: "steward", public: false, steps_recorded: 2 });
    expect(summary.withheld).toBeUndefined();
    const said = (await as(reader, { url: `/runs/${run.id}/steps/${run.sayStep}` })).json();
    expect(said.content.content[0].text).toBe("I will look at what the system holds.");
    const step = (await as(reader, { url: `/runs/${run.id}/steps/${run.toolStep}` })).json();
    expect(step.content[0].output).toEqual(withheldRunSourceText(A, [A]));
    expect(step.content[1].output).toEqual(withheldRunSourceText(A, [A]));
    expect(step.content[2].output).toBe(JSON.stringify({ address: "reading:1" }));
    const listed = JSON.stringify((await as(reader, { url: `/runs/${run.id}/steps` })).json());
    expect(listed).not.toContain(CAME_BACK);
    expect((await as(reader, { url: `/runs/${run.id}/verify` })).json()).toMatchObject({ run_id: run.id, intact: true });

    // One who may open raw sources at rl-a reads what came back too.
    const opened = (await as(opener, { url: `/runs/${run.id}/steps/${run.toolStep}` })).json();
    expect(opened.content[0].output).toBe(ROWS);
    expect(opened.content[1].output).toBe(PRINTED);

    // A member who does not read rl-a is told nothing of the run, as of any row at a label they do not read.
    const elsewhere = await member("raw-elsewhere", [B]);
    for (const url of [`/runs/${run.id}`, `/runs/${run.id}/steps`, `/runs/${run.id}/steps/${run.toolStep}`, `/runs/${run.id}/verify`]) {
      expect((await as(elsewhere, { url })).statusCode).toBe(404);
    }
  });

  it("serves a Redactor's run and Audit's check of a redaction the same way, and no other Audit run", async () => {
    const redaction = await privateRun("redactor", ["tool:get_page_to_redact", "tool:redact", "tool:finish_redaction"], [
      { name: "get_page_to_redact", output: JSON.stringify({ text: TEXT }) },
      { name: "redact", output: JSON.stringify({ part_now_reads: "The count was [redacted: commercial figures]." }) },
    ]);
    const forReader = (await as(reader, { url: `/runs/${redaction.id}/steps/${redaction.toolStep}` })).json();
    expect(forReader.content[0].output).toEqual(withheldRunSourceText(A, [A]));
    expect(forReader.content[1].output).toBe(JSON.stringify({ part_now_reads: "The count was [redacted: commercial figures]." }));
    expect((await as(opener, { url: `/runs/${redaction.id}/steps/${redaction.toolStep}` })).json().content[0].output).toBe(JSON.stringify({ text: TEXT }));

    const check = await privateRun("audit", [REDACTION_CHECK_REASON, "tool:get_redaction_to_check", "tool:record_fidelity_outcome"], [
      { name: "get_redaction_to_check", output: JSON.stringify({ parts: [] }) },
    ]);
    expect((await as(reader, { url: `/runs/${check.id}` })).json()).toMatchObject({ agent: "audit", public: false, steps_recorded: 2 });

    // An audit of anything else starts private because its context can carry operator data, and a label does not cover that.
    const other = await privateRun("audit", ["tool:get_redaction_policy"], [{ name: "get_redaction_policy", output: "{}" }]);
    expect((await as(reader, { url: `/runs/${other.id}` })).json()).toMatchObject({ withheld: true, private_reasons: ["agent:audit", "tool:get_redaction_policy"] });
  });

  it("keeps withheld from members a run with a reason no label covers, whatever else it read", async () => {
    // A report's record is served to nobody but the service, a funder's words and a person's own conversation are theirs.
    for (const [agent, reasons] of [
      ["steward", ["tool:warehouse__run_query", "tool:raise_issue"]],
      ["steward", ["tool:run_command", "tool:get_contributor_profile"]],
      ["researcher", ["tool:run_command", "input:grantmaker-brief"]],
      ["lookout", ["tool:warehouse__run_query", "input:private-grantmaking"]],
      ["assistant", ["tool:warehouse__run_query"]],
      ["grantmaker", ["input:private-grantmaking"]],
    ] as Array<[string, string[]]>) {
      const run = await privateRun(agent, reasons, [{ name: "warehouse__run_query", output: ROWS }]);
      for (const who of [reader, opener]) {
        const summary = (await as(who, { url: `/runs/${run.id}` })).json();
        expect(summary.withheld, `${agent} ${reasons.join(",")}`).toBe(true);
        expect(summary.private_reasons).toEqual(expect.arrayContaining(reasons));
        const step = (await as(who, { url: `/runs/${run.id}/steps/${run.toolStep}` })).json();
        expect(step.withheld).toBe(true);
        expect(JSON.stringify(step)).not.toContain(CAME_BACK);
        expect((await as(who, { url: `/runs/${run.id}/verify` })).json().withheld).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Nothing a request writes lands anywhere but at its label.
//
// A request reaches many rows through services several calls down from its
// route: a ledger row, an allocation, a message to a node's Steward, an
// event. Before a request had a label every one of them was stamped
// `public`, and a ledger row's display text is the first words of the node
// it is for, so funding a private node told the public ledger what the
// node says. So the check is on the database, not on the route: count the
// rows of every labelled table at every label, make the request, count
// again, and nothing may have changed at any label but the one the request
// was for.

let labelledTables: string[] | null = null;

/** Rows per table per label, as the owner sees them. */
async function census(): Promise<Map<string, number>> {
  labelledTables ??= (
    await rawQuery<{ t: string }>(
      `SELECT c.relname::text AS t
         FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attname = 'sensitivity_label' AND NOT a.attisdropped`
    )
  ).map((r) => r.t).sort();
  const rows = await rawQuery<{ t: string; l: string; n: number }>(
    labelledTables
      .map((t) => `SELECT '${t}' AS t, sensitivity_label AS l, count(*)::int AS n FROM "${t}" GROUP BY sensitivity_label`)
      .join(" UNION ALL ")
  );
  return new Map(rows.map((r) => [`${r.t} at ${r.l}`, r.n]));
}

/**
 * Make a request, and check that the only label any row count moved at is
 * `label`. Returns the response and the tables that changed there.
 */
async function writesOnlyAt<T>(label: string, what: string, act: () => Promise<T>): Promise<{ res: T; wrote: string[] }> {
  const before = await census();
  const res = await act();
  await settleAssistantTurns();
  await settleGrantConversationTurns();
  // What a request writes without waiting for it (an enqueue event) lands a moment later.
  await new Promise((r) => setTimeout(r, 80));
  const after = await census();
  const elsewhere: string[] = [];
  const wrote: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const delta = (after.get(key) ?? 0) - (before.get(key) ?? 0);
    if (delta === 0) continue;
    if (key.endsWith(` at ${label}`)) wrote.push(key.slice(0, -` at ${label}`.length));
    else elsewhere.push(`${key}: ${delta > 0 ? "+" : ""}${delta}`);
  }
  expect(elsewhere, `${what}: rows changed at a label other than ${label}`).toEqual([]);
  return { res, wrote: wrote.sort() };
}

/** A mandate at `label`, funded by `funder`, with its budget job and escrow. */
async function mandateAt(label: string, funder: Person): Promise<{ grantId: string; jobId: string }> {
  const [job] = await rawQuery<{ id: string }>(
    `INSERT INTO budget_jobs (user_id, kind, budget_micro_usd, status, sensitivity_label)
     VALUES ($1, 'grant', $2, 'running', $3) RETURNING id`,
    [funder.id, 20 * OWL, label]
  );
  await rawQuery(`INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, job_id) VALUES ($1, $2, 'escrow_hold', $3)`, [
    funder.id,
    -20 * OWL,
    job!.id,
  ]);
  const [g] = await rawQuery<{ id: string }>(
    `INSERT INTO grants (funder_user_id, budget_job_id, name, policy, status, pace, sensitivity_label)
     VALUES ($1, $2, $3, 'agent', 'active', '{"kind":"as_needed"}'::jsonb, $4) RETURNING id`,
    [funder.id, job!.id, `A request-labels mandate ${randomUUID().slice(0, 8)}`, label]
  );
  return { grantId: g!.id, jobId: job!.id };
}

describe("the leak a request without a label made", () => {
  const visibleLedger = (labels: string[], claimId: string) =>
    readViewsAs(labels, `SELECT status, label FROM ledger WHERE target_node_id = $1`, [claimId]);

  it("is closed: funding a private node writes its ledger row, allocation, message and event at the node's label", async () => {
    const secret = `A-ONLY ${randomUUID()}: the first partner will miss its covenant`;
    const [claim] = await rawQuery<{ id: string }>(
      `INSERT INTO claims (text, steward_state, tagged_at, sensitivity_label) VALUES ($1, 'done', now(), $2) RETURNING id`,
      [secret, A]
    );
    const publicOnly = await member("reads-public", []);
    expect((await as(publicOnly, { url: `/claims/${claim!.id}` })).statusCode).toBe(404);

    const { res, wrote } = await writesOnlyAt(A, "funding a node at rl-a", () =>
      as(onlyA, { method: "POST", url: `/claims/${claim!.id}/contribute`, payload: { owls: 3 } })
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(wrote).toEqual(expect.arrayContaining(["action_allocations", "actions"]));

    for (const [table, column] of [
      ["actions", "claim_id"],
      ["action_allocations", "claim_id"],
      ["node_messages", "node_id"],
      ["enqueue_events", "claim_id"],
    ] as const) {
      const labels = await rawQuery<{ sensitivity_label: string }>(
        `SELECT DISTINCT sensitivity_label FROM ${table} WHERE ${column} = $1`,
        [claim!.id]
      );
      expect(labels.map((l) => l.sensitivity_label), table).toEqual(labels.length > 0 ? [A] : []);
    }
    // The ledger row's display text is the node's own words. A reader of
    // public alone is shown no such row; a reader of rl-a is.
    expect(await visibleLedger(["public"], claim!.id)).toEqual([]);
    expect(JSON.stringify(await readViewsAs(["public"], `SELECT label FROM ledger`))).not.toContain("A-ONLY");
    expect((await visibleLedger([A, "public"], claim!.id)).map((r) => r.label)).toEqual([secret.slice(0, 300)]);
  });

  it("leaves a finished ledger row for the node at the node's label when it is opened again", async () => {
    const claimId = await seedClaimAt(A);
    const [action] = await rawQuery<{ id: string }>(
      `INSERT INTO actions (kind, exclusion_group, variant, claim_id, label, cost_est_micro_usd, status, sensitivity_label)
       VALUES ('assess', $1, 'standard', $2, 'A finished pass', 1000000, 'done', $3) RETURNING id`,
      [`assess:${claimId}`, claimId, A]
    );
    const { res } = await writesOnlyAt(A, "funding a node whose last pass is finished", () =>
      as(onlyA, { method: "POST", url: `/claims/${claimId}/contribute`, payload: { owls: 3 } })
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(await labelOf("actions", action!.id)).toBe(A);
    expect(await visibleLedger(["public"], claimId)).toEqual([]);
  });

  it("stays closed whichever of two unrelated labels the person funds at", async () => {
    for (const label of [A, B]) {
      const claimId = await seedClaimAt(label);
      const { res } = await writesOnlyAt(label, `funding a node at ${label}`, () =>
        as(both, { method: "POST", url: `/claims/${claimId}/contribute`, payload: { owls: 2 } })
      );
      expect(res.statusCode, res.body).toBe(200);
    }
  });
});

describe("every route that writes, driven against a private target", () => {
  type Drive = () => Promise<{ statusCode: number; body: string; json: () => any }>;

  /** A rejected contribution at rl-a by `both`, with its review, to appeal. */
  async function rejectedContribution(): Promise<string> {
    const [c] = await rawQuery<{ id: string }>(
      `INSERT INTO contributions (claim_id, contributor_id, contribution_type, content, review_status, sensitivity_label)
       VALUES ($1, $2, 'challenge', 'A challenge that was rejected.', 'rejected', $3) RETURNING id`,
      [claimAt[A], both.id, A]
    );
    await rawQuery(
      `INSERT INTO contribution_reviews (contribution_id, decision, reasoning, confidence, sensitivity_label)
       VALUES ($1, 'reject', 'Not sound.', 0.9, $2)`,
      [c!.id, A]
    );
    return c!.id;
  }

  async function grantConversationAt(label: string, drafted: boolean): Promise<string> {
    agents.mandate = drafted
      ? { title: "A drafted mandate", objective: "Assess it.", expected_cost_owls: 5, plan: { items: [] } }
      : null;
    const res = await as(both, { method: "POST", url: "/grant-conversations", payload: { message: "Draft.", label } });
    expect(res.statusCode, res.body).toBe(201);
    await settleGrantConversationTurns();
    agents.mandate = null;
    return res.json().conversation.id;
  }

  async function assistantConversationAt(label: string, script?: (input: AssistantInput) => Promise<void>): Promise<string> {
    agents.assistant = (script ?? null) as never;
    const res = await as(both, { method: "POST", url: "/assistant/conversations", payload: { message: "Hello.", label } });
    expect(res.statusCode, res.body).toBe(201);
    await settleAssistantTurns();
    agents.assistant = null;
    return res.json().conversation.id;
  }

  async function pageAt(label: string): Promise<string> {
    const res = await as(both, { method: "POST", url: "/pages", payload: { title: "A page", body: "Some text.", label } });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().page.id;
  }

  /** A claim at rl-a with a published formal statement, an open bounty, and a prize claim by `both`. */
  async function prizeClaimAtA(): Promise<{ claimId: string; prizeClaimId: string; attemptId: string }> {
    const claimId = await seedClaimAt(A);
    const [f] = await rawQuery<{ id: string }>(
      `INSERT INTO claim_formalizations
         (claim_id, version, pin_id, lean_toolchain, mathlib_rev, image_digest, namespace, statement_source,
          source_hash, expr_hash, pp_type, constants, definitions_axioms, witness_present, status, authored_by, sensitivity_label)
       VALUES ($1, 1, 'mathlib-v4.33.1', 'leanprover/lean4:v4.33.1', $2, 'sha256:img', $3, 'def Statement : Prop := True',
               $4, $5, 'True', '[]', '[]', false, 'published', 'claim_steward', $6) RETURNING id`,
      [claimId, randomUUID().replace(/-/g, ""), `Minerval.S${randomUUID().slice(0, 8)}_v1`, `src-${randomUUID()}`, `expr-${randomUUID()}`, A]
    );
    const mandate = await mandateAt(A, both);
    const [bounty] = await rawQuery<{ id: string }>(
      `INSERT INTO bounties (claim_id, formalization_id, posted_by_grant_id, amount_micro_usd, status, rules_version, rationale, sensitivity_label)
       VALUES ($1, $2, $3, 250000000, 'open', 'rules-v1', 'A test bounty', $4) RETURNING id`,
      [claimId, f!.id, mandate.grantId, A]
    );
    const [contribution] = await rawQuery<{ id: string }>(
      `INSERT INTO contributions (claim_id, contributor_id, contribution_type, content, review_status, sensitivity_label)
       VALUES ($1, $2, 'claim_prize', 'A prize claim.', 'checking', $3) RETURNING id`,
      [claimId, both.id, A]
    );
    const [prizeClaim] = await rawQuery<{ id: string }>(
      `INSERT INTO prize_claims
         (contribution_id, bounty_id, claim_id, formalization_id, claimant_id, direction, status, rules_version, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5, 'proof', 'accepted', 'rules-v1', $6) RETURNING id`,
      [contribution!.id, bounty!.id, claimId, f!.id, both.id, A]
    );
    const [attempt] = await rawQuery<{ id: string }>(
      `INSERT INTO proof_attempts (claim_id, formalization_id, model, variant, effort, status, ceiling_micro_usd, spent_micro_usd, sensitivity_label)
       VALUES ($1, $2, 'solver', 'max', 'max', 'running', 100000000, 0, $3) RETURNING id`,
      [claimId, f!.id, A]
    );
    return { claimId, prizeClaimId: prizeClaim!.id, attemptId: attempt!.id };
  }

  const post = (person: Person, url: string, payload?: unknown) => as(person, { method: "POST", url, payload: payload ?? {} });

  /** The organization's own party, which a connection or a set of files belongs to here. */
  async function ownParty(): Promise<string> {
    await rawQuery(
      `INSERT INTO parties (name, is_own_organization) SELECT $1, true WHERE NOT EXISTS (SELECT 1 FROM parties WHERE is_own_organization)`,
      [OWN_ORGANIZATION]
    );
    const [party] = await rawQuery<{ id: string }>(`SELECT id FROM parties WHERE is_own_organization`);
    return party!.id;
  }

  /** An address nothing answers at: a connection is added and changed all the same, and shows as failing. */
  const NO_SERVER = "http://127.0.0.1:9/mcp";

  /** A set of files at `label`: an uploaded one, open or closed, or a registered directory whose walk failed. */
  async function fileSetAt(label: string, kind: "open" | "closed" | "failed_directory"): Promise<string> {
    const tag = randomUUID().slice(0, 8);
    const slug = `sweep-${tag}`;
    const directory = kind === "failed_directory";
    const [row] = await rawQuery<{ id: string }>(
      `INSERT INTO file_sets (name, slug, origin, storage_key, party_id, stake, sensitivity_label, state, problem)
       VALUES ($1, $2, $3, $4, $5, 'The organization holds these files.', $6, $7, $8) RETURNING id`,
      [
        `Sweep set ${tag}`,
        slug,
        directory ? "directory" : "upload",
        directory ? "registered" : slug,
        await ownParty(),
        label,
        directory ? "failed" : "open",
        directory ? "The directory could not be hashed." : null,
      ]
    );
    if (!directory) {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      mkdirSync(join(fileSetDirs.store, slug), { recursive: true });
      if (kind === "closed") {
        writeFileSync(join(fileSetDirs.store, slug, "a.txt"), "a\n");
        await rawQuery(
          `INSERT INTO file_set_files (file_set_id, path, bytes, sha256, sensitivity_label) VALUES ($1, 'a.txt', 2, $2, $3)`,
          [row!.id, "87428fc522803d31065e7bce3cf03fe475096631e5e07bbd7a0fde60c4cf25c7", label]
        );
        await rawQuery(`UPDATE file_sets SET state = 'closed', file_count = 1, total_bytes = 2, manifest_hash = 'm', closed_at = now() WHERE id = $1`, [row!.id]);
      }
    }
    return row!.id;
  }

  /** A connection at `label`, as an administrator who reads it added it. The administrator's acts on it work at its label. */
  async function connectionAt(label: string): Promise<string> {
    const tag = randomUUID().slice(0, 8);
    const [row] = await rawQuery<{ id: string }>(
      `INSERT INTO connections (name, tool_prefix, url, party_id, stake, sensitivity_label)
       VALUES ($1, $2, $3, $4, 'The organization runs this system.', $5) RETURNING id`,
      [`Sweep connection ${tag}`, `sweep_${tag}`, NO_SERVER, await ownParty(), label]
    );
    return row!.id;
  }

  /**
   * One request for each route whose label comes from a row, against a row
   * at rl-a, made by the person who also reads rl-b. Each entry builds what
   * the route needs first (not counted) and returns the request to count.
   */
  /** A request at rl-a, for the routes that write on a request's record. */
  const requestAtA = async () => {
    const { fileRequest } = await import("../../src/services/request-service.js");
    return runAtLabel(A, "a test", () =>
      fileRequest({
        ask: `Find the first partner's own count (${randomUUID()}).`,
        why: "The node turns on it.",
        satisfiedBy: "The count, with its date.",
        claimIds: [claimAt[A]!],
        filer: { kind: "admin", agent: "claim_steward" },
      })
    );
  };

  /** A Correspondent at `label`, on a mandate `both` manages. */
  async function correspondentAt(label: string): Promise<string> {
    const { grantId } = await mandateAt(label, both);
    const [c] = await rawQuery<{ id: string }>(
      `INSERT INTO correspondents (grant_id, title, brief, audience, heartbeat_hours, created_by, sensitivity_label)
       VALUES ($1, 'The first partner, weekly', $2, 'The partner team', 168, 'grantmaker', $3) RETURNING id`,
      [grantId, "Report what changed on the first partner's nodes, plainly, for the people who manage the account.", label]
    );
    return c!.id;
  }

  /** An email follow of a Correspondent at `label`, started by `both` and not yet confirmed. */
  async function emailFollowAt(label: string): Promise<string> {
    const correspondentId = await correspondentAt(label);
    const [s] = await rawQuery<{ id: string }>(
      `INSERT INTO email_subscriptions (address, account_id, correspondent_id, cadence, unsubscribe_token, sensitivity_label)
       VALUES ($1, $2, $3, 'each', $4, $5) RETURNING id`,
      [`rl-${randomUUID().slice(0, 8)}@example.org`, both.id, correspondentId, randomUUID(), label]
    );
    return s!.id;
  }

  /** One output of a Correspondent at `label`. */
  async function correspondentUpdateAt(label: string): Promise<string> {
    const correspondentId = await correspondentAt(label);
    const [u] = await rawQuery<{ id: string }>(
      `INSERT INTO correspondent_updates (correspondent_id, grant_id, title, body, sensitivity_label)
       SELECT id, grant_id, 'This week', 'Nothing on the first partner moved this week.', sensitivity_label
         FROM correspondents WHERE id = $1 RETURNING id`,
      [correspondentId]
    );
    return u!.id;
  }

  const FROM_A_ROW: Record<string, () => Promise<Drive>> = {
    // Mounted only where the deployment creates its own owls (OWLS=created), which this one does not, so the
    // request is answered as not found here. tests/db/created-owls.test.ts creates owls into a mandate at a
    // private label and reads who is shown what of it.
    "POST /owls/created": async () => {
      const mandate = await mandateAt(A, both);
      return () => post(admin, "/owls/created", { amount_owls: 1, mandate_id: mandate.grantId });
    },
    // Sets of files: a director's upload, and an administrator's walk of a registered directory.
    "PUT /file-sets/:file_set_id/files/*": async () => {
      const id = await fileSetAt(A, "open");
      return () =>
        app.inject({
          method: "PUT",
          url: `/file-sets/${id}/files/notes/one.txt`,
          headers: { "x-api-key": SERVICE_KEY, "x-acting-user": both.externalId, "content-type": "application/octet-stream" },
          payload: Buffer.from("one\n"),
        });
    },
    "POST /file-sets/:file_set_id/close": async () => {
      const id = await fileSetAt(A, "open");
      await rawQuery(
        `INSERT INTO file_set_files (file_set_id, path, bytes, sha256, sensitivity_label) VALUES ($1, 'a.txt', 2, $2, $3)`,
        [id, "87428fc522803d31065e7bce3cf03fe475096631e5e07bbd7a0fde60c4cf25c7", A]
      );
      return () => post(both, `/file-sets/${id}/close`);
    },
    "PATCH /file-sets/:file_set_id": async () => {
      const id = await fileSetAt(A, "closed");
      return () => as(both, { method: "PATCH", url: `/file-sets/${id}`, payload: { enabled: false } });
    },
    "POST /file-sets/:file_set_id/rehash": async () => {
      const id = await fileSetAt(A, "failed_directory");
      return async () => {
        const res = await post(admin, `/file-sets/${id}/rehash`);
        // The walk goes on after the answer: wait for it to close the set, so that what it wrote is counted.
        for (let i = 0; i < 100; i++) {
          const [set] = await rawQuery<{ state: string }>(`SELECT state FROM file_sets WHERE id = $1`, [id]);
          if (set?.state === "closed" || set?.state === "failed") break;
          await new Promise((r) => setTimeout(r, 50));
        }
        return res;
      };
    },
    "PATCH /connections/:connection_id": async () => {
      const id = await connectionAt(A);
      return () => as(admin, { method: "PATCH", url: `/connections/${id}`, payload: { calls_per_minute: 30 } });
    },
    "POST /connections/:connection_id/look": async () => {
      const id = await connectionAt(A);
      return () => post(admin, `/connections/${id}/look`);
    },
    "PUT /connections/:connection_id/tools": async () => {
      const id = await connectionAt(A);
      return () => as(admin, { method: "PUT", url: `/connections/${id}/tools`, payload: { offered: [] } });
    },
    "POST /connections/:connection_id/writes/:call_id/decision": async () => {
      // A call that waits for an administrator, as a run at the connection's label made it.
      const id = await connectionAt(A);
      const [call] = await rawQuery<{ id: string }>(
        `INSERT INTO connection_calls (connection_id, tool, arguments, writes, outcome, held_at, sensitivity_label)
         VALUES ($1, 'file_ticket', '{"title":"sweep"}'::jsonb, true, 'held', now(), $2) RETURNING id`,
        [id, A]
      );
      return () => post(admin, `/connections/${id}/writes/${call!.id}/decision`, { decision: "decline", note: "Not this one." });
    },
    "PUT /connections/:connection_id/credential": async () => {
      process.env.CREDENTIAL_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
      const id = await connectionAt(A);
      return () => as(admin, { method: "PUT", url: `/connections/${id}/credential`, payload: { credential: "sweep-token" } });
    },
    "DELETE /connections/:connection_id/credential": async () => {
      process.env.CREDENTIAL_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
      const id = await connectionAt(A);
      const given = await as(admin, { method: "PUT", url: `/connections/${id}/credential`, payload: { credential: "sweep-token" } });
      expect(given.statusCode, given.body).toBe(200);
      return () => as(admin, { method: "DELETE", url: `/connections/${id}/credential` });
    },
    "POST /claims/:claim_id/order": async () => {
      const id = await seedClaimAt(A);
      return () => post(both, `/claims/${id}/order`);
    },
    "POST /claims/:claim_id/contribute": async () => {
      const id = await seedClaimAt(A);
      return () => post(both, `/claims/${id}/contribute`, { owls: 2 });
    },
    "POST /claims/:claim_id/fund": async () => {
      const id = await seedClaimAt(A);
      return () => post(both, `/claims/${id}/fund`, { owls: 0.25 });
    },
    "POST /claims/:claim_id/fund/withdraw": async () => {
      const id = await seedClaimAt(A);
      // The first gift starts a pass from the fund; the second stays in it while that pass is underway.
      for (const owls of [0.25, 0.25]) {
        const given = await post(both, `/claims/${id}/fund`, { owls });
        expect(given.statusCode, given.body).toBe(200);
      }
      return () => post(both, `/claims/${id}/fund/withdraw`);
    },
    "POST /claims/:claim_id/decompose": async () => {
      const id = await seedClaimAt(A);
      return () => post(both, `/claims/${id}/decompose`, { budget_owls: 6 });
    },
    "PATCH /claims/:claim_id": async () => {
      // Open to a direct service caller alone: a service key of the person's, minted for rl-a.
      const { createApiKey } = await import("../../src/services/api-key-service.js");
      const key = await createApiKey({ userId: both.id, name: "seeding at a", scope: "service", workLabel: A });
      const id = await seedClaimAt(A);
      return () =>
        withKey(key.plaintext, {
          method: "PATCH",
          url: `/claims/${id}`,
          payload: { argument: { stance: "for", content: "An argument written straight onto the node." } },
        });
    },
    "POST /claims/:claim_id/prize-claims": async () => {
      const { claimId } = await prizeClaimAtA();
      return () => post(both, `/claims/${claimId}/prize-claims`, {});
    },
    "POST /contributions": async () => {
      const id = await seedClaimAt(A);
      return () => post(both, "/contributions", { claim_id: id, contribution_type: "challenge", content: "A challenge." });
    },
    "POST /appeals": async () => {
      const id = await rejectedContribution();
      return () => post(both, "/appeals", { contribution_id: id, appeal_reasoning: "The review missed the second table." });
    },
    "DELETE /orders/:id": async () => {
      const made = await post(both, `/claims/${await seedClaimAt(A)}/order`);
      expect(made.statusCode, made.body).toBe(201);
      return () => as(both, { method: "DELETE", url: `/orders/${made.json().order.id}` });
    },
    "POST /budget-jobs/:id/topup": async () => {
      const { jobId } = await mandateAt(A, both);
      return () => post(both, `/budget-jobs/${jobId}/topup`, { owls: 2 });
    },
    "POST /budget-jobs/:id/cancel": async () => {
      const { jobId } = await mandateAt(A, both);
      return () => post(both, `/budget-jobs/${jobId}/cancel`);
    },
    "POST /requests/:request_id/contribute": async () => {
      const { fileRequest } = await import("../../src/services/request-service.js");
      const request = await runAtLabel(A, "a test", () =>
        fileRequest({
          ask: `Find the first partner's own count (${randomUUID()}).`,
          why: "The node turns on it.",
          satisfiedBy: "The count, with its date.",
          claimIds: [claimAt[A]!],
          filer: { kind: "admin", agent: "claim_steward" },
        })
      );
      return () => post(both, `/requests/${request.id}/contribute`, { owls: 2 });
    },
    "POST /requests/:request_id/take-up": async () => {
      const request = await requestAtA();
      return () => post(both, `/requests/${request.id}/take-up`, {});
    },
    "POST /requests/:request_id/take-up/decline": async () => {
      const request = await requestAtA();
      const taken = await post(both, `/requests/${request.id}/take-up`, {});
      expect(taken.statusCode, taken.body).toBe(201);
      return () => post(both, `/requests/${request.id}/take-up/decline`, { reason: "moot" });
    },
    "POST /requests/:request_id/sent": async () => {
      const { fileRequest } = await import("../../src/services/request-service.js");
      const request = await runAtLabel(A, "a test", () =>
        fileRequest({
          ask: `Ask the first partner's archivist for the count (${randomUUID()}).`,
          why: "The node turns on it.",
          satisfiedBy: "The count, with its date.",
          claimIds: [claimAt[A]!],
          addressedTo: "The first partner's archivist",
          addressee: { identifier: "domain:archive.example.org" },
          filer: { kind: "admin", agent: "claim_steward" },
        })
      );
      return () => post(both, `/requests/${request.id}/sent`, { channel: "email" });
    },
    "POST /mandates/:id/raise": async () => {
      const { grantId } = await mandateAt(A, onlyA);
      const backed = await post(both, `/mandates/${grantId}/contribute`, { owls: 2 });
      expect(backed.statusCode, backed.body).toBe(200);
      return () => post(both, `/mandates/${grantId}/raise`, { node_id: claimAt[A]! });
    },
    "POST /releases/:release_id/pages/:page_id/commission": async () => {
      // A page at rl-a, asked to be shown at rl-b: its redaction waits on the ledger at rl-a.
      const id = await seedClaimAt(A);
      await rawQuery(
        `INSERT INTO assessments (claim_id, status, confidence, summary, reasoning_trace, is_current, sensitivity_label)
         VALUES ($1, 'supported', 0.7, 'A summary at a.', 'The reasoning at a.', true, $2)`,
        [id, A]
      );
      await rawQuery(
        `INSERT INTO parties (name, is_own_organization) SELECT $1, true WHERE NOT EXISTS (SELECT 1 FROM parties WHERE is_own_organization)`,
        [OWN_ORGANIZATION]
      );
      const { askRelease } = await import("../../src/services/release-service.js");
      const asked = await askRelease({ nodeId: id, pageLabel: A, toLabel: B, form: "once", scope: "node", actor: { id: both.id, holding: ["direct"] } });
      const [page] = await rawQuery<{ id: string }>(`SELECT id FROM release_pages WHERE release_id = $1`, [asked.release_id]);
      return () => post(both, `/releases/${asked.release_id}/pages/${page!.id}/commission`, { owls: 2 });
    },
    "POST /grants/:id/approve": async () => {
      const { grantId } = await mandateAt(A, both);
      return () => post(both, `/grants/${grantId}/approve`);
    },
    "POST /grants/:id/topup": async () => {
      const { grantId } = await mandateAt(A, both);
      return () => post(both, `/grants/${grantId}/topup`, { owls: 2 });
    },
    "PUT /grants/:id/capability-note": async () => {
      const { grantId } = await mandateAt(A, both);
      return () => as(both, { method: "PUT", url: `/grants/${grantId}/capability-note`, payload: { note: "It pays for replications." } });
    },
    "POST /grants/:id/cancel": async () => {
      const { grantId } = await mandateAt(A, both);
      return () => post(both, `/grants/${grantId}/cancel`);
    },
    "POST /mandates/:id/contribute": async () => {
      const { grantId } = await mandateAt(A, onlyA);
      return () => post(both, `/mandates/${grantId}/contribute`, { owls: 2 });
    },
    "POST /mandates/:id/withdraw": async () => {
      const { grantId } = await mandateAt(A, onlyA);
      const backed = await post(both, `/mandates/${grantId}/contribute`, { owls: 2 });
      expect(backed.statusCode, backed.body).toBe(200);
      return () => post(both, `/mandates/${grantId}/withdraw`, {});
    },
    "POST /grant-conversations/:id/messages": async () => {
      const id = await grantConversationAt(A, false);
      return () => post(both, `/grant-conversations/${id}/messages`, { message: "One more thing." });
    },
    "POST /grant-conversations/:id/fund": async () => {
      const id = await grantConversationAt(A, true);
      return () => post(both, `/grant-conversations/${id}/fund`, { budget_owls: 5 });
    },
    "POST /correspondents/:id/poke": async () => {
      const id = await correspondentAt(A);
      return () => post(both, `/correspondents/${id}/poke`, { note: "An update now, please." });
    },
    "PUT /correspondents/:id/follow": async () => {
      const id = await correspondentAt(A);
      return () => as(both, { method: "PUT", url: `/correspondents/${id}/follow`, payload: {} });
    },
    "DELETE /correspondents/:id/follow": async () => {
      const id = await correspondentAt(A);
      const followed = await as(both, { method: "PUT", url: `/correspondents/${id}/follow`, payload: {} });
      expect(followed.statusCode, followed.body).toBe(200);
      return () => as(both, { method: "DELETE", url: `/correspondents/${id}/follow` });
    },
    // Only a correspondent at the public label can be followed by email, so
    // these are refused here; an email follow at rl-a is written by hand.
    "POST /correspondents/:id/email-subscriptions": async () => {
      const id = await correspondentAt(A);
      return () => post(both, `/correspondents/${id}/email-subscriptions`, { address: "rl-a@example.org" });
    },
    "PATCH /email/subscriptions/:id": async () => {
      const id = await emailFollowAt(A);
      return () => as(both, { method: "PATCH", url: `/email/subscriptions/${id}`, payload: { cadence: "weekly" } });
    },
    "DELETE /email/subscriptions/:id": async () => {
      const id = await emailFollowAt(A);
      return () => as(both, { method: "DELETE", url: `/email/subscriptions/${id}` });
    },
    // No correspondent on a members-only deployment can take Common Notes as
    // its outlet, so a note here is written by hand: holding it back is the
    // one decision that sends nothing outside.
    "POST /common-notes/:id/decision": async () => {
      const correspondentId = await correspondentAt(A);
      const [n] = await rawQuery<{ id: string }>(
        `INSERT INTO common_notes (correspondent_id, grant_id, post_id, post_url, passage, claim_id, stance, judgment, note, sources, sensitivity_label)
         SELECT c.id, c.grant_id, 'post-1', 'https://writer.example/p/1', 'A passage of the post, long enough.',
                (SELECT id FROM claims LIMIT 1), 'affirms', '{"kind":"claim","status":"contradicted"}'::jsonb,
                'A note on the passage.', '[]'::jsonb, c.sensitivity_label
           FROM correspondents c WHERE c.id = $1 RETURNING id`,
        [correspondentId]
      );
      return () => post(both, `/common-notes/${n!.id}/decision`, { decision: "decline", reason: "Not a correction." });
    },
    "PUT /correspondent-updates/:id/save": async () => {
      const id = await correspondentUpdateAt(A);
      return () => as(both, { method: "PUT", url: `/correspondent-updates/${id}/save` });
    },
    "DELETE /correspondent-updates/:id/save": async () => {
      const id = await correspondentUpdateAt(A);
      const saved = await as(both, { method: "PUT", url: `/correspondent-updates/${id}/save` });
      expect(saved.statusCode, saved.body).toBe(200);
      return () => as(both, { method: "DELETE", url: `/correspondent-updates/${id}/save` });
    },
    "POST /assistant/conversations/:id/messages": async () => {
      const id = await assistantConversationAt(A);
      return () => post(both, `/assistant/conversations/${id}/messages`, { message: "And now?" });
    },
    "POST /assistant/conversations/:id/stop": async () => {
      const id = await assistantConversationAt(A);
      return () => post(both, `/assistant/conversations/${id}/stop`);
    },
    "PATCH /assistant/conversations/:id": async () => {
      const id = await assistantConversationAt(A);
      const models = (await as(both, { url: `/assistant/conversations/${id}` })).json().conversation.models as Array<{ id: string }>;
      return () => as(both, { method: "PATCH", url: `/assistant/conversations/${id}`, payload: { model: models[0]!.id } });
    },
    "DELETE /assistant/conversations/:id": async () => {
      const id = await assistantConversationAt(A);
      return () => as(both, { method: "DELETE", url: `/assistant/conversations/${id}` });
    },
    "POST /assistant/conversations/:id/held/:action_id": async () => {
      const claimId = await seedClaimAt(A);
      const id = await assistantConversationAt(A, async (input) => {
        await input.hold("fund_claim_assessment", "assess", { claim_id: claimId, owls: 2 });
      });
      const held = (await as(both, { url: `/assistant/conversations/${id}` })).json().conversation.held_actions as Array<{ id: string }>;
      return () => post(both, `/assistant/conversations/${id}/held/${held[0]!.id}`, { decision: "run" });
    },
    "POST /pages": async () => {
      const id = await pageAt(A);
      return () => post(both, "/pages", { id, title: "A page, revised", body: "Other text." });
    },
    "DELETE /pages/:id": async () => {
      const id = await pageAt(A);
      return () => as(both, { method: "DELETE", url: `/pages/${id}` });
    },
    // A page at rl-a is not shared by link (only a public page is), and the refusal writes nothing.
    "POST /pages/:id/share": async () => {
      const id = await pageAt(A);
      return () => post(both, `/pages/${id}/share`, {});
    },
    "DELETE /pages/:id/share": async () => {
      const id = await pageAt(A);
      return () => as(both, { method: "DELETE", url: `/pages/${id}/share` });
    },
    "POST /claims/:claim_id/stated-views": async () => {
      const id = await seedClaimAt(A);
      return () =>
        post(both, `/claims/${id}/stated-views`, {
          statement: "We hold that this is so, on our own measurements.",
          stance: "affirms",
          no_stake: true,
        });
    },
    "PATCH /reports/:id": async () => {
      const [r] = await rawQuery<{ id: string }>(
        `INSERT INTO agent_reports (dedupe_key, title, body, agent, severity, kind, sensitivity_label)
         VALUES ($1, 'A report at a', 'details', 'claim_steward', 'medium', 'tool_gap', $2) RETURNING id`,
        [`request-labels-${randomUUID()}`, A]
      );
      return () => as(both, { method: "PATCH", url: `/reports/${r!.id}`, payload: { status: "triaged" } });
    },
    "PATCH /operate/reports/:id": async () => {
      // Triaged by a holder of the permission to operate (docs/operating.md).
      await grant({ permission: "operate", account_id: both.id });
      const [r] = await rawQuery<{ id: string }>(
        `INSERT INTO agent_reports (dedupe_key, title, body, agent, severity, kind, sensitivity_label)
         VALUES ($1, 'A report at a, kept here', 'details', 'claim_steward', 'degraded', 'tool_gap', $2) RETURNING id`,
        [`request-labels-operate-${randomUUID()}`, A]
      );
      return () => as(both, { method: "PATCH", url: `/operate/reports/${r!.id}`, payload: { status: "triaged" } });
    },
    "PATCH /findings/:id": async () => {
      const [f] = await rawQuery<{ id: string }>(
        `INSERT INTO agent_findings (headline, account, claim_id, importance, agent, sensitivity_label)
         VALUES ('A finding at a', 'What was found.', $1, 5, 'steward', $2) RETURNING id`,
        [claimAt[A], A]
      );
      return () => as(both, { method: "PATCH", url: `/findings/${f!.id}`, payload: { status: "withdrawn", note: "Superseded." } });
    },
    "POST /eval-sessions/:id/cancel": async () => {
      const [session] = await rawQuery<{ id: string }>(
        `INSERT INTO eval_sessions (requested_by, requested_by_user, brief, commit_ref, model, ceiling_micro_usd, status, sensitivity_label)
         VALUES ('person', $1, 'An eval session at a, still running.', 'main', 'claude-opus-5-5', 1000000, 'running', $2) RETURNING id`,
        [both.id, A]
      );
      return () => post(both, `/eval-sessions/${session!.id}/cancel`, { reason: "Not now." });
    },
    "POST /experiment-sessions/:id/cancel": async () => {
      const [session] = await rawQuery<{ id: string }>(
        `INSERT INTO experiment_sessions (requested_by, requested_by_user, brief, model, ceiling_micro_usd, status, sensitivity_label)
         VALUES ('person', $1, 'An experiment session at a, still running.', 'claude-opus-5-5', 1000000, 'running', $2) RETURNING id`,
        [both.id, A]
      );
      return () => post(both, `/experiment-sessions/${session!.id}/cancel`, { reason: "Not now." });
    },
    "POST /admin/attempts/:id/cancel": async () => {
      const { attemptId } = await prizeClaimAtA();
      return () => post(both, `/admin/attempts/${attemptId}/cancel`);
    },
    "POST /prize-claims/:id/attachments": async () => {
      const { prizeClaimId } = await prizeClaimAtA();
      return () => post(both, `/prize-claims/${prizeClaimId}/attachments`, {});
    },
    "POST /prize-claims/:id/code": async () => {
      const { prizeClaimId } = await prizeClaimAtA();
      return () => post(both, `/prize-claims/${prizeClaimId}/code`);
    },
    "POST /prize-claims/:id/withdraw": async () => {
      const { prizeClaimId } = await prizeClaimAtA();
      return () => post(both, `/prize-claims/${prizeClaimId}/withdraw`, { code: "000000" });
    },
    "POST /prize-claims/:id/payee": async () => {
      const { prizeClaimId } = await prizeClaimAtA();
      return () => post(both, `/prize-claims/${prizeClaimId}/payee`, { code: "000000", legal_name: "A Person", country: "GB" });
    },
    "POST /prize-claims/:id/challenge": async () => {
      const { prizeClaimId } = await prizeClaimAtA();
      return () =>
        post(onlyA, `/prize-claims/${prizeClaimId}/challenge`, {
          ground: "statement_defect",
          content: "The statement does not say what the node says.",
          evidence_urls: [],
        });
    },
  };

  /** One request for each route that starts something new, with rl-a named. */
  const NEW_AT_A: Record<string, () => Promise<Drive>> = {
    // A standing mandate at rl-a: its grant, its budget job and its lookouts are rows at rl-a.
    "POST /standing-mandates/:name": async () => () => post(admin, "/standing-mandates/general", { label: A }),
    "POST /file-sets": async () => {
      const party = await ownParty();
      return () =>
        post(both, "/file-sets", {
          name: `A new set ${randomUUID().slice(0, 8)}`,
          party_id: party,
          stake: "The organization holds these files.",
          label: A,
        });
    },
    "POST /file-sets/register": async () => {
      const party = await ownParty();
      return async () => {
        const res = await post(admin, "/file-sets/register", {
          name: `A registered set ${randomUUID().slice(0, 8)}`,
          directory: "registered",
          party_id: party,
          stake: "The organization holds these files.",
          label: A,
        });
        const id = res.json()?.file_set?.id as string | undefined;
        for (let i = 0; id && i < 100; i++) {
          const [set] = await rawQuery<{ state: string }>(`SELECT state FROM file_sets WHERE id = $1`, [id]);
          if (set?.state === "closed" || set?.state === "failed") break;
          await new Promise((r) => setTimeout(r, 50));
        }
        return res;
      };
    },
    // An administrator's, from a signed-in session: the first administrator reads rl-a.
    "POST /connections": async () => {
      const party = await ownParty();
      return () =>
        post(admin, "/connections", {
          name: `A new connection ${randomUUID().slice(0, 8)}`,
          url: NO_SERVER,
          party_id: party,
          stake: "The organization runs this system.",
          label: A,
        });
    },
    "POST /claims/propose": async () => () =>
      post(both, "/claims/propose", { claim: `The first partner renewed ${randomUUID()}`, label: A }),
    // The conclusion it argues for is a claim at the same private label.
    "POST /claims/propose-artifact": async () => () =>
      post(both, "/claims/propose-artifact", {
        specification: `That the first partner's model is safe in its staff's internal use ${randomUUID()}`,
        subtype: "safety_case",
        parts: { conclusion_claim_id: claimAt[A] },
        label: A,
      }),
    // Refused where eval sessions are off, as here, after its label was decided.
    "POST /eval-sessions": async () => () =>
      post(both, "/eval-sessions", { brief: "Measure how the Matcher does on the lableak cluster, and why it misses.", budget_owls: 1, label: A }),
    // Likewise where experiment sessions are off.
    "POST /experiment-sessions": async () => () =>
      post(both, "/experiment-sessions", { brief: "Measure whether a model's refusals change when the request is paraphrased.", budget_owls: 1, label: A }),
    "POST /sources": async () => () =>
      post(both, "/sources", { url: `https://example.org/request-labels/sweep/${randomUUID()}`, content: "Text.", label: A }),
    "POST /contributions": async () => () =>
      post(both, "/contributions", { contribution_type: "propose_request", content: "Someone should count this.", label: A }),
    "POST /grants": async () => {
      const { createApiKey } = await import("../../src/services/api-key-service.js");
      const key = await createApiKey({ userId: both.id, name: "seeding at a", scope: "service", workLabel: A });
      return () =>
        withKey(key.plaintext, { method: "POST", url: "/grants", payload: { name: "A direct mandate", policy: "agent", budget_owls: 5, scope_query: "the first partner" } });
    },
    "POST /grant-conversations": async () => () => post(both, "/grant-conversations", { message: "Draft.", label: A }),
    // It escrows its budget: credit it here, so what earlier drives spent does not decide.
    "POST /mandates/text": async () => {
      await creditOwls(both.id, 1 * OWL);
      return () => post(both, "/mandates/text", { text: "The first partner signed in 2021.", budget_owls: 1, label: A });
    },
    "POST /assistant/conversations": async () => () => post(both, "/assistant/conversations", { message: "Hello.", label: A }),
    "POST /pages": async () => () => post(both, "/pages", { title: "A new page", body: "Some text.", label: A }),
    // None gets as far as writing: the registration is signed by no key, and neither package is one.
    "POST /publishers": async () => () =>
      post(both, "/publishers", { public_key: "A".repeat(43) + "=", hosting: "own_machines", signature: "A".repeat(86) + "==", label: A }),
    "POST /reports": async () => () =>
      post(both, "/reports", { kind: "tool_gap", severity: "annoyance", title: `A tool is missing (${randomUUID()})`, body: "It would help.", label: A }),
    "POST /published-pages": async () => () => post(both, "/published-pages", { package: { format: "not-a-package" }, label: A }),
    "POST /published-mandates": async () => () => post(both, "/published-mandates", { package: { format: "not-a-package" }, label: A }),
    "POST /extension/analyze": async () => () =>
      post(both, "/extension/analyze", { url: `https://example.org/${randomUUID()}`, title: "A page", text: "Some page text to analyze. ".repeat(20), label: A }),
  };

  /**
   * The routes a request must really get through for this to mean anything.
   * Each of these has to answer 2xx, and each in ADDS_ROWS has to add or
   * remove a row of some labelled table (the others change rows that are
   * already there, or the owl ledger, which carries no label). The routes
   * in neither list are driven all the same and held to the same check;
   * they may be refused by a rule of their own (a one-time code, an
   * upload's form, a bounty's window).
   */
  const ADDS_ROWS = [
    "POST /standing-mandates/:name",
    "POST /connections",
    "POST /file-sets",
    "POST /file-sets/register",
    "PUT /file-sets/:file_set_id/files/*",
    "POST /file-sets/:file_set_id/rehash",
    "POST /claims/:claim_id/order",
    "POST /claims/:claim_id/contribute",
    "POST /claims/:claim_id/decompose",
    "POST /claims/:claim_id/fund",
    "POST /claims/:claim_id/fund/withdraw",
    "PATCH /claims/:claim_id",
    "POST /contributions",
    "POST /appeals",
    "POST /requests/:request_id/contribute",
    "POST /requests/:request_id/take-up",
    "POST /requests/:request_id/sent",
    "POST /mandates/:id/raise",
    "POST /reports",
    "POST /releases/:release_id/pages/:page_id/commission",
    "POST /grant-conversations/:id/fund",
    "POST /correspondents/:id/poke",
    "PUT /correspondents/:id/follow",
    "DELETE /correspondents/:id/follow",
    "PUT /correspondent-updates/:id/save",
    "DELETE /correspondent-updates/:id/save",
    "DELETE /assistant/conversations/:id",
    "POST /assistant/conversations/:id/held/:action_id",
    "DELETE /pages/:id",
    "POST /claims/propose",
    "POST /claims/propose-artifact",
    "POST /sources",
    "POST /grants",
    "POST /grant-conversations",
    "POST /mandates/text",
    "POST /assistant/conversations",
  ];
  const MUST_SUCCEED = [
    ...ADDS_ROWS,
    "POST /common-notes/:id/decision",
    "DELETE /orders/:id",
    "POST /budget-jobs/:id/topup",
    "PUT /grants/:id/capability-note",
    "POST /grants/:id/topup",
    "POST /grants/:id/cancel",
    "POST /mandates/:id/contribute",
    "POST /grant-conversations/:id/messages",
    "POST /assistant/conversations/:id/messages",
    "POST /pages",
    "PATCH /reports/:id",
    "PATCH /operate/reports/:id",
    "PATCH /findings/:id",
    "PATCH /connections/:connection_id",
    "POST /connections/:connection_id/look",
    "PUT /connections/:connection_id/tools",
    "POST /connections/:connection_id/writes/:call_id/decision",
    "PUT /connections/:connection_id/credential",
    "DELETE /connections/:connection_id/credential",
    "POST /file-sets/:file_set_id/close",
    "PATCH /file-sets/:file_set_id",
    "POST /eval-sessions/:id/cancel",
    "POST /experiment-sessions/:id/cancel",
  ];

  it("has a request here for every rule that takes its label from a row or from the person", () => {
    const fromRow = Object.entries(REQUEST_LABELS).filter(([, r]) => r.rule === "from").map(([k]) => k).sort();
    expect(Object.keys(FROM_A_ROW).sort()).toEqual(fromRow);
    const chosen = Object.entries(REQUEST_LABELS)
      .filter(([, r]) => r.rule === "chosen" || (r.rule === "from" && r.otherwise === "chosen"))
      .map(([k]) => k)
      .sort();
    expect(Object.keys(NEW_AT_A).sort()).toEqual(chosen);
  });

  const outcomes: Record<string, { status: number; wrote: string[] }> = {};

  for (const [group, drives] of [
    ["about a row at rl-a", FROM_A_ROW],
    ["new, at rl-a", NEW_AT_A],
  ] as const) {
    for (const key of Object.keys(drives)) {
      it(`${key} (${group}) changes nothing at any other label`, async () => {
        const drive = await drives[key]!();
        await settleAssistantTurns();
        await settleGrantConversationTurns();
        await new Promise((r) => setTimeout(r, 80));
        const { res, wrote } = await writesOnlyAt(A, key, drive);
        outcomes[`${key} (${group})`] = { status: res.statusCode, wrote };
        if (MUST_SUCCEED.includes(key)) {
          expect(res.statusCode, `${key}: ${res.body}`).toBeLessThan(300);
          if (ADDS_ROWS.includes(key)) expect(wrote.length, `${key} wrote nothing`).toBeGreaterThan(0);
        } else {
          // Refused by a rule of its own, or done: never a fault.
          expect(res.statusCode, `${key}: ${res.body}`).toBeLessThan(500);
        }
      });
    }
  }

  it("got through on the routes that matter", async () => {
    // Written to the file REQUEST_LABEL_SWEEP names, when set: what each route answered and wrote.
    if (process.env.REQUEST_LABEL_SWEEP) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(process.env.REQUEST_LABEL_SWEEP, JSON.stringify(outcomes, null, 1));
    }
    expect(Object.keys(outcomes).length).toBe(Object.keys(FROM_A_ROW).length + Object.keys(NEW_AT_A).length);
  });
});

describe("a route the table says adds no labelled row", () => {
  /** Make a request and check that no labelled table changed at any label. */
  async function writesNothingLabelled(what: string, act: () => Promise<{ statusCode: number; body: string }>) {
    const before = await census();
    const res = await act();
    await new Promise((r) => setTimeout(r, 80));
    const after = await census();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => (before.get(k) ?? 0) !== (after.get(k) ?? 0));
    expect(changed, what).toEqual([]);
    expect(res.statusCode, `${what}: ${res.body}`).toBeLessThan(300);
    return res;
  }

  it("adds none: accounts, keys, consents, allowances and the administrators' writes", async () => {
    const person = await signIn("none-rules");
    await writesNothingLabelled("POST /users/provision", () =>
      app.inject({
        method: "POST",
        url: "/users/provision",
        headers: { "x-api-key": SERVICE_KEY },
        payload: { external_id: person.externalId, display_name: "none-rules again" },
      })
    );
    const granted = await writesNothingLabelled("POST /permissions/grants", () =>
      as(admin, { method: "POST", url: "/permissions/grants", payload: { permission: "read", account_id: person.id, label: A } })
    );
    const key = await writesNothingLabelled("POST /api-keys", () =>
      as(person, { method: "POST", url: "/api-keys", payload: { name: "a key", label: A } })
    );
    await writesNothingLabelled("DELETE /api-keys/:key_id", () =>
      as(person, { method: "DELETE", url: `/api-keys/${(key as unknown as { json: () => { id: string } }).json().id}` })
    );
    await writesNothingLabelled("PUT /assistant/allowance", () =>
      as(person, { method: "PUT", url: "/assistant/allowance", payload: { kinds: ["propose"] } })
    );
    const { client } = await registerClient({
      name: `none-rules ${randomUUID()}`,
      redirectUris: ["https://client.example/callback"],
      tokenEndpointAuthMethod: "none",
    });
    const consent = await createAuthorizationRequest({
      client,
      redirectUri: "https://client.example/callback",
      scope: "mcp",
      state: null,
      codeChallenge: crypto.createHash("sha256").update("verifier", "ascii").digest("base64url"),
      resource: null,
    });
    await writesNothingLabelled("POST /oauth/requests/:request_id/approve", () =>
      as(person, { method: "POST", url: `/oauth/requests/${consent.id}/approve`, payload: { label: A } })
    );
    const party = await writesNothingLabelled("POST /parties", () =>
      as(admin, { method: "POST", url: "/parties", payload: { name: `A partner ${randomUUID().slice(0, 8)}` } })
    );
    const [source] = await rawQuery<{ id: string }>(
      `INSERT INTO sources (url, title, sensitivity_label) VALUES ($1, 'A partner''s page', $2) RETURNING id`,
      [`https://example.org/request-labels/party/${randomUUID()}`, A]
    );
    await writesNothingLabelled("PUT /sources/:source_id/party", () =>
      as(admin, {
        method: "PUT",
        url: `/sources/${source!.id}/party`,
        payload: { party_id: (party as unknown as { json: () => { party: { id: string } } }).json().party.id },
      })
    );
    expect(await labelOf("sources", source!.id)).toBe(A);
    await writesNothingLabelled("DELETE /permissions/grants/:grant_id", () =>
      as(admin, {
        method: "DELETE",
        url: `/permissions/grants/${(granted as unknown as { json: () => { grant: { id: string } } }).json().grant.id}`,
      })
    );
    await writesNothingLabelled("POST /labels/:label/reads", () =>
      as(admin, { method: "POST", url: `/labels/${B}/reads`, payload: { reads: A } })
    );
    await writesNothingLabelled("DELETE /labels/:label/reads/:reads", () =>
      as(admin, { method: "DELETE", url: `/labels/${B}/reads/${A}` })
    );
    // Clearing a provider for a private label, and taking it back.
    await writesNothingLabelled("PUT /labels/:label/providers", () =>
      as(admin, { method: "PUT", url: `/labels/${A}/providers`, payload: { providers: ["web_pages"] } })
    );
    await writesNothingLabelled("PUT /labels/:label/providers", () =>
      as(admin, { method: "PUT", url: `/labels/${A}/providers`, payload: { providers: [] } })
    );
  });
});

describe("the table", () => {
  it("names a carrier table that exists and carries a label, for every rule that reads one", async () => {
    const tables = new Set(
      (
        await rawQuery<{ table_name: string }>(
          `SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name = 'sensitivity_label'`
        )
      ).map((r) => r.table_name)
    );
    const { CARRIERS } = await import("../../src/server/request-labels.js");
    for (const [name, carrier] of Object.entries(CARRIERS)) expect(tables.has(carrier.table), name).toBe(true);
    expect(Object.keys(REQUEST_LABELS).length).toBeGreaterThan(60);
  });
});
