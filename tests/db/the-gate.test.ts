/**
 * The gate (docs/the-gate.md), against a real database with its wall up.
 *
 * Three layers and the outside. The labels are the review suite's
 * (review-3-common.ts): `r3-a` reads `public`, and `r3-c` reads `r3-a` and
 * `public`, so public <- r3-a <- r3-c is a chain of three, with `r3-a` in
 * the place of a company-wide label ("company") and `r3-c` in the place of
 * a department's ("finance"). The boundary to outside is driven through
 * the same settings in published-pages.test.ts.
 *
 * No model runs here. The Redactor's and Audit's tools are driven directly
 * at the item's label, as their runs would call them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("../../src/services/embedding-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/embedding-service.js")>()),
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embedder in this test");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { runAtLabel, withAgent } from "../../src/llm/usage-context.js";
import { executeAuditTool } from "../../src/llm/tools/audit-tools.js";
import { executeRedactorTool } from "../../src/llm/tools/redactor-tools.js";
import { resetAllocationPolicyCache } from "../../src/services/allocation-policy-service.js";
import { STARTING_MODE, STARTING_MODE_OUTSIDE } from "../../src/services/gate-kinds.js";
import { ensureBoundaryPolicy } from "../../src/services/redaction-policy.js";
import { startGatesWithTheRedactor } from "./gate-starting.js";
import { fundBelow, gateItemFor, offerToGate } from "../../src/services/gate-service.js";
import { endGateSetting, gatesFor, modesFor, setGate, setGateMode, type GateAuthority } from "../../src/services/gate-settings-service.js";
import { answerMessages, openInbox, postMessage } from "../../src/services/inbox-service.js";
import {
  decideAtGate,
  gateBacklog,
  gateQueue,
  settleWaiting,
  receivedItems,
  receivedPage,
  receivedRelease,
  type GateActor,
} from "../../src/services/release-gate-service.js";
import { takeUpFromBelow } from "../../src/services/request-adoption-service.js";
import { fileRequest, getRequest, recordWork } from "../../src/services/request-service.js";
import { askRelease, followReleases, retryGatePayments } from "../../src/services/release-service.js";
import { seedGrantWithJob } from "./helpers.js";
import { A, B, C, asPerson, at, attachSource, seedNode, seedUser, stewardAt, system, unwall, wall } from "./review-3-common.js";

const COMPANY = A;
const FINANCE = C;
const SECRET = "8,812,400 in the escrow account";
const id: Record<string, string> = {};
let admin: GateAuthority;
let orgHolder: GateActor;
let director: GateActor;

const redactor = async (item: string, name: string, input: Record<string, unknown> = {}, label = FINANCE) =>
  JSON.parse(await runAtLabel(label, "a redactor's run", () => withAgent("redactor", () => executeRedactorTool(name, input, { pageId: item })))) as Record<string, any>;
const audit = async (name: string, input: Record<string, unknown>, label = FINANCE) =>
  JSON.parse(await runAtLabel(label, "an audit run", () => withAgent("audit", () => executeAuditTool(name, input, {})))) as Record<string, any>;
const atCompany = <T>(fn: () => Promise<T>) => asPerson([COMPANY, "public"], fn);
const everyRow = <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => system(() => rawQuery<T>(sql, params));

/** Finish the Redactor's work on an item and pass Audit's check of it. */
async function finishAndPass(item: string, opts: { answer?: string; label?: string } = {}): Promise<void> {
  const done = await redactor(item, "finish_redaction", { least_sure: [] }, opts.label);
  expect(done.success).toBe(true);
  const passed = await audit("record_fidelity_outcome", { page_id: item, outcome: "pass", ...(opts.answer ? { answer: opts.answer } : {}), reasons: "Each removal is covered by its category." }, opts.label);
  expect(passed.success).toBe(true);
}

/** Who paid for an item's redaction and for the check of it: the mandates, in the order the two were placed. */
async function payersOfGateWork(item: string): Promise<string[]> {
  const rows = await everyRow<{ grant_id: string | null }>(
    `SELECT al.grant_id FROM action_allocations al JOIN actions a ON a.id = al.action_id
      WHERE a.exclusion_group = $1 OR a.id = (SELECT r.action_id FROM release_pages p JOIN audit_runs r ON r.id = p.audit_run_id WHERE p.id = $2)
      ORDER BY al.created_at`,
    [`redact:${item}`, item]
  );
  return rows.map((r) => r.grant_id ?? "a person");
}

const personActs = (item: string) =>
  everyRow<{ act: string; by: string }>(`SELECT act, by FROM release_acts WHERE page_id = $1 AND by = 'person' ORDER BY at`, [item]);

async function seedMandate(label: string, opts: { general?: boolean } = {}): Promise<{ grantId: string; jobId: string }> {
  const funder = await seedUser();
  const made = await at(label, () => seedGrantWithJob({ funderId: funder, budgetMicroUsd: 500_000_000, policy: opts.general ? "general" : "ranked" }));
  await system(() => rawQuery(`UPDATE grants SET status = 'active', is_platform = $2 WHERE id = $1`, [made.grantId, opts.general === true]));
  resetAllocationPolicyCache();
  return made;
}

/** A node with a judgment at finance that a mandate's budget paid for. */
async function assessedAtFinance(text: string, jobId: string | null, reasoning: string): Promise<string> {
  const node = await seedNode("public", text);
  await system(() =>
    rawQuery(
      `INSERT INTO assessments (claim_id, status, confidence, claim_credence, summary, reasoning_trace, model, is_current, funded_by_job_id, sensitivity_label)
       VALUES ($1, 'supported', 0.8, 0.85, 'Supported, on the ledger.', $2, 'a-model', true, $3, $4)`,
      [node, reasoning, jobId, FINANCE]
    )
  );
  return node;
}

const latestItem = async (releaseId: string) =>
  (await everyRow<{ id: string }>(`SELECT id FROM release_pages WHERE release_id = $1 AND stage <> 'overtaken' ORDER BY opened_at DESC LIMIT 1`, [releaseId]))[0]!.id;

// This file follows items through the Redactor's own decision, as at gates whose authorities handed it every kind.
let restoreStartingPositions: () => void = () => undefined;

beforeAll(async () => {
  restoreStartingPositions = startGatesWithTheRedactor();
  await wall();
  await system(async () => {
    const [existing] = await rawQuery<{ id: string }>(`SELECT id FROM parties WHERE is_own_organization`);
    id.org = existing?.id ?? (await rawQuery<{ id: string }>(`INSERT INTO parties (name, is_own_organization) VALUES ('The organization', true) RETURNING id`))[0]!.id;
    if (!existing) id.orgMadeHere = "yes";
  });
  admin = { id: await seedUser(), holding: ["administer"], administer: true, consentParties: [] };
  orgHolder = { id: await seedUser(), holding: ["consent for the organization"], clearance: [FINANCE, COMPANY, "public"], consentParties: [id.org!], direct: false };
  director = { id: await seedUser(), holding: ["direct"], clearance: [FINANCE, COMPANY, "public"], consentParties: [], direct: true };
  const work = await seedMandate(FINANCE);
  id.mandate = work.grantId;
  id.mandateJob = work.jobId;
  const other = await seedMandate(FINANCE);
  id.otherMandate = other.grantId;
  id.otherJob = other.jobId;
}, 180_000);

