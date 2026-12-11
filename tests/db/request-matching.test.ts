/**
 * Matching a filed request with who could supply it (issue #1330):
 *  - an account (a person or an organization) and a mandate may each write a
 *    capability note, and a mandate's is its funder's to write;
 *  - the matcher's search finds candidates by their notes and mandates'
 *    terms, and never returns whoever filed the request;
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
import { seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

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
      return { matches: decided.matches, reasoning: "Searched the notes.", submitted: true, runId: null };
    }),
  };
});

import { fileRequest, getRequest, listRequests } from "../../src/services/request-service.js";
import {
  matchRequest,
  searchCandidates,
  setAccountCapabilityNote,
  setMandateCapabilityNote,
} from "../../src/services/request-matching-service.js";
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

  it("are searched by meaning, mandates by their terms too, never returning the filer or a suspended account", async () => {
    const keeper = await seedUser("archive keeper");
    const filer = await seedUser("filer");
    const suspended = await seedUser("suspended");
    await setAccountCapabilityNote(keeper, "I keep the plant's meter archive.");
    await setAccountCapabilityNote(filer, "I also hold meter records.");
    await setAccountCapabilityNote(suspended, "Meter readings, every month.");
    await rawQuery(`UPDATE contributors SET is_suspended = true WHERE id = $1`, [suspended]);
    const funder = await seedUser("funder");
    const mandate = await seedMandate(funder, `Plant output ${randomUUID().slice(0, 8)}`);

    const hits = await searchCandidates("meter records for the plant", { accountId: filer, mandateId: null }, 50);
    const ids = hits.map((h) => h.id);
    expect(ids).toContain(keeper);
    expect(ids).not.toContain(filer);
    expect(ids).not.toContain(suspended);
    // Found by its terms although it has no note.
    expect((await searchCandidates("Plant output", { accountId: null, mandateId: null }, 50)).map((h) => h.id)).toContain(mandate);
    expect((await searchCandidates("Plant output", { accountId: null, mandateId: mandate }, 50)).map((h) => h.id)).not.toContain(mandate);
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
