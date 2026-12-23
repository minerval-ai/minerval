/**
 * Who a request is asked of (issue #1330, request addresses):
 *  - an account or organization on Minerval, which then finds it under
 *    asked=me, with the organization's members, and can decline it on the
 *    record without having taken it up;
 *  - a party outside Minerval, named in words with an identifier, which an
 *    organization that later verifies the domain receives;
 *  - "not yet sent" until an account says it sent it to them, and how.
 * Who it is asked of is not a state: an addressed request is open.
 */
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim, seedUser } from "./helpers.js";

vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    const v = new Array(1536).fill(0);
    v[3] = 1;
    return v;
  }),
}));

import { fileRequest, getRequest, listRequests, reviseRequest } from "../../src/services/request-service.js";
import { sayRequestSent } from "../../src/services/request-addressee.js";
import { declineTakenUpRequest } from "../../src/services/request-take-up-service.js";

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

describe("a request asked of an account on Minerval", () => {
  it("is open, names the account, and is found by it and its organization's members under asked=me", async () => {
    const node = await seedClaim("plant output");
    const org = await seedOrganization("Plant operator");
    const member = await seedUser("member");
    const outsider = await seedUser("outsider");
    await rawQuery(`INSERT INTO organization_members (organization_id, account_id, role) VALUES ($1, $2, 'admin')`, [org, member]);

    const { id } = await fileRequest({ ...BASE, claimIds: [node], addressee: { accountId: org } });
    const r = await getRequest(id);
    expect(r).toMatchObject({ state: "open", addressed_to: "Plant operator" });
    expect(r!.address).toMatchObject({ kind: "organization", on_minerval: true, account_id: org, sent: [] });
    expect(r!.address!.in_words).toContain("on Minerval");

    const mine = await listRequests({ asked: "me", accountId: member, facets: true });
    expect(mine.items.map((x) => x.id)).toContain(id);
    expect(mine.facets!.asked.mine).toBeGreaterThan(0);
    expect((await listRequests({ asked: "me", accountId: outsider })).items.map((x) => x.id)).not.toContain(id);
    expect((await listRequests({ facets: true })).facets!.asked.mine).toBeNull();

    // A member who has left no longer finds it.
    await rawQuery(`UPDATE organization_members SET removed_at = now() WHERE account_id = $1`, [member]);
    expect((await listRequests({ asked: "me", accountId: member })).items.map((x) => x.id)).not.toContain(id);
    await rawQuery(`UPDATE organization_members SET removed_at = NULL WHERE account_id = $1`, [member]);

    // Its admin declines it in the organization's name, without taking it up first.
    const said = await declineTakenUpRequest({ requestId: id, accountId: member, reason: "not_held" });
    expect(said.in_words).toContain("will not do the work");
    const after = await getRequest(id);
    expect(after!.taken_up).toEqual([expect.objectContaining({ by: "Plant operator", account_id: org, followed: "declined" })]);
    expect(after!.taken_up![0]!.in_words).toContain("which this request was addressed to");
    // Nobody else can decline it for them.
    await expect(declineTakenUpRequest({ requestId: id, accountId: outsider, reason: "not_held" })).rejects.toThrow(/not on the request's record/);
  });

  it("refuses an account that does not exist and an identifier without a name", async () => {
    await expect(fileRequest({ ...BASE, addressee: { accountId: randomUUID() } })).rejects.toThrow(/No account or organization/);
    await expect(fileRequest({ ...BASE, addressee: { identifier: "domain:example.org" } })).rejects.toThrow(/goes with the party's name/);
    await expect(fileRequest({ ...BASE, addressedTo: "A lab", addressee: { identifier: "orcid:0000-0002-1825-0098" } })).rejects.toThrow(/check digit/);
  });
});

describe("a request asked of a party outside Minerval", () => {
  it("says it may not know of it until an account says it sent it, and how", async () => {
    const sender = await seedUser("sender");
    const { id } = await fileRequest({
      ...BASE,
      addressedTo: "Josiah Carberry",
      addressee: { identifier: "https://orcid.org/0000-0002-1825-0097" },
    });
    const r = await getRequest(id);
    expect(r!.address).toMatchObject({ kind: "outside", on_minerval: false, identifier: "orcid:0000-0002-1825-0097", sent: [] });
    expect(r!.address!.in_words).toContain("may not know of it");

    expect(await sayRequestSent({ requestId: id, accountId: sender, channel: "email" })).toMatchObject({ already: false });
    expect(await sayRequestSent({ requestId: id, accountId: sender, channel: "email" })).toMatchObject({ already: true });
    await expect(sayRequestSent({ requestId: id, accountId: sender, channel: "carrier pigeon" })).rejects.toThrow(/How it was sent/);
    const after = await getRequest(id);
    expect(after!.address!.sent).toEqual([expect.objectContaining({ account_id: sender, channel: "email" })]);
    expect(after!.address!.in_words).toContain("sent it to them by email");
    // The statement is not work on the request.
    expect(after!.work ?? []).toEqual([]);
  });

  it("reaches an organization that later verifies the domain it was addressed by", async () => {
    const domain = `plant-${randomUUID().slice(0, 8)}.example.org`;
    const { id } = await fileRequest({ ...BASE, addressedTo: "The plant's operator", addressee: { identifier: `https://www.${domain}/about` } });
    expect((await getRequest(id))!.address).toMatchObject({ on_minerval: false, identifier: `domain:${domain}` });

    const org = await seedOrganization("Plant operator, verified");
    const member = await seedUser("verified member");
    await rawQuery(`INSERT INTO organization_members (organization_id, account_id, role) VALUES ($1, $2, 'member')`, [org, member]);
    await rawQuery(`INSERT INTO organization_domains (organization_id, domain, token) VALUES ($1, $2, 'tok')`, [org, domain]);
    // Added but not yet confirmed: still outside.
    expect((await getRequest(id))!.address!.on_minerval).toBe(false);
    await rawQuery(`UPDATE organization_domains SET verified_at = now(), confirmed_at = now() WHERE organization_id = $1`, [org]);
    // Found in DNS, and not yet found to be this organization's: still outside.
    expect((await getRequest(id))!.address!.on_minerval).toBe(false);
    await rawQuery(
      `UPDATE organization_domains SET judged_theirs = true, judged_name = (SELECT display_name FROM contributors WHERE id = $1) WHERE organization_id = $1`,
      [org]
    );
    const linked = await getRequest(id);
    expect(linked!.address).toMatchObject({ kind: "organization", on_minerval: true, account_id: org, linked_by_domain: true });
    expect((await listRequests({ asked: "me", accountId: member })).items.map((x) => x.id)).toContain(id);
    // A party on Minerval needs nobody to send it.
    await expect(sayRequestSent({ requestId: id, accountId: member, channel: "email" })).rejects.toThrow(/is on Minerval/);
  });

  it("is readdressed as a whole on revision, and words that name nobody open it to anyone", async () => {
    const org = await seedOrganization("An archive");
    const { id } = await fileRequest({ ...BASE, addressedTo: "Someone", addressee: { identifier: "ror:05dxps055" } });
    await reviseRequest({ requestId: id, addressee: { accountId: org } });
    expect(await getRequest(id)).toMatchObject({ addressed_to: "An archive", address: { account_id: org, kind: "organization" } });
    expect((await getRequest(id))!.address).not.toHaveProperty("identifier");
    await reviseRequest({ requestId: id, addressedTo: "anyone" });
    const open = await getRequest(id);
    expect(open).toMatchObject({ state: "open", addressed_to: null });
    expect(open).not.toHaveProperty("address");
  });
});

describe("a request open to anyone", () => {
  it("has no address, and nothing to say was sent", async () => {
    const someone = await seedUser("someone");
    const { id } = await fileRequest({ ...BASE });
    expect(await getRequest(id)).not.toHaveProperty("address");
    await expect(sayRequestSent({ requestId: id, accountId: someone, channel: "email" })).rejects.toThrow(/open to anyone/);
  });
});