afterAll(async () => {
  restoreStartingPositions();
  await system(async () => {
    // A gate toward `public` keeps its destination side at `public`, which the review labels' cleanup leaves.
    const toPublic = await rawQuery<{ id: string; boundary_id: string }>(
      `SELECT id, boundary_id FROM received_releases WHERE sensitivity_label = 'public' AND boundary_id IN (SELECT boundary_id FROM redaction_policies WHERE from_label = ANY($1::text[]))`,
      [[A, B, C]]
    );
    for (const release of toPublic) {
      await rawQuery(`DELETE FROM claim_instances WHERE source_id IN (SELECT source_id FROM received_pages WHERE release_id = $1)`, [release.id]);
      await rawQuery(`DELETE FROM sources WHERE id IN (SELECT source_id FROM received_pages WHERE release_id = $1)`, [release.id]);
      await rawQuery(`DELETE FROM received_parts WHERE page_id IN (SELECT id FROM received_pages WHERE release_id = $1)`, [release.id]);
      for (const table of ["release_acts", "received_pages", "received_nodes"]) await rawQuery(`DELETE FROM ${table} WHERE release_id = $1`, [release.id]);
      await rawQuery(`DELETE FROM received_releases WHERE id = $1`, [release.id]);
    }
    await rawQuery(`DELETE FROM gates WHERE boundary_id IN (SELECT boundary_id FROM redaction_policies WHERE from_label = ANY($1::text[]))`, [[A, B, C]]);
    await rawQuery(`DELETE FROM redaction_policies WHERE sensitivity_label = 'public' AND boundary_id = ANY($1::uuid[])`, [toPublic.map((s) => s.boundary_id)]);
    await rawQuery(`DELETE FROM action_allocations WHERE grant_id = ANY($1::uuid[])`, [[id.mandate, id.otherMandate, id.general, id.companyGeneral].filter(Boolean)]);
  }).catch((err: unknown) => console.warn("[the-gate] cleanup:", err instanceof Error ? err.message : err));
  await unwall();
  if (id.orgMadeHere) await system(() => rawQuery(`DELETE FROM parties WHERE id = $1`, [id.org])).catch(() => undefined);
  resetAllocationPolicyCache();
}, 180_000);

describe("where a gate starts", () => {
  /** The real starting positions, for the length of `fn`. */
  const asShipped = async (fn: () => Promise<void>) => {
    restoreStartingPositions();
    try {
      await fn();
    } finally {
      restoreStartingPositions = startGatesWithTheRedactor();
    }
  };
  const fresh = (boundaryId: string, kind: "page" | "taken_up" | "statement", from = FINANCE) =>
    modesFor({ boundaryId, kind, fromLabel: from, nodeId: null, subjectRef: null, replyRef: null, grantIds: [] }, [id.org!]);

  it("is a person's decision after the Redactor for every kind that carries text, and open for the bare fact that a request was taken up and for a statement of the payer's own money", () =>
    asShipped(async () => {
      expect(STARTING_MODE).toEqual({ page: "person", answer: "person", taken_up: "open", funding: "person", mandate: "person", message: "person", petition: "person", statement: "open", report: "person", proposal: "person" });
      const inside = (await ensureBoundaryPolicy({ from: FINANCE, to: COMPANY })).boundary_id;
      expect((await fresh(inside, "page")).get(id.org!)).toMatchObject({ mode: "person", settingId: null });
      expect((await fresh(inside, "taken_up")).get(id.org!)).toMatchObject({ mode: "open", settingId: null });
    }));

  it("is a person's decision at the gate to outside for that a request was taken up, which is the organization's own public statement there", () =>
    asShipped(async () => {
      expect(STARTING_MODE_OUTSIDE).toEqual({ ...STARTING_MODE, taken_up: "person" });
      const outside = (await ensureBoundaryPolicy({ from: COMPANY, to: null })).boundary_id;
      expect((await fresh(outside, "taken_up", COMPANY)).get(id.org!)).toMatchObject({ mode: "person", settingId: null });
      expect((await fresh(outside, "page", COMPANY)).get(id.org!)).toMatchObject({ mode: "person", settingId: null });
    }));

  it("offers nothing where the destination already reads the label", async () => {
    expect(await offerToGate({ kind: "mandate", fromLabel: COMPANY, toLabel: FINANCE, subject: { grantId: id.mandate! } })).toBeNull();
  });
});

