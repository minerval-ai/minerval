/**
 * Operating support and reports on the public graph (docs/operating.md),
 * against the real app and real tables: only the operator key grants the
 * permission to operate; its holder reads the reports that never reached the
 * public tracker with where each went and why, triages one, and grants and
 * removes the permission to support accounts, each grant naming them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

const SERVICE_KEY = "operations-web-tier-key";
const OPERATOR_KEY = "operations-operator-key-0123456789abcdef";

vi.hoisted(() => {
  process.env.READS = "open";
  process.env.API_KEYS = "operations-web-tier-key";
  process.env.MINERVAL_OPERATOR_KEY = "operations-operator-key-0123456789abcdef";
  process.env.LOG_LEVEL = "fatal";
  delete process.env.GITHUB_ISSUES_REPO;
});

import { rawQuery } from "../../src/db/client.js";

let app: FastifyInstance;

interface Person {
  id: string;
  externalId: string;
}

async function signIn(name: string): Promise<Person> {
  const externalId = `oidc:${name}-${randomUUID()}`;
  const res = await app.inject({
    method: "POST",
    url: "/users/provision",
    headers: { "x-api-key": SERVICE_KEY },
    payload: { external_id: externalId, display_name: name, email: `${name}-${randomUUID().slice(0, 8)}@ops.example` },
  });
  expect(res.statusCode, res.body).toBe(200);
  return { id: res.json().user.id, externalId };
}

function as(person: Person, request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-api-key": SERVICE_KEY, "x-acting-user": person.externalId },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

function operatorKey(request: { method?: string; url: string; payload?: unknown }) {
  return app.inject({
    method: (request.method ?? "GET") as "GET",
    url: request.url,
    headers: { "x-operator-key": OPERATOR_KEY },
    ...(request.payload !== undefined ? { payload: request.payload as Record<string, unknown> } : {}),
  });
}

async function report(title: string, extra: { contextRefs?: Record<string, unknown>; issue?: number } = {}): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO agent_reports (dedupe_key, title, body, agent, severity, kind, context_refs, github_issue_number, github_issue_url)
     VALUES ($1, $2, 'What happened.', 'claim_steward', 'degraded', 'system_failure', $3::jsonb, $4, $5) RETURNING id`,
    [
      `operations-${randomUUID()}`,
      title,
      JSON.stringify(extra.contextRefs ?? {}),
      extra.issue ?? null,
      extra.issue ? `https://github.com/example/tracker/issues/${extra.issue}` : null,
    ]
  );
  return row!.id;
}

let operator: Person;
let stranger: Person;
let helper: Person;
let operateGrantId: string;

beforeAll(async () => {
  const { buildApp } = await import("../../src/server/app.js");
  app = await buildApp();
  await app.ready();
  operator = await signIn("olu-operator");
  stranger = await signIn("sid-stranger");
  helper = await signIn("hana-helper");
});

afterAll(async () => {
  await app?.close();
});

describe("who operates", () => {
  it("refuses a person who does not hold the permission, on the public graph too", async () => {
    for (const url of ["/operate/overview", "/operate/reports", "/operate/supporters", "/operate/corrections"]) {
      expect((await as(stranger, { url })).statusCode, url).toBe(403);
    }
  });

  it("is granted by the operator key alone", async () => {
    const refused = await as(operator, { method: "POST", url: "/operator/operators", payload: { external_id: operator.externalId } });
    expect([401, 403]).toContain(refused.statusCode);
    const res = await operatorKey({ method: "POST", url: "/operator/operators", payload: { external_id: operator.externalId } });
    expect(res.statusCode, res.body).toBe(201);
    operateGrantId = res.json().grant.id;
    const listed = await operatorKey({ url: "/operator/operators" });
    expect(listed.json().operators.map((o: { account_id: string }) => o.account_id)).toContain(operator.id);
    expect((await as(operator, { url: "/operate/overview" })).statusCode).toBe(200);
  });

  it("does not let its holder grant it on", async () => {
    // Granting support is open to them; the permission to operate is not.
    const res = await as(operator, { method: "POST", url: "/operator/operators", payload: { external_id: stranger.externalId } });
    expect([401, 403]).toContain(res.statusCode);
  });
});

describe("reports", () => {
  let keptHere: string;
  let sentPrivate: string;
  let onGithub: string;

  beforeAll(async () => {
    keptHere = await report("A failure the tracker never got");
    sentPrivate = await report("A private deployment's report", { contextRefs: { private: true } });
    onGithub = await report("A filed report", { issue: 4242 });
  });

  it("lists by default those kept here, each with where it went and why", async () => {
    const res = await as(operator, { url: "/operate/reports" });
    expect(res.statusCode, res.body).toBe(200);
    const byId = new Map(res.json().reports.map((r: { id: string; where: string; where_why: string }) => [r.id, r]));
    expect(byId.has(onGithub)).toBe(false);
    expect(byId.get(sentPrivate)).toMatchObject({ where: "sent_private" });
    expect(byId.get(keptHere)).toMatchObject({ where: "not_configured" });
    expect((byId.get(keptHere) as { where_why: string }).where_why).toMatch(/no tracker/);

    const filed = await as(operator, { url: "/operate/reports?show=on_github" });
    expect(filed.json().reports.map((r: { id: string }) => r.id)).toContain(onGithub);
  });

  it("counts them by where they went", async () => {
    const res = await as(operator, { url: "/operate/overview" });
    const counts = new Map(res.json().reports.map((r: { where: string; total: number }) => [r.where, r.total]));
    expect(counts.get("sent_private")).toBeGreaterThanOrEqual(1);
    expect(counts.get("on_github")).toBeGreaterThanOrEqual(1);
  });

  it("reads one, and triages it in the holder's name", async () => {
    const one = await as(operator, { url: `/operate/reports/${keptHere}` });
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json()).toMatchObject({ report: { id: keptHere, status: "new" }, sightings: [] });

    const res = await as(operator, {
      method: "PATCH",
      url: `/operate/reports/${keptHere}`,
      payload: { status: "actioned", triage_note: "Fixed in the retry path." },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().report).toMatchObject({
      status: "actioned",
      triage_note: "Fixed in the retry path.",
      triaged_by: `account:${operator.id}`,
    });
    expect((await as(stranger, { method: "PATCH", url: `/operate/reports/${keptHere}`, payload: { status: "new" } })).statusCode).toBe(403);
    expect((await as(operator, { url: `/operate/reports/${randomUUID()}` })).statusCode).toBe(404);
  });
});

describe("supporters", () => {
  let supportGrantId: string;

  it("grants support in the holder's name, and the person can then support", async () => {
    expect((await as(helper, { url: "/support/ceilings" })).statusCode).toBe(403);
    const res = await as(operator, { method: "POST", url: "/operate/supporters", payload: { external_id: helper.externalId } });
    expect(res.statusCode, res.body).toBe(201);
    supportGrantId = res.json().grant.id;
    expect((await as(helper, { url: "/support/ceilings" })).statusCode).toBe(200);

    const listed = await as(operator, { url: "/operate/supporters" });
    const row = listed.json().supporters.find((s: { grant_id: string }) => s.grant_id === supportGrantId);
    expect(row).toMatchObject({ account_id: helper.id, granted_by: "olu-operator", removed_at: null, acts_30d: 0 });
  });

  it("removes it, naming who did", async () => {
    const res = await as(operator, { method: "DELETE", url: `/operate/supporters/${supportGrantId}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await as(helper, { url: "/support/ceilings" })).statusCode).toBe(403);
    const listed = await as(operator, { url: "/operate/supporters" });
    const row = listed.json().supporters.find((s: { grant_id: string }) => s.grant_id === supportGrantId);
    expect(row.removed_by).toBe("olu-operator");
  });

  it("cannot remove a grant of operate through the support route", async () => {
    const res = await as(operator, { method: "DELETE", url: `/operate/supporters/${operateGrantId}` });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect((await as(operator, { url: "/operate/overview" })).statusCode).toBe(200);
  });

  it("is lost when the operator key removes the grant", async () => {
    const res = await operatorKey({ method: "DELETE", url: `/operator/operators/${operateGrantId}` });
    expect(res.statusCode, res.body).toBe(200);
    expect((await as(operator, { url: "/operate/overview" })).statusCode).toBe(403);
  });
});
