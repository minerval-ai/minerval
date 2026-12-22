/**
 * Matching a filed request with who could supply it (issue #1330):
 *  - an account (a person or an organization) and a mandate may each write a
 *    capability note, and a mandate's is its funder's to write;
 *  - every account, and every mandate with money, is searched by meaning: a mandate by its
 *    terms and note, an account by its note and the nodes of its accepted
 *    contributions; what changes that text clears its vector, and the
 *    backfill makes it again;
 *  - a mandate that has spent its budget is no candidate until topped up;
 *  - a search that could not run by meaning says so and matches any word, and
 *    a finding of no one that rests on such searches is not recorded;
 *  - a mandate named in a request's matches finds the request in its inbox;
 *  - what the matcher names is written on the request, with each reason, and
 *    read back as the request's matches;
 *  - GET /requests?for= lists the requests for an account (asked of it or an
 *    organization it is in, then matched with it) or for a mandate, alike;
 *  - a request filed in a run with a budget is matched and the run pays; one
 *    filed with no budget behind it is left unmatched.
 * The matcher's own run is replaced here: its judgment is the model's.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim, seedGrantWithJob, seedLlmUsage, seedUser } from "./helpers.js";

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async (text: string) => {
    const v = new Array(1536).fill(0);
    v[/meter|plant|output/i.test(text) ? 1 : 2] = 1;
    return v;
  }),
}));

const matcher = vi.hoisted(() => ({
  decide: null as null | ((input: { request: { id: string }; exclude: { accountId: string | null; mandateId: string | null } }) => {
    matches: Array<{ kind: "account" | "mandate"; id: string; reason: string }>;
    spend?: number;
    meaningSearch?: "ran" | "failed" | "not_made";
  }),
}));
vi.mock("../../src/llm/agents/request-matcher.js", async () => {
  const { getUsageContext } = await import("../../src/llm/usage-context.js");
  return {
    runRequestMatcher: vi.fn(async (input: { request: { id: string }; exclude: { accountId: string | null; mandateId: string | null } }) => {
      const decided = matcher.decide?.(input) ?? { matches: [] };
      // Stands in for what the model's calls would cost, on the meter the run is charged to.
      const meter = getUsageContext().meter;
      if (meter && decided.spend) meter.billedMicroUsd += decided.spend;
      return { matches: decided.matches, reasoning: "Searched the notes.", submitted: true, meaningSearch: decided.meaningSearch ?? "ran", runId: null };
    }),
  };
});

import { fileRequest, getRequest, listRequests } from "../../src/services/request-service.js";
import {
  backfillCandidateEmbeddings,
  embedCandidate,
  getCandidate,
  nearbyCandidates,
  matchRequest,
  searchCandidates,
  setAccountCapabilityNote,
  setMandateCapabilityNote,
} from "../../src/services/request-matching-service.js";
import { generateEmbedding } from "../../src/services/embedding-service.js";
import { getUsageContext, withPassBudget } from "../../src/llm/usage-context.js";

const BASE = {
  ask: "Release the meter records for the plant's first year.",
  why: "The output the node states rests on the operator's summary; the meter records decide it either way.",
  satisfiedBy: "The monthly meter readings, with how they were taken.",
  bearsOnText: "The plant's first-year output.",
  filer: { kind: "admin" as const, agent: "curator" as const },
};

async function seedOrganization(name: string): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO contributors (display_name, external_id, kind) VALUES ($1, $2, 'organization') RETURNING id`,
    [name, `dbtest:org:${randomUUID()}`]
  );
  return row!.id;
}

async function seedMandate(funder: string, title: string): Promise<string> {
  const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 5_000_000, grantStatus: "active" });
  await rawQuery(`UPDATE grants SET mandate = $2::jsonb WHERE id = $1`, [
    grantId,
    JSON.stringify({ title, objective: `${title}: replications of energy output figures.` }),
  ]);
  return grantId;
}

beforeEach(() => {
  matcher.decide = null;
});

describe("capability notes", () => {
  it("are written, cleared and bounded, and a mandate's is its funder's", async () => {
    const person = await seedUser("note writer");
    expect(await setAccountCapabilityNote(person, "  I keep the plant's meter archive.  ")).toEqual({
      capability_note: "I keep the plant's meter archive.",
    });
    await expect(setAccountCapabilityNote(person, "x".repeat(2001))).rejects.toThrow(/at most 2000/);
    expect(await setAccountCapabilityNote(person, "")).toEqual({ capability_note: null });

    const funder = await seedUser("funder");
    const other = await seedUser("not the funder");
    const mandate = await seedMandate(funder, "Energy figures");
    await expect(setMandateCapabilityNote({ mandateId: mandate, accountId: other, note: "Anything." })).rejects.toThrow(/its funder/);
    expect(await setMandateCapabilityNote({ mandateId: mandate, accountId: funder, note: "Pays for meter audits." })).toEqual({
      capability_note: "Pays for meter audits.",
    });
  });

  it("are searched by meaning, never returning a suspended account", async () => {
    const keeper = await seedUser("archive keeper");
    const suspended = await seedUser("suspended");
    await setAccountCapabilityNote(keeper, "I keep the plant's meter archive.");
    await setAccountCapabilityNote(suspended, "Meter readings, every month.");
    await rawQuery(`UPDATE contributors SET is_suspended = true WHERE id = $1`, [suspended]);
    const ids = (await searchCandidates("meter records for the plant", 50)).candidates.map((h) => h.id);
    expect(ids).toContain(keeper);
    expect(ids).not.toContain(suspended);
  });
});

async function vectorOf(table: "contributors" | "grants", id: string): Promise<boolean> {
  const [row] = await rawQuery<{ has: boolean }>(`SELECT capability_note_embedding IS NOT NULL AS has FROM ${table} WHERE id = $1`, [id]);
  return row!.has;
}

describe("every candidate searchable by meaning", () => {
  it("embeds a mandate's terms with no note, and its terms changing clears the vector", async () => {
    const funder = await seedUser("funder");
    const mandate = await seedMandate(funder, `Plant output ${randomUUID().slice(0, 8)}`);
    expect(await vectorOf("grants", mandate)).toBe(false);
    // Found by its title as a phrase before it has a vector.
    const title = (await rawQuery<{ t: string }>(`SELECT mandate->>'title' AS t FROM grants WHERE id = $1`, [mandate]))[0]!.t;
    expect((await searchCandidates(title, 50)).candidates.map((h) => h.id)).toContain(mandate);
    expect(await embedCandidate("mandate", mandate)).toBe(true);
    // Then by meaning: no word of this query is in its terms.
    expect((await searchCandidates("meter records", 200)).candidates.map((h) => h.id)).toContain(mandate);
    await rawQuery(`UPDATE grants SET mandate = mandate || '{"objective": "Something else."}'::jsonb WHERE id = $1`, [mandate]);
    expect(await vectorOf("grants", mandate)).toBe(false);
    await embedCandidate("mandate", mandate);
    await rawQuery(`UPDATE grants SET capability_note = capability_note WHERE id = $1`, [mandate]);
    expect(await vectorOf("grants", mandate)).toBe(true);
  });

  it("embeds an account with no note by the nodes of its accepted contributions, and a new acceptance clears it", async () => {
    const person = await seedUser("contributor");
    const node = await seedClaim("the plant's output in its first year");
    const contribution = async (status: string) =>
      (await rawQuery<{ id: string }>(
        `INSERT INTO contributions (claim_id, contributor_id, contribution_type, content, review_status)
         VALUES ($1, $2, 'support', 'The meter archive shows it.', $3) RETURNING id`,
        [node, person, status]
      ))[0]!.id;
    expect(await embedCandidate("account", person)).toBe(false);
    await contribution("accepted");
    expect(await embedCandidate("account", person)).toBe(true);
    expect((await searchCandidates("meter records", 500)).candidates.map((h) => h.id)).toContain(person);
    const pending = await contribution("pending");
    expect(await vectorOf("contributors", person)).toBe(true);
    await rawQuery(`UPDATE contributions SET review_status = 'accepted' WHERE id = $1`, [pending]);
    expect(await vectorOf("contributors", person)).toBe(false);
  });

  it("is made by the backfill for rows that lack one", async () => {
    const funder = await seedUser("funder");
    const mandate = await seedMandate(funder, "Wind output");
    for (let i = 0; i < 50 && !(await vectorOf("grants", mandate)); i++) {
      const r = await backfillCandidateEmbeddings(200);
      if (r.pending === 0) break;
    }
    expect(await vectorOf("grants", mandate)).toBe(true);
  });

  it("are readable in SQL, accounts and mandates with their notes", async () => {
    const person = await seedUser("sql reader");
    await setAccountCapabilityNote(person, "I hold the turbine logs.");
    const [a] = await rawQuery<{ capability_note: string; kind: string }>(
      `SELECT capability_note, kind FROM public_read.accounts WHERE account_id = $1`,
      [person]
    );
    expect(a).toEqual({ capability_note: "I hold the turbine logs.", kind: "person" });
    const funder = await seedUser("funder");
    const mandate = await seedMandate(funder, "Energy figures");
    await setMandateCapabilityNote({ mandateId: mandate, accountId: funder, note: "Pays for audits." });
    const [m] = await rawQuery<{ capability_note: string }>(`SELECT capability_note FROM public_read.mandates WHERE mandate_id = $1`, [mandate]);
    expect(m!.capability_note).toBe("Pays for audits.");
  });
});

describe("a mandate's money", () => {
  it("makes it a candidate until its budget is spent, and again once topped up", async () => {
    const funder = await seedUser("funder");
    const node = await seedClaim("plant output");
    const { grantId, jobId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 5_000_000, grantStatus: "active" });
    await rawQuery(`UPDATE grants SET mandate = '{"title": "Plant output", "objective": "Meter audits."}'::jsonb, scope_claim_id = $2 WHERE id = $1`, [grantId, node]);
    await embedCandidate("mandate", grantId);
    const { id: requestId } = await fileRequest({ ...BASE, claimIds: [node] });
    const none = { accountId: null, mandateId: null };
    const found = async () => (await searchCandidates("meter records", 500)).candidates.find((c) => c.id === grantId);

    await seedLlmUsage({ jobId, costMicroUsd: 4_000_000 });
    const money = { budget_owls: 5, uncommitted_owls: 1, held_owls: 0 };
    expect((await found())!.money).toEqual(money);
    expect((await getCandidate("mandate", grantId))!.money).toEqual(money);
    expect((await nearbyCandidates(requestId, none))[0]).toMatchObject({ id: grantId, why: expect.stringContaining("1 of its 5 owls are uncommitted") });

    // Spent, with the job still marked running, as it is until the next upkeep tick.
    await seedLlmUsage({ jobId, costMicroUsd: 1_000_000 });
    expect(await found()).toBeUndefined();
    expect(await getCandidate("mandate", grantId)).toBeNull();
    expect(await nearbyCandidates(requestId, none)).toEqual([]);

    await rawQuery(`UPDATE budget_jobs SET budget_micro_usd = 7000000 WHERE id = $1`, [jobId]);
    expect((await found())!.money).toMatchObject({ budget_owls: 7, uncommitted_owls: 2 });
  });
});

describe("a search that cannot run by meaning", () => {
  it("matches any word, those with every word first, and says what it leaves out", async () => {
    const funder = await seedUser("funder");
    const tag = `zq${randomUUID().slice(0, 6).replace(/[^a-z]/g, "x")}`;
    const some = await seedMandate(funder, `Turbine ${tag}`);
    const every = await seedMandate(funder, `Gearbox turbine ${tag}`);
    const keeper = await seedUser("keeper");
    await setAccountCapabilityNote(keeper, `I hold ${tag} logs.`);
    vi.mocked(generateEmbedding).mockRejectedValueOnce(new Error("the embedder is down"));
    const r = await searchCandidates(`gearbox records for ${tag}  turbine`, 50);
    expect(r.meaningSearch).toBe("failed");
    expect(r.note).toMatch(/Search by meaning did not run.*do not show that no one here fits/);
    const ids = r.candidates.map((c) => c.id);
    expect(ids).toContain(keeper);
    expect(ids.indexOf(every)).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(every)).toBeLessThan(ids.indexOf(some));
  });

  it("is told apart from a deployment that makes no embeddings", async () => {
    const err = Object.assign(new Error("no key"), { name: "EmbeddingsNotConfiguredError" });
    vi.mocked(generateEmbedding).mockRejectedValueOnce(err);
    const r = await searchCandidates("meter records", 5);
    expect(r.meaningSearch).toBe("not_made");
    expect(r.note).toMatch(/set up to make no embeddings/);
  });

  it("leaves a request unmatched when it found no one, and records whom it did find", async () => {
    const node = await seedClaim("plant output");
    const { id } = await fileRequest({ ...BASE, claimIds: [node] });
    matcher.decide = () => ({ matches: [], meaningSearch: "failed" });
    expect(await matchRequest(id)).toMatchObject({ ran: false, reason: expect.stringContaining("Search by meaning did not run") });
    expect((await getRequest(id))!.matches).toBeNull();

    const keeper = await seedUser("keeper");
    matcher.decide = () => ({ matches: [{ kind: "account", id: keeper, reason: "Their note says so." }], meaningSearch: "failed" });
    expect(await matchRequest(id)).toMatchObject({ ran: true });

    const other = await fileRequest({ ...BASE, claimIds: [node] });
    matcher.decide = () => ({ matches: [], meaningSearch: "not_made" });
    expect(await matchRequest(other.id)).toMatchObject({ ran: true, matches: [] });
    expect((await getRequest(other.id))!.matches).toEqual([]);
  });
});

describe("a request's matches", () => {
  it("are recorded with their reasons and list the request for each one named, account, organization and mandate alike", async () => {
    const node = await seedClaim("plant output");
    const person = await seedUser("matched person");
    const org = await seedOrganization("Grid operator");
    const member = await seedUser("member");
    const outsider = await seedUser("outsider");
    await rawQuery(`INSERT INTO organization_members (organization_id, account_id, role) VALUES ($1, $2, 'member')`, [org, member]);
    const funder = await seedUser("funder");
    const mandate = await seedMandate(funder, "Energy figures");

    const { id, matching } = await fileRequest({ ...BASE, claimIds: [node] });
    // No run with a budget filed it: nothing paid for matching, so none ran.
    expect(matching).toBeUndefined();
    expect((await getRequest(id))!.matches).toBeNull();

    matcher.decide = () => ({
      matches: [
        { kind: "account", id: person, reason: "Their note says they keep the plant's meter archive." },
        { kind: "account", id: org, reason: "Its note says it publishes the grid's metered intake." },
        { kind: "mandate", id: mandate, reason: "Its objective is replications of energy output figures." },
      ],
    });
    const outcome = await matchRequest(id);
    expect(outcome.ran).toBe(true);
    const r = await getRequest(id);
    expect(r!.matches).toEqual([
      { kind: "account", id: person, name: "dbtest matched person", reason: "Their note says they keep the plant's meter archive." },
      { kind: "account", id: org, name: "Grid operator", reason: "Its note says it publishes the grid's metered intake." },
      { kind: "mandate", id: mandate, name: "Energy figures", reason: "Its objective is replications of energy output figures." },
    ]);

    // The mandate named finds the request in its inbox, with the reason; an
    // account named has no inbox and finds it among the requests for it.
    const inbox = await rawQuery<{ source: string; summary: string; detail: { request_id?: string; action_id?: string } }>(
      `SELECT source, summary, detail FROM mandate_inbox WHERE grant_id = $1`,
      [mandate]
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ source: "the Request Matcher", detail: { request_id: id } });
    expect(inbox[0]!.summary).toContain("Its objective is replications of energy output figures.");
    expect(inbox[0]!.detail.action_id).toEqual(expect.any(String));
    // Matched again, the item still waiting takes it.
    await matchRequest(id);
    expect(await rawQuery(`SELECT 1 FROM mandate_inbox WHERE grant_id = $1`, [mandate])).toHaveLength(1);

    const forPerson = await listRequests({ forReader: { accountId: person } });
    const item = forPerson.items.find((x) => x.id === id);
    expect(item!.for_reader).toEqual({ asked: false, matched: true, matches: [expect.objectContaining({ id: person })] });

    // A member of a matched organization finds it, with the organization's reason.
    const forMember = (await listRequests({ forReader: { accountId: member } })).items.find((x) => x.id === id);
    expect(forMember!.for_reader!.matches).toEqual([expect.objectContaining({ id: org, name: "Grid operator" })]);

    const forMandate = (await listRequests({ forReader: { mandateId: mandate } })).items.find((x) => x.id === id);
    expect(forMandate!.for_reader).toEqual({ asked: false, matched: true, matches: [expect.objectContaining({ id: mandate })] });

    expect((await listRequests({ forReader: { accountId: outsider } })).items.map((x) => x.id)).not.toContain(id);
  });

  it("puts what is asked of the reader before what they were matched with", async () => {
    const node = await seedClaim("plant output");
    const reader = await seedUser("reader");
    matcher.decide = () => ({ matches: [{ kind: "account", id: reader, reason: "Their note says they hold the readings." }] });
    const matched = await fileRequest({ ...BASE, claimIds: [node] });
    await matchRequest(matched.id);
    // Filed after, so newest first would put it first: asked of the reader puts it first all the same.
    const asked = await fileRequest({ ...BASE, claimIds: [node], addressee: { accountId: reader } });
    const older = await fileRequest({ ...BASE, claimIds: [node], addressee: { accountId: reader } });
    await rawQuery(`UPDATE requests SET created_at = now() - interval '1 day' WHERE id = $1`, [older.id]);
    const newest = await fileRequest({ ...BASE, claimIds: [node] });
    await matchRequest(newest.id);

    const list = await listRequests({ forReader: { accountId: reader }, order: "recent" });
    const order = list.items.map((x) => x.id).filter((x) => [matched.id, asked.id, older.id, newest.id].includes(x));
    expect(order).toEqual([asked.id, older.id, newest.id, matched.id]);
    expect(list.items.find((x) => x.id === asked.id)!.for_reader).toMatchObject({ asked: true, matched: false });
  });

  it("are not looked for on a closed request", async () => {
    const node = await seedClaim("plant output");
    const { id } = await fileRequest({ ...BASE, claimIds: [node] });
    await rawQuery(`UPDATE requests SET state = 'withdrawn' WHERE id = $1`, [id]);
    expect(await matchRequest(id)).toEqual({ ran: false, reason: "The request is withdrawn." });
  });
});

describe("matching when a request is filed", () => {
  it("runs in the filing run's budget, and what it spends is the run's", async () => {
    const node = await seedClaim("plant output");
    const keeper = await seedUser("archive keeper");
    matcher.decide = () => ({ matches: [{ kind: "account", id: keeper, reason: "Their note says they keep the archive." }], spend: 20_000 });
    const { value, billedMicroUsd } = await withPassBudget({ microUsd: 2_000_000, source: "a test run" }, async () => {
      const filed = await fileRequest({ ...BASE, claimIds: [node] });
      // The filing run's budget was shown the spend.
      expect(getUsageContext().passBudget!.meter.billedMicroUsd).toBe(20_000);
      return filed;
    });
    expect(billedMicroUsd).toBe(20_000);
    expect(value.matching).toMatchObject({ ran: true, spentMicroUsd: 20_000, matches: [expect.objectContaining({ id: keeper })] });
    expect((await getRequest(value.id))!.matches).toEqual([expect.objectContaining({ id: keeper })]);
  });

  it("is not run when the filing run has nothing left, and the request is still filed", async () => {
    const node = await seedClaim("plant output");
    const { value } = await withPassBudget({ microUsd: 0, source: "a spent run" }, () => fileRequest({ ...BASE, claimIds: [node] }));
    expect(value.matching).toEqual({ ran: false, reason: "This run has no budget left to pay for matching the request." });
    expect((await getRequest(value.id))!.state).toBe("open");
  });

  it("never names whoever filed the request", async () => {
    const node = await seedClaim("plant output");
    const filer = await seedUser("filer");
    let seen: { accountId: string | null } | null = null;
    matcher.decide = (input) => {
      seen = input.exclude;
      return { matches: [] };
    };
    await withPassBudget({ microUsd: 1_000_000, source: "a test run" }, () =>
      fileRequest({ ...BASE, claimIds: [node], filer: { kind: "contributor", contributorId: filer } })
    );
    expect(seen).toEqual({ accountId: filer, mandateId: null });
  });
});