describe("a node's page, finance to company", () => {
  it("under the Redactor's decision: redacted, checked and released with no person's act, each run paid from the budget of the work that produced the page", async () => {
    id.node = await assessedAtFinance("The reserve covers the liability", id.mandateJob!, `The ledger shows ${SECRET}.\n\nThat exceeds the liability.`);
    const asked = await askRelease({ nodeId: id.node!, pageLabel: FINANCE, toLabel: COMPANY, form: "standing", scope: "node", actor: director });
    id.gate = asked.boundary_id;
    id.flow = asked.release_id;
    const item = await latestItem(asked.release_id);
    // Nobody commissioned the redaction: it is already paid for, by the mandate that paid for the assessment.
    expect(await payersOfGateWork(item)).toEqual([id.mandate]);
    const told = await redactor(item, "get_page_to_redact");
    expect(told.gate).toMatch(/^The Redactor decides/);
    expect((await redactor(item, "redact", { part: 2, passage: SECRET, category: "commercial figures", note: "An account balance." })).success).toBe(true);
    await finishAndPass(item, { answer: "supports" });
    // The check was paid for the same way.
    expect(await payersOfGateWork(item)).toEqual([id.mandate, id.mandate]);
    const page = (await atCompany(() => receivedPage(item)))!;
    expect(page.state).toBe("released_whole");
    expect(JSON.stringify(page)).not.toContain(SECRET);
    expect((page.parts as any[])[1].text).toBe("The ledger shows [redacted: commercial figures].");
    expect(page.verification).toMatchObject({ ok: true });
    expect(await personActs(item)).toEqual([]);
    const acts = (await atCompany(() => receivedRelease(asked.release_id)))!.acts as any[];
    expect(acts.filter((a) => a.what === "consented").every((a) => a.by === "the gate's setting")).toBe(true);
    // It arrived at company as a source on the node, and a pass was opened there.
    const [arrived] = await atCompany(() => rawQuery<{ source_id: string }>(`SELECT source_id FROM received_pages WHERE id = $1`, [item]));
    expect(await atCompany(() => rawQuery(`SELECT 1 FROM claim_instances WHERE source_id = $1 AND claim_id = $2`, [arrived!.source_id, id.node]))).toHaveLength(1);
  });

  it("each later version flows without anyone asking again", async () => {
    await system(async () => {
      await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1 AND sensitivity_label = $2`, [id.node, FINANCE]);
      await rawQuery(
        `INSERT INTO assessments (claim_id, status, confidence, summary, reasoning_trace, is_current, funded_by_job_id, sensitivity_label)
         VALUES ($1, 'supported', 0.9, 'Still supported.', 'A second look.', true, $2, $3)`,
        [id.node, id.mandateJob, FINANCE]
      );
    });
    expect(await followReleases()).toBe(1);
    const item = await latestItem(id.flow!);
    expect(await payersOfGateWork(item)).toEqual([id.mandate]);
    await finishAndPass(item, { answer: "supports" });
    expect((await atCompany(() => receivedPage(item)))!.state).toBe("released_whole");
  });

  it("what the Redactor refers to a person waits for one, with its recommendation, even where the gate is set to the Redactor's decision", async () => {
    const node = await assessedAtFinance("The settlement is final", id.mandateJob!, `Counsel thinks the claimant is a public figure.\n\nThe settlement closes the matter.`);
    const asked = await askRelease({ nodeId: node, pageLabel: FINANCE, toLabel: COMPANY, form: "once", scope: "node", actor: director });
    const item = await latestItem(asked.release_id);
    expect((await redactor(item, "get_page_to_redact")).gate).toMatch(/^The Redactor decides/);
    const missing = await redactor(item, "refer_to_person", { part: 2, recommends: "let_through" });
    expect(missing).toMatchObject({ success: false, code: "NOTE_NEEDED" });
    const badly = await redactor(item, "refer_to_person", { part: 2, recommends: "remove it", note: "x" });
    expect(badly).toMatchObject({ success: false, code: "BAD_RECOMMENDATION" });
    const referred = await redactor(item, "refer_to_person", { part: 2, recommends: "let_through", note: "Whether the claimant is a public figure is a close call." });
    expect(referred).toMatchObject({ success: true, recorded: true });
    await finishAndPass(item, { answer: "supports" });
    // Everything else went under the gate's setting; the part referred waits.
    const page = (await atCompany(() => receivedPage(item)))!;
    expect(page.state).toBe("released_in_part");
    expect(JSON.stringify(page)).not.toContain("public figure");
    // The backlog counts it as referred, and the queue leads with it, with the recommendation and why.
    const backlog = (await gateBacklog({ clearance: [FINANCE, COMPANY, "public"], administer: true, consentParties: [id.org!] }, { boundaryId: id.gate! })) as { gates: any[] };
    expect(backlog.gates[0].waiting.some((l: any) => l.waiting_on === "referred" && l.parts === 1)).toBe(true);
    const queue = ((await gateQueue(orgHolder)) as { items: any[] }).items.filter((i) => i.item_id === item);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ part: 2, referred_by_the_redactor: { recommends: "let_through" }, the_redactor_proposes: "let through" });
    expect(queue[0].why_referred[0]).toMatch(/close call/);
    // A person approves it as the Redactor would have, and it goes.
    expect((await decideAtGate({ actor: orgHolder, items: [{ item_id: item, decision: "approve" }] })).decided).toBe(1);
    expect((await atCompany(() => receivedPage(item)))!.state).toBe("released_whole");
    expect(await personActs(item)).toEqual([{ act: "consented", by: "person" }]);
  });

  it("open, for everything under one node: it goes as written, no Redactor runs and nothing is paid", async () => {
    id.openNode = await assessedAtFinance("The audit was completed on time", id.mandateJob!, "It was signed in March.");
    await expect(setGateMode({ boundaryId: id.gate!, kind: "page", scope: "under", mode: "open", actor: admin })).rejects.toThrow(/Say which node/);
    await setGateMode({ boundaryId: id.gate!, kind: "page", scope: "under", scopeRef: id.openNode!, mode: "open", actor: admin });
    const asked = await askRelease({ nodeId: id.openNode!, pageLabel: FINANCE, toLabel: COMPANY, form: "once", scope: "node", actor: director });
    const item = await latestItem(asked.release_id);
    const page = (await atCompany(() => receivedPage(item)))!;
    expect(page.state).toBe("released_whole");
    expect((page.parts as any[]).map((p) => p.text)).toContain("It was signed in March.");
    expect((page.always_released as any).made.redaction).toBe("none: the gate was open for this item");
    expect(page.verification).toMatchObject({ ok: true });
    expect(await everyRow(`SELECT 1 FROM actions WHERE exclusion_group = $1`, [`redact:${item}`])).toEqual([]);
    expect(await payersOfGateWork(item)).toEqual([]);
    // The setting for that node does not open the gate for another.
    const scope = { boundaryId: id.gate!, kind: "page" as const, fromLabel: FINANCE, subjectRef: null, replyRef: null, grantIds: [] };
    expect((await modesFor({ ...scope, nodeId: id.node! }, [id.org!])).get(id.org!)!.mode).toBe("redactor");
    expect((await modesFor({ ...scope, nodeId: id.openNode! }, [id.org!])).get(id.org!)!.mode).toBe("open");
  });

  it("a person decides as well, for one mandate's work: the Redactor proposes, and the person approves, removes, or lifts with the same acts", async () => {
    id.personNode = await assessedAtFinance("The covenant was not breached", id.otherJob!, `The ratio stood at 2.4.\n\nCounsel advised on ${SECRET}.\n\nThe lender was told in April.`);
    await setGateMode({ boundaryId: id.gate!, scope: "mandate", scopeRef: id.otherMandate!, partyId: id.org!, mode: "person", actor: { ...admin, administer: false, consentParties: [id.org!] } });
    const asked = await askRelease({ pageLabel: FINANCE, toLabel: COMPANY, scopeRef: id.otherMandate!, form: "standing", scope: "mandate", actor: director });
    expect(asked.pages_opened).toBe(1);
    const item = await latestItem(asked.release_id);
    expect(await payersOfGateWork(item)).toEqual([id.otherMandate]);
    expect((await redactor(item, "get_page_to_redact")).gate).toMatch(/^A person decides as well: your work is a proposal/);
    // The Redactor delays one paragraph and holds another; it has every act a person has.
    const later = new Date(Date.now() + 86_400_000).toISOString();
    expect((await redactor(item, "delay_part", { part: 4, until: later })).success).toBe(true);
    expect((await redactor(item, "hold_part", { part: 3, reason: "legal", note: "Counsel's advice." })).success).toBe(true);
    await finishAndPass(item, { answer: "supports" });
    // Nothing went: the gate is set to a person's decision for the organization's material under this mandate.
    expect((await atCompany(() => receivedPage(item)))!.state).toBe("held");

    const queue = (await gateQueue(orgHolder)) as { items: any[] };
    const mine = queue.items.filter((i) => i.item_id === item);
    // The part the Redactor held comes first, as what it was least sure of does.
    expect(mine.map((i) => [i.part, i.the_redactor_proposes])).toEqual([[null, "let through"], [3, "hold"], [1, "let through"], [2, "let through"], [4, "delay"]]);
    expect(mine[0].decide_for[0].setting).toBe("person");
    expect(mine[1].held_by_the_redactor.reason).toBe("a legal or contractual reason");
    // Each item says where it crosses, and the policy it was redacted under with the categories a passage can be removed under.
    const [policyRow] = await system(() =>
      rawQuery<{ id: string; version: number; categories: Array<{ name: string }> }>(
        `SELECT r.id, r.version, r.categories FROM redaction_policies r JOIN release_pages p ON p.policy_id = r.id WHERE p.id = $1`,
        [item]
      )
    );
    for (const row of mine) {
      expect(row).toMatchObject({ gate_id: id.gate, from: FINANCE, from_named_by: "its label", to: COMPANY, to_outside: false });
      expect(row.policy).toMatchObject({ policy_id: policyRow!.id, version: policyRow!.version, categories: policyRow!.categories.map((c) => c.name) });
    }
    expect(mine[0].policy.categories).toContain("commercial figures");
    // A holder who reads neither the label the item was written at nor administers is not told that label's name.
    const notReading = (await gateQueue({ ...orgHolder, clearance: [COMPANY, "public"] })) as { items: any[] };
    const theirRows = notReading.items.filter((i) => i.item_id === item);
    expect(theirRows.length).toBeGreaterThan(0);
    for (const row of theirRows) {
      expect(row.from).not.toBe(FINANCE);
      expect(row.from_named_by).not.toBe("its label");
      expect(row).toMatchObject({ to: COMPANY, to_outside: false });
      expect(row.policy.categories).toContain("commercial figures");
    }
    // An administrator who does not read it is, as on the gate's settings.
    const asAdministrator = (await gateQueue({ ...orgHolder, clearance: [COMPANY, "public"], administer: true })) as { items: any[] };
    expect(asAdministrator.items.find((i) => i.item_id === item)).toMatchObject({ from: FINANCE, from_named_by: "its label" });

    // What the release covers, in words: the mandate by name for a reader of the label it works at, and no name for one who reads only where it is shown.
    const [mandateName] = await system(() => rawQuery<{ name: string }>(`SELECT name FROM grants WHERE id = $1`, [id.otherMandate]));
    expect((await asPerson([FINANCE, COMPANY, "public"], () => receivedRelease(asked.release_id)))).toMatchObject({
      scope: `every node the work of the mandate "${mandateName!.name}" assessed`,
      scope_code: "mandate",
    });
    expect((await atCompany(() => receivedRelease(asked.release_id)))).toMatchObject({ scope: "every node one mandate's work assessed", scope_code: "mandate" });

    // A person removes a passage, as the Redactor could, under a category of the policy. No word is changed.
    const badCategory = await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 3, decision: "remove", passage: SECRET, category: "anything awkward" }] });
    expect(badCategory.refused[0]!.why).toMatch(/^"anything awkward" is not a category of the policy this item was redacted under \(version \d+\)\. Its categories are .*"commercial figures"/);
    const noCategory = await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 3, decision: "remove", passage: SECRET }] });
    expect(noCategory.refused[0]!.why).toMatch(/^No category was given/);
    const before = (await atCompany(() => rawQuery<{ root: string }>(`SELECT root FROM received_pages WHERE id = $1`, [item])))[0]!.root;
    const removed = await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 3, decision: "remove", passage: SECRET, category: "commercial figures" }] });
    expect(removed).toMatchObject({ decided: 1, refused: [] });
    expect(await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 3, decision: "remove", passage: SECRET, category: "commercial figures" }] })).toMatchObject({ decided: 0, unchanged: 1 });
    const [after] = await atCompany(() => rawQuery<{ root: string; roots: unknown[] }>(`SELECT root, roots FROM received_pages WHERE id = $1`, [item]));
    expect(after!.root).not.toBe(before);
    expect(after!.roots).toHaveLength(2);

    // Approve as proposed: one act for the whole item. What the Redactor held or delayed stays back.
    const approved = await decideAtGate({ actor: orgHolder, items: [{ item_id: item }], decision: "approve" });
    expect(approved.released).toEqual([item]);
    let page = (await atCompany(() => receivedPage(item)))!;
    expect(page.state).toBe("released_in_part");
    expect((page.parts as any[])[2].held).toBe("[A paragraph of reasoning, held by the Redactor]");
    expect((page.always_released as any).removals).toEqual({ "commercial figures": 1 });
    expect(page.verification).toMatchObject({ ok: true });
    // Audit checked the page as the Redactor left it; what the person removed after is said beside its answer.
    expect(page.audit).toBe(
      "The reasoning shown supports the verdict. The check was made before a person at the gate removed a passage, which it did not check."
    );

    // The person lifts the Redactor's hold and releases the part, with its mark; and the delay runs out by itself.
    await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 3, decision: "lift" }, { item_id: item, part: 3, decision: "consent" }] });
    await system(() => rawQuery(`UPDATE release_acts SET until = now() - interval '1 minute' WHERE page_id = $1 AND act = 'delayed'`, [item]));
    expect(await settleWaiting({ boundaryId: id.gate! })).toBeGreaterThanOrEqual(0);
    await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 4 }], decision: "consent" });
    page = (await atCompany(() => receivedPage(item)))!;
    expect(page.state).toBe("released_whole");
    expect((page.parts as any[])[2].text).toBe("Counsel advised on [redacted: commercial figures].");
    expect(page.audit).toBe(
      "The reasoning shown supports the verdict. The check was made before a person at the gate removed a passage and lifted the Redactor's hold on a part, which it did not check."
    );
    const [arrived] = await atCompany(() =>
      rawQuery<{ raw_content: string }>(`SELECT s.raw_content FROM sources s JOIN received_pages p ON p.source_id = s.id WHERE p.id = $1`, [item])
    );
    expect(arrived!.raw_content).toContain("Audit's check of the redaction: The reasoning shown supports the verdict. The check was made before a person at the gate removed a passage and lifted the Redactor's hold on a part, which it did not check.");
    expect(JSON.stringify(page)).not.toContain(SECRET);
    expect(page.verification).toMatchObject({ ok: true });
    // Once the item itself is shown, nothing more is removed from it.
    const late = await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: 1, decision: "remove", passage: "ratio", category: "commercial figures" }] });
    expect(late.refused).toHaveLength(1);
    // Every act names who made it: the person, the Redactor, or the gate's setting.
    const by = await everyRow<{ act: string; by: string }>(`SELECT DISTINCT act, by FROM release_acts WHERE page_id = $1 ORDER BY act, by`, [item]);
    expect(by).toEqual(
      expect.arrayContaining([
        { act: "delayed", by: "redactor" },
        { act: "held", by: "redactor" },
        { act: "hold_lifted", by: "person" },
        { act: "consented", by: "person" },
        { act: "removed", by: "person" },
      ])
    );
  });

  it("a person delays a part, and it goes when the time comes", async () => {
    const node = await assessedAtFinance("The facility was renewed", id.otherJob!, "It was renewed for a year.");
    await followReleases();
    const [row] = await everyRow<{ id: string }>(`SELECT id FROM release_pages WHERE node_id = $1`, [node]);
    const item = row!.id;
    await finishAndPass(item, { answer: "supports" });
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect((await decideAtGate({ actor: orgHolder, items: [{ item_id: item }], decision: "delay", until: "2001-01-01T00:00:00Z" })).refused).toHaveLength(1);
    expect(await decideAtGate({ actor: orgHolder, items: [{ item_id: item }], decision: "delay", until })).toMatchObject({ decided: 1 });
    await decideAtGate({ actor: orgHolder, items: [{ item_id: item }], decision: "approve" });
    // The parts are approved, and the item itself is kept back until the time.
    expect((await atCompany(() => receivedPage(item)))!.held_because).toBe(`delayed until ${until}`);
    await system(() => rawQuery(`UPDATE release_acts SET until = now() - interval '1 minute' WHERE page_id = $1 AND act = 'delayed'`, [item]));
    await decideAtGate({ actor: orgHolder, items: [{ item_id: item }], decision: "consent" });
    expect((await atCompany(() => receivedPage(item)))!.state).toBe("released_whole");
  });

  it("a person puts back a passage the Redactor removed, until a party consents to the part; Audit's answer says so", async () => {
    const FIGURE = "a ratio of 2.4";
    const node = await assessedAtFinance("The covenant test was passed", id.otherJob!, `The test was run at quarter end.\n\nIt showed ${FIGURE}.`);
    await followReleases();
    const [row] = await everyRow<{ id: string }>(`SELECT id FROM release_pages WHERE node_id = $1`, [node]);
    const item = row!.id;
    const part = (await redactor(item, "get_page_to_redact")).parts.find((p: any) => String(p.text).includes(FIGURE))?.part;
    expect(part).toBeGreaterThan(0);
    expect((await redactor(item, "redact", { part, passage: FIGURE, category: "commercial figures", note: "A covenant figure." })).success).toBe(true);
    await finishAndPass(item, { answer: "supports" });

    const rows = ((await gateQueue(orgHolder)) as { items: any[] }).items.filter((i) => i.item_id === item && i.part === part);
    const removal = rows[0].removals[0];
    expect(removal).toMatchObject({ passage: FIGURE, category: "commercial figures" });
    expect(removal.removal_id).toMatch(/^[0-9a-f-]{36}$/);

    // Someone who does not read what was removed cannot put it back.
    const blind = await decideAtGate({ actor: { ...orgHolder, clearance: [COMPANY, "public"] }, items: [{ item_id: item, part, decision: "restore", removal_id: removal.removal_id }] });
    expect(blind.refused[0]!.why).toMatch(/label you do not read/);
    // A removal of another part is not this part's.
    expect((await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part: part + 1, decision: "restore", removal_id: removal.removal_id }] })).refused).toHaveLength(1);

    const rootBefore = (await atCompany(() => rawQuery<{ root: string }>(`SELECT root FROM received_pages WHERE id = $1`, [item])))[0]!.root;
    expect(await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part, decision: "restore", removal_id: removal.removal_id }] })).toMatchObject({ decided: 1, refused: [] });
    // Sending it again changes nothing.
    expect(await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part, decision: "restore", removal_id: removal.removal_id }] })).toMatchObject({ decided: 0, unchanged: 1 });
    const [after] = await atCompany(() => rawQuery<{ root: string; roots: Array<{ after?: string }> }>(`SELECT root, roots FROM received_pages WHERE id = $1`, [item]));
    expect(after!.root).not.toBe(rootBefore);
    expect(after!.roots.at(-1)!.after).toBe("a removal taken back by a person at the gate");
    const now = ((await gateQueue(orgHolder)) as { items: any[] }).items.find((i) => i.item_id === item && i.part === part);
    expect(now.removals).toEqual([]);
    expect(now.as_it_would_be_released).toContain(FIGURE);

    // Removed again, and consented to: it is not put back after that.
    await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part, decision: "remove", passage: FIGURE, category: "commercial figures" }] });
    const again = ((await gateQueue(orgHolder)) as { items: any[] }).items.find((i) => i.item_id === item && i.part === part).removals[0];
    await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part, decision: "consent" }] });
    const late = await decideAtGate({ actor: orgHolder, items: [{ item_id: item, part, decision: "restore", removal_id: again.removal_id }] });
    expect(late.refused[0]!.why).toMatch(/consented to this part/);

    await decideAtGate({ actor: orgHolder, items: [{ item_id: item }], decision: "approve" });
    const page = (await atCompany(() => receivedPage(item)))!;
    expect(page.state).toBe("released_whole");
    expect(page.verification).toMatchObject({ ok: true });
    expect(page.audit).toBe(
      "The reasoning shown supports the verdict. The check was made before a person at the gate removed a passage and put back a passage the Redactor or a person had removed, which it did not check."
    );
    expect(await everyRow(`SELECT 1 FROM release_acts WHERE page_id = $1 AND act = 'restored' AND by = 'person'`, [item])).toHaveLength(1);
  });
});

describe("a request asked at company and taken up at finance", () => {
  it("that it was taken up is told at once, with no Redactor's run; the answer is redacted, checked and comes back on the request that asked", async () => {
    id.asked = (await at(COMPANY, () => fileRequest({ ask: "What is held in escrow?", why: "It bears on the reserve.", satisfiedBy: "The balance.", claimIds: [id.node!], filer: { kind: "admin", agent: "claim_steward" } }))).id;
    const before = await atCompany(() => getRequest(id.asked!));
    expect(before!.taken_up_above).toBeUndefined();
    const taken = await at(FINANCE, () => takeUpFromBelow({ requestId: id.asked! }, { filer: { kind: "admin", agent: "claim_steward" } }));
    id.above = taken.request_id;
    const told = await atCompany(() => getRequest(id.asked!));
    expect(told!.taken_up_above).toMatchObject({ answer: "none yet" });
    // The fact carries no text from finance, names no label, and cost nothing.
    const facts = await atCompany(() => receivedItems({ kind: "taken_up", replyRef: id.asked! }));
    expect(facts).toHaveLength(1);
    expect(JSON.stringify(told) + JSON.stringify(facts)).not.toContain(FINANCE);
    expect(await everyRow(`SELECT 1 FROM actions WHERE exclusion_group = $1`, [`redact:${facts[0]!.item_id}`])).toEqual([]);
    const [source] = await atCompany(() => rawQuery<{ raw_content: string }>(`SELECT raw_content FROM sources WHERE id = $1`, [facts[0]!.source_id]));
    expect(source!.raw_content).toContain("This request was taken up by work at a label this one does not read.");

    // Work with an outcome is recorded at finance, paid for by a mandate there. Its answer goes to the gate by itself.
    await at(FINANCE, () => recordWork({ requestId: id.above!, byLabel: "Researcher", outcome: "met", summary: `The escrow statement was read.\n\nIt shows ${SECRET}.`, fundedByJobId: id.mandateJob! }));
    const offered = (await at(FINANCE, () => gateItemFor({ kind: "answer", subjectRef: id.above!, toLabel: COMPANY })))!;
    expect(offered.state).toBe("waiting");
    expect((await atCompany(() => getRequest(id.asked!)))!.taken_up_above).toMatchObject({ answer: "at the gate" });
    // Paid from the budget of the work whose result is going down.
    expect(await payersOfGateWork(offered.item_id)).toEqual([id.mandate]);
    const item = await redactor(offered.item_id, "get_page_to_redact");
    expect(item.kind_of_thing).toBe("answer");
    expect(item.parts.map((p: any) => p.kind)).toEqual(["standing", "fact", "finding", "finding"]);
    expect((await redactor(offered.item_id, "redact", { part: 4, passage: SECRET, category: "commercial figures", note: "A balance." })).success).toBe(true);
    expect((await redactor(offered.item_id, "refer_to_person", { part: 1, recommends: "let_through", note: "Whether the keeper's note says too much." })).success).toBe(true);
    await finishAndPass(offered.item_id);
    // The queue calls the answer by the request it answers, to a person who reads that request's label, and by its kind to anyone else.
    const waiting = ((await gateQueue(orgHolder)) as { items: any[] }).items.filter((i) => i.item_id === offered.item_id);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((i) => i.about?.text === "What is held in escrow?")).toBe(true);
    const blind = ((await gateQueue({ ...orgHolder, clearance: ["public"] })) as { items: any[] }).items.filter((i) => i.item_id === offered.item_id);
    expect(blind.length).toBeGreaterThan(0);
    expect(blind.every((i) => i.about === undefined)).toBe(true);
    expect((await decideAtGate({ actor: orgHolder, items: [{ item_id: offered.item_id, decision: "approve" }] })).decided).toBe(1);
    expect((await personActs(offered.item_id)).length).toBeGreaterThan(0);

    const answered = (await atCompany(() => getRequest(id.asked!)))!;
    expect(answered.taken_up_above).toMatchObject({ answer: "through the gate" });
    const work = answered.work.find((w) => w.by === "Work at a label this one does not read")!;
    expect(work.summary).toContain("The escrow statement was read.");
    expect(work.summary).toContain("It shows [redacted: commercial figures].");
    expect(JSON.stringify(answered)).not.toContain(SECRET);
    expect(JSON.stringify(answered)).not.toContain(FINANCE);
    // A reader of `public` alone is shown none of it.
    expect(await asPerson(["public"], () => receivedItems({ replyRef: id.asked! }))).toEqual([]);
  });

  it("for one request, a person decides as well; and with the gate opened for answers, a later answer goes as written", async () => {
    const setting = await setGateMode({ boundaryId: id.gate!, scope: "request", scopeRef: id.above!, mode: "person", actor: admin });
    await at(FINANCE, () => recordWork({ requestId: id.above!, byLabel: "Researcher", outcome: "partly_met", summary: "A second statement was read.", fundedByJobId: id.mandateJob! }));
    const second = (await at(FINANCE, () => gateItemFor({ kind: "answer", subjectRef: id.above!, toLabel: COMPANY })))!;
    await finishAndPass(second.item_id);
    expect((await at(FINANCE, () => gateItemFor({ kind: "answer", subjectRef: id.above!, toLabel: COMPANY })))!.state).toBe("waiting");
    const waiting = (await gateQueue(orgHolder, { kind: "answer" })) as { items: any[] };
    expect(waiting.items.some((i) => i.item_id === second.item_id && i.kind_of_thing === "answer")).toBe(true);
    await decideAtGate({ actor: orgHolder, items: [{ item_id: second.item_id }], decision: "approve" });
    expect((await atCompany(() => getRequest(id.asked!)))!.work.some((w) => w.summary.includes("A second statement was read."))).toBe(true);

    // The request's own setting is ended, and answers at this gate are opened: the next goes with no run.
    expect(await endGateSetting({ settingId: setting.setting_id, actor: admin })).toEqual({ changed: true });
    await setGateMode({ boundaryId: id.gate!, kind: "answer", mode: "open", actor: admin });
    await at(FINANCE, () => recordWork({ requestId: id.above!, byLabel: "Researcher", outcome: "met", summary: "A third statement settled it.", fundedByJobId: id.mandateJob! }));
    const third = (await at(FINANCE, () => gateItemFor({ kind: "answer", subjectRef: id.above!, toLabel: COMPANY })))!;
    expect(third.state).toBe("released");
    expect(await payersOfGateWork(third.item_id)).toEqual([]);
    expect((await atCompany(() => getRequest(id.asked!)))!.work.some((w) => w.summary.includes("A third statement settled it."))).toBe(true);
    await setGateMode({ boundaryId: id.gate!, kind: "answer", mode: "redactor", actor: admin });
  });
});

describe("an answer that rests on another party's material", () => {
  it("is that party's to release as well: its findings wait on the party's own setting, and its holder of release lets them through", async () => {
    const [acme] = await everyRow<{ id: string }>(`INSERT INTO parties (name, is_own_organization) VALUES ($1, false) RETURNING id`, [`A supplier ${randomUUID().slice(0, 8)}`]);
    const supplier: GateActor = { id: await seedUser(), holding: ["consent for the supplier"], clearance: [FINANCE, COMPANY, "public"], consentParties: [acme!.id], direct: false };
    // The supplier's own setting for answers at this gate: a person decides as well.
    const theirSetting = await setGateMode({ boundaryId: id.gate!, kind: "answer", partyId: acme!.id, mode: "person", actor: { ...supplier, administer: false } });
    const asked = (await at(COMPANY, () => fileRequest({ ask: "What did the supplier's audit find?", why: "It bears on the reserve.", satisfiedBy: "The audit's finding.", claimIds: [id.node!], filer: { kind: "admin", agent: "claim_steward" } }))).id;
    const above = (await at(FINANCE, () => takeUpFromBelow({ requestId: asked }, { filer: { kind: "admin", agent: "claim_steward" } }))).request_id;
    // The request at finance bears on a document that is the supplier's.
    const doc = await attachSource(id.node!, FINANCE, "The supplier's audit report.");
    await everyRow(`UPDATE sources SET party_id = $2 WHERE id = $1`, [doc.source, acme!.id]);
    await at(FINANCE, () => rawQuery(`INSERT INTO request_targets (request_id, source_id) VALUES ($1, $2)`, [above, doc.source]));
    await at(FINANCE, () => recordWork({ requestId: above, byLabel: "Researcher", outcome: "met", summary: "The audit found two lapses.", fundedByJobId: id.mandateJob! }));
    const offered = (await at(FINANCE, () => gateItemFor({ kind: "answer", subjectRef: above, toLabel: COMPANY })))!;
    await finishAndPass(offered.item_id);
    // What rests on the organization alone went with the Redactor's decision; the finding waits for the supplier's holder.
    const theirs = (await gateQueue(supplier, { kind: "answer" })) as { items: any[] };
    expect(theirs.items.filter((i) => i.item_id === offered.item_id).map((i) => i.kind)).toEqual(["a paragraph of what the work found"]);
    const ours = (await gateQueue(orgHolder, { kind: "answer" })) as { items: any[] };
    expect(ours.items.filter((i) => i.item_id === offered.item_id)).toEqual([]);
    expect((await atCompany(() => getRequest(asked)))!.work.some((w) => w.summary.includes("The audit found two lapses."))).toBe(false);
    await decideAtGate({ actor: supplier, partyId: acme!.id, items: [{ item_id: offered.item_id }], decision: "approve" });
    expect((await atCompany(() => getRequest(asked)))!.work.some((w) => w.summary.includes("The audit found two lapses."))).toBe(true);
    expect(await endGateSetting({ settingId: theirSetting.setting_id, actor: { ...supplier, administer: false } })).toEqual({ changed: true });
  });
});

describe("a message sent at company and answered at finance", () => {
  it("the answer goes to the gate, and reaches the sender when it is through", async () => {
    const sender = await seedNode(COMPANY, "A company node that asks");
    await at(COMPANY, () => postMessage({ nodeId: id.node!, trigger: "steward_note", body: "Does the escrow change this?", sender: { kind: "steward", nodeId: sender } }));
    const inbox = await stewardAt(FINANCE, () => openInbox(id.node!, Date.now()));
    const [message] = await everyRow<{ id: string }>(`SELECT id FROM node_messages WHERE node_id = $1 AND sender_node_id = $2`, [id.node, sender]);
    const label = [...inbox.labels.entries()].find(([, messageId]) => messageId === message!.id)![0];
    const result = JSON.parse(await stewardAt(FINANCE, () => answerMessages(id.node!, inbox.labels, [{ message: label, outcome: "no_change", note: `No: the escrow holds ${SECRET}, which the reserve already counts.` }])));
    expect(result.message).toContain("sent to the sender through the gate between the two labels");
    const offered = (await at(FINANCE, () => gateItemFor({ kind: "message", subjectRef: message!.id, toLabel: COMPANY })))!;
    expect(offered.state).toBe("waiting");
    // No mandate paid for the pass that answered, so finance's General mandate would pay; there is none yet, and the item waits.
    expect(await payersOfGateWork(offered.item_id)).toEqual([]);
    const backlog = JSON.stringify(await atCompany(() => gateBacklog({ clearance: [COMPANY, "public"], administer: false, consentParties: [] })));
    expect(backlog).toContain('"kind":"message","kind_in_words":"an answer to a message","waiting_on":"funds"');
    // A General mandate at finance is set up, and the next look pays.
    id.general = (await seedMandate(FINANCE, { general: true })).grantId;
    expect(await retryGatePayments()).toBe(1);
    expect(await payersOfGateWork(offered.item_id)).toEqual([id.general]);
    expect((await redactor(offered.item_id, "redact", { part: 2, passage: SECRET, category: "commercial figures", note: "A balance." })).success).toBe(true);
    await finishAndPass(offered.item_id);
    const replies = await atCompany(() => rawQuery<{ body: string; trigger: string }>(`SELECT body, trigger FROM node_messages WHERE node_id = $1 AND reply_to = $2`, [sender, message!.id]));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.body).toContain("It made no change.");
    expect(replies[0]!.body).toContain("No: the escrow holds [redacted: commercial figures], which the reserve already counts.");
    expect(replies[0]!.body).not.toContain(SECRET);
  });
});

describe("a mandate at finance: that it exists, and its funding of work at company", () => {
  it("its existence and terms go to the gate; the Redactor holds its budget, and the rest is shown at company", async () => {
    await system(() => rawQuery(`UPDATE grants SET mandate = '{"title": "Reserve review", "objective": "Assess the adequacy of reserves."}'::jsonb WHERE id = $1`, [id.mandate]));
    const offered = (await at(FINANCE, () => offerToGate({ kind: "mandate", fromLabel: FINANCE, toLabel: COMPANY, subject: { grantId: id.mandate! } })))!;
    expect(offered.state).toBe("waiting");
    // Offering it again changes nothing.
    expect((await at(FINANCE, () => offerToGate({ kind: "mandate", fromLabel: FINANCE, toLabel: COMPANY, subject: { grantId: id.mandate! } })))!.item_id).toBe(offered.item_id);
    const item = await redactor(offered.item_id, "get_page_to_redact");
    expect(item.parts.map((p: any) => p.kind)).toEqual(["fact", "name", "terms", "amount"]);
    expect((await redactor(offered.item_id, "hold_part", { part: 4, reason: "confidentiality", note: "Budgets are not shared." })).success).toBe(true);
    expect((await redactor(offered.item_id, "refer_to_person", { part: 2, recommends: "let_through", note: "Whether the name says too much." })).success).toBe(true);
    await finishAndPass(offered.item_id);
    // The queue calls the item by its own name, not by the kind's description.
    const waiting = ((await gateQueue(orgHolder)) as { items: any[] }).items.filter((i) => i.item_id === offered.item_id);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((i) => i.title_as_it_would_be_released === "Reserve review" && i.wording_as_it_would_be_released === undefined)).toBe(true);
    expect((await decideAtGate({ actor: orgHolder, items: [{ item_id: offered.item_id, decision: "approve" }] })).decided).toBe(1);
    const [listed] = await atCompany(() => receivedItems({ kind: "mandate" }));
    expect(listed).toMatchObject({ item_id: offered.item_id, state: "through the gate" });
    const [source] = await atCompany(() => rawQuery<{ raw_content: string }>(`SELECT raw_content FROM sources WHERE id = $1`, [listed!.source_id]));
    expect(source!.raw_content).toContain("Reserve review");
    expect(source!.raw_content).toContain("Assess the adequacy of reserves.");
    expect(source!.raw_content).toContain("[An amount of funding, held by the Redactor]");
    expect(source!.raw_content).not.toContain("owls");
    expect(source!.raw_content).not.toContain(FINANCE);
  });

  it("its funding of a pass at company goes through the gate, and the pass is placed there when it is through", async () => {
    const target = await seedNode(COMPANY, "A company node finance wants assessed");
    const offered = (await at(FINANCE, () => fundBelow({ grantId: id.mandate!, nodeId: target, toLabel: COMPANY, amountMicroUsd: 2_000_000 })))!;
    expect(offered.state).toBe("waiting");
    // Nothing is at company yet: no pass opened, no message, no money.
    expect(await everyRow(`SELECT 1 FROM node_messages WHERE node_id = $1`, [target])).toEqual([]);
    const item = await redactor(offered.item_id, "get_page_to_redact");
    expect(item.parts).toHaveLength(1);
    expect(item.parts[0].text).toBe("A mandate at a label this one does not read pays 2.00 owls for a fresh assessment of this node here.");
    await finishAndPass(offered.item_id);
    expect((await at(FINANCE, () => gateItemFor({ kind: "funding", subjectRef: target, toLabel: COMPANY })))!.state).toBe("released");
    const messages = await atCompany(() => rawQuery<{ trigger: string; body: string }>(`SELECT trigger, body FROM node_messages WHERE node_id = $1`, [target]));
    expect(messages.map((m) => m.trigger)).toEqual(["funded_from_above"]);
    expect(messages[0]!.body).toContain("A mandate at a label this one does not read asked for a fresh assessment of this node here");
    expect(messages[0]!.body).not.toContain(FINANCE);
    // Who is paying for the pass at company: recorded for the report.
    const paid = await everyRow<{ grant_id: string | null }>(`SELECT grant_id FROM action_allocations WHERE claim_id = $1`, [target]);
    id.fundingPlaced = paid.some((p) => p.grant_id === id.mandate) ? "from the mandate above" : "opened for company's own funders";
    expect(["from the mandate above", "opened for company's own funders"]).toContain(id.fundingPlaced);
    process.stderr.write(`[the-gate] funding from above was placed: ${id.fundingPlaced}\n`);
  });
});

describe("company to public: the same gate one layer down", () => {
  it("a company page goes to readers of public under the same settings, paid by company's General mandate where no mandate paid for the work", async () => {
    id.companyGeneral = (await seedMandate(COMPANY, { general: true })).grantId;
    const node = await seedNode("public", "The company publishes its accounts yearly");
    await system(() =>
      rawQuery(
        `INSERT INTO assessments (claim_id, status, confidence, summary, reasoning_trace, is_current, sensitivity_label) VALUES ($1, 'supported', 0.9, 'It does.', 'Ten years of filings.', true, $2)`,
        [node, COMPANY]
      )
    );
    const asked = await askRelease({ nodeId: node, pageLabel: COMPANY, toLabel: "public", form: "once", scope: "node", actor: { ...director, clearance: [COMPANY, "public"] } });
    const item = await latestItem(asked.release_id);
    expect(await payersOfGateWork(item)).toEqual([id.companyGeneral]);
    await finishAndPass(item, { answer: "supports", label: COMPANY });
    expect((await asPerson(["public"], () => receivedPage(item)))!.state).toBe("released_whole");
    expect(await personActs(item)).toEqual([]);
  });
});

describe("the backlog, as the label below sees it", () => {
  it("says how many items wait, of what kinds, for how long and on whom, and nothing of what they contain or where they come from", async () => {
    // Something held by the Redactor, something waiting on a person, something waiting for its redaction.
    const held = await assessedAtFinance("The hedge was effective", id.mandateJob!, `It offset ${SECRET}.`);
    const asked = await askRelease({ nodeId: held, pageLabel: FINANCE, toLabel: COMPANY, form: "once", scope: "node", actor: director });
    const item = await latestItem(asked.release_id);
    await redactor(item, "hold_part", { reason: "security", note: "The whole page turns on the figure." });
    await finishAndPass(item, { answer: "does_not_show_why" });
    const waiting = await assessedAtFinance("The swap was unwound", id.otherJob!, "It was unwound in May.");
    await followReleases();
    const [row] = await everyRow<{ id: string }>(`SELECT id FROM release_pages WHERE node_id = $1`, [waiting]);
    await finishAndPass(row!.id, { answer: "supports" });
    const unredacted = await assessedAtFinance("The loan was repaid", id.mandateJob!, "It was repaid in June.");
    await askRelease({ nodeId: unredacted, pageLabel: FINANCE, toLabel: COMPANY, form: "once", scope: "node", actor: director });

    const reader = { clearance: [COMPANY, "public"], administer: false, consentParties: [] };
    const backlog = (await atCompany(() => gateBacklog(reader))) as { gates: any[]; note: string };
    const gate = backlog.gates.find((g) => g.gate_id === id.gate)!;
    expect(gate.to).toBe(COMPANY);
    expect(gate.from).toBeUndefined();
    expect(gate.items_waiting).toBeGreaterThanOrEqual(3);
    const lines = gate.waiting.map((w: any) => `${w.kind}/${w.waiting_on}${w.party ? "/party" : ""}`);
    expect(lines).toEqual(expect.arrayContaining(["page/redactor", "page/waiting_on_person/party", "page/redactor_run"]));
    for (const line of gate.waiting) {
      expect(Object.keys(line).filter((k) => !["kind", "kind_in_words", "waiting_on", "in_words", "party", "items", "parts", "oldest_waiting_hours"].includes(k))).toEqual([]);
      expect(typeof line.oldest_waiting_hours).toBe("number");
    }
    const said = JSON.stringify(backlog);
    // No content, no label above, no node, no item, no mandate, no request.
    for (const hidden of [SECRET, FINANCE, "hedge", "swap", "loan", item, row!.id, held, waiting, id.mandate!, id.otherMandate!, id.above!, "Counsel", "turns on the figure"]) {
      expect(said).not.toContain(hidden);
    }
    // A reader of `public` alone, and a reader of the other partner's label, see none of this gate.
    expect(((await asPerson(["public"], () => gateBacklog({ clearance: ["public"], administer: false, consentParties: [] }))) as { gates: any[] }).gates.some((g) => g.gate_id === id.gate)).toBe(false);
    expect(((await asPerson([B, "public"], () => gateBacklog({ clearance: [B, "public"], administer: false, consentParties: [] }))) as { gates: any[] }).gates.some((g) => g.gate_id === id.gate)).toBe(false);

    // The gate's authorities see the same counts with the label things come from, whether or not they read company.
    const forAuthority = (await asPerson(["public"], () => gateBacklog({ clearance: ["public"], administer: true, consentParties: [] }))) as { gates: any[] };
    expect(forAuthority.gates.find((g) => g.gate_id === id.gate)).toMatchObject({ from: FINANCE, to: COMPANY });

    // The authorities can keep the backlog to themselves; it is shown unless they do.
    await setGate({ boundaryId: id.gate!, backlogVisible: false, actor: admin });
    expect(((await atCompany(() => gateBacklog(reader))) as { gates: any[] }).gates.some((g) => g.gate_id === id.gate)).toBe(false);
    expect(((await asPerson(["public"], () => gateBacklog({ clearance: ["public"], administer: true, consentParties: [] }))) as { gates: any[] }).gates.some((g) => g.gate_id === id.gate)).toBe(true);
    await setGate({ boundaryId: id.gate!, backlogVisible: true, actor: admin });
  });
});

describe("every boundary from the start", () => {
  it("lists a gate for every boundary the labels allow, crossed or not, each with its starting policy, and none where the destination reads the source", async () => {
    const gates = (await gatesFor({ ...admin, clearance: ["public"] })) as any[];
    const pairs = new Set(gates.map((g) => `${g.from}>${g.to_outside ? "outside" : g.to}`));
    // Outside from each label work is done at, whether or not anything has gone that way.
    for (const label of [A, B, C]) expect(pairs.has(`${label}>outside`), label).toBe(true);
    // finance (r3-c) reads company (r3-a), so information goes up there freely: no gate that way.
    expect(pairs.has(`${COMPANY}>${FINANCE}`)).toBe(false);
    expect(pairs.has(`${FINANCE}>${COMPANY}`)).toBe(true);
    // Listing again makes nothing new.
    const count = async () => Number((await system(() => rawQuery<{ n: string }>(`SELECT count(DISTINCT boundary_id) AS n FROM redaction_policies`)))[0]!.n);
    const before = await count();
    await gatesFor({ ...admin, clearance: ["public"] });
    expect(await count()).toBe(before);
  });
});

describe("a gate's settings in one place", () => {
  it("lists what is set by kind, scope and party, to those with a say over it, and loosening lets through what was waiting", async () => {
    const [gate] = (await gatesFor({ ...admin, clearance: ["public"] })).filter((g) => g.gate_id === id.gate) as any[];
    expect(gate).toMatchObject({ from: FINANCE, to: COMPANY, flow: "asked", backlog_visible_to_the_other_side: true });
    expect(gate.settings.map((s: any) => `${s.kind}/${s.scope}/${s.party ? "party" : "all"}/${s.mode}`).sort()).toEqual([
      "*/mandate/party/person",
      "answer/boundary/all/redactor",
      "page/under/all/open",
    ]);
    // A reader of company with no say over the gate is not shown it.
    const forReader = await gatesFor({ id: await seedUser(), holding: [], administer: false, consentParties: [], clearance: [COMPANY, "public"] });
    expect(forReader.some((g) => g.gate_id === id.gate)).toBe(false);
    // The organization's holder loosens its setting for that mandate: what was waiting on a person goes.
    const waitingBefore = ((await gateQueue(orgHolder)) as { items: any[] }).items.length;
    expect(waitingBefore).toBeGreaterThan(0);
    const [setting] = gate.settings.filter((s: any) => s.scope === "mandate");
    await endGateSetting({ settingId: setting.setting_id, actor: { ...admin, administer: false, consentParties: [id.org!] } });
    expect(await settleWaiting({ boundaryId: id.gate! })).toBeGreaterThan(0);
    // Only what the Redactor holds is left for a person.
    const left = ((await gateQueue(orgHolder)) as { items: any[] }).items;
    expect(left.every((i) => i.held_by_the_redactor)).toBe(true);
  });

  it("everything flows, as one setting: each page at the label is offered as it is finished", async () => {
    await setGate({ boundaryId: id.gate!, flow: "everything", actor: admin });
    const asked = await askRelease({ pageLabel: FINANCE, toLabel: COMPANY, form: "standing", scope: "boundary", actor: director });
    expect(asked.pages_opened).toBeGreaterThan(0);
    // It covers every node at the label, and says so: by the label's name to a reader of it, and without it to one who reads only where it goes.
    expect(await asPerson([FINANCE, COMPANY, "public"], () => receivedRelease(asked.release_id))).toMatchObject({ scope: `every node assessed at "${FINANCE}"`, scope_code: "boundary" });
    expect(await atCompany(() => receivedRelease(asked.release_id))).toMatchObject({ scope: "every node assessed at the label its pages are written at" });
    const fresh = await assessedAtFinance("The dividend was covered", null, "It was covered twice.");
    expect(await followReleases()).toBeGreaterThanOrEqual(1);
    const [row] = await everyRow<{ id: string }>(`SELECT p.id FROM release_pages p WHERE p.node_id = $1 AND p.release_id = $2`, [fresh, asked.release_id]);
    // No mandate paid for that judgment, so finance's General mandate pays for sending it down.
    expect(await payersOfGateWork(row!.id)).toEqual([id.general]);
    await setGate({ boundaryId: id.gate!, flow: "asked", actor: admin });
  });
});
