/**
 * Work only the Researcher carries out is not sold while it is off (#1338),
 * against real Postgres: a commission on a request's row is refused with
 * the reason and charges nothing; no request row opens; rows commissioned
 * before the switch went off are closed by the reconcile sweep and their
 * money returned; once it is on again the request's row opens afresh; and
 * while the operator has paused it, a commission is placed and says it waits.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";

import { rawQuery } from "../../src/db/client.js";
import { noteStoredSettings } from "../../src/config.js";
import { OWL, creditOwls, owlBalance, seedClaim, seedUser } from "./helpers.js";
import { fileRequest } from "../../src/services/request-service.js";
import { REQUEST_GROUP, ensureRequestActions } from "../../src/services/action-service.js";
import { allocateToRequest } from "../../src/services/allocation-service.js";
import { commissionAction } from "../../src/services/commission-service.js";
import { commissionResearch } from "../../src/services/research-commission-service.js";
import { RESEARCHER_OFF_REASON, sweepResearcherWork } from "../../src/services/researcher-availability.js";

// The switch as an administrator sets it: the stored layer, under an
// environment that leaves it unset.
delete process.env.RESEARCHER_ENABLED;
function setResearcher(on: boolean): void {
  noteStoredSettings(on ? {} : { RESEARCHER_ENABLED: "false" });
}

async function setPaused(paused: boolean): Promise<void> {
  if (paused) {
    await rawQuery(
      `INSERT INTO platform_flags (key, value) VALUES ('researcher_paused', 'true'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
    );
  } else {
    await rawQuery(`DELETE FROM platform_flags WHERE key = 'researcher_paused'`);
  }
}

async function rows(requestId: string) {
  return rawQuery<{ id: string; status: string; closed_reason: string | null }>(
    `SELECT id, status, closed_reason FROM actions WHERE exclusion_group = $1 ORDER BY updated_at`,
    [REQUEST_GROUP(requestId)]
  );
}

async function file(budgetUsd: number | null = 4): Promise<string> {
  const claimId = await seedClaim("researcher off");
  const { id } = await fileRequest({
    ask: "Find the trial's registered primary outcome",
    why: "If it differs from the reported one, the claim's support is weaker",
    satisfiedBy: "The registry entry, quoted",
    claimIds: [claimId],
    budgetUsd,
    filer: { kind: "admin", agent: "claim_steward" },
  });
  return id;
}

async function reader(owls = 10): Promise<string> {
  const id = await seedUser("researcher off reader");
  await creditOwls(id, owls * OWL);
  return id;
}

beforeAll(async () => {
  // No platform mandate takes up the fresh rows here.
  await rawQuery(`UPDATE grants SET status = 'completed' WHERE status IN ('planning', 'active')`);
});

afterEach(async () => {
  setResearcher(true);
  await setPaused(false);
});

describe("while the Researcher is off", () => {
  it("opens no row for a request, and refuses a reader's commission with the reason, charging nothing", async () => {
    setResearcher(false);
    const id = await file();
    expect((await rows(id)).filter((r) => r.status === "open")).toHaveLength(0);
    expect(await ensureRequestActions(id)).toBeNull();

    const who = await reader();
    const res = await allocateToRequest({ userId: who, requestId: id, owls: 3 });
    expect(res).toMatchObject({ ok: false, code: "RESEARCHER_OFF" });
    expect(res.ok ? "" : res.message).toMatch(/switched off/);
    expect(await owlBalance(who)).toBe(10 * OWL);
  });

  it("refuses a commission on the row by its id", async () => {
    const id = await file();
    const [row] = await rows(id);
    setResearcher(false);
    const who = await reader();
    const res = await commissionAction({
      payer: { kind: "user", userId: who },
      actionId: row!.id,
      budgetMicroUsd: 2 * OWL,
      commissionedBy: "person",
    });
    expect(res).toMatchObject({ ok: false, code: "RESEARCHER_OFF" });
    expect(await owlBalance(who)).toBe(10 * OWL);
  });

  it("refuses research, opening no run and charging nothing", async () => {
    setResearcher(false);
    const who = await reader();
    const res = await commissionResearch({
      payer: { kind: "user", userId: who },
      nodeId: null,
      task: "Trace the trial's primary outcome to its registry entry and compare it with the published one.",
      budgetMicroUsd: 2 * OWL,
      tier: "standard",
      requestedBy: "grantmaker",
      wait: false,
    });
    expect(res).toMatchObject({ ok: false });
    expect(res.ok ? "" : res.message).toMatch(/switched off/);
    expect(await owlBalance(who)).toBe(10 * OWL);
  });

  it("closes a row commissioned before it went off, returns the money, and opens it again once it is on", async () => {
    const id = await file();
    const who = await reader();
    expect(await allocateToRequest({ userId: who, requestId: id, owls: 3 })).toMatchObject({ ok: true });
    expect(await owlBalance(who)).toBe(7 * OWL);

    setResearcher(false);
    await sweepResearcherWork();
    const closed = await rows(id);
    expect(closed.at(-1)).toMatchObject({ status: "cancelled", closed_reason: RESEARCHER_OFF_REASON });
    expect(await owlBalance(who)).toBe(10 * OWL);

    setResearcher(true);
    const { reopened } = await sweepResearcherWork();
    expect(reopened).toBeGreaterThanOrEqual(1);
    expect((await rows(id)).filter((r) => r.status === "open")).toHaveLength(1);
  });

  it("opens a row once it is on for a request filed while it was off", async () => {
    setResearcher(false);
    const id = await file();
    setResearcher(true);
    await sweepResearcherWork();
    expect((await rows(id)).filter((r) => r.status === "open")).toHaveLength(1);
  });
});

describe("while the operator has paused the Researcher", () => {
  it("places the commission and says it waits", async () => {
    const id = await file();
    await setPaused(true);
    const who = await reader();
    const res = await allocateToRequest({ userId: who, requestId: id, owls: 3 });
    expect(res).toMatchObject({ ok: true, allocatedOwls: 3 });
    expect(res.ok ? res.waitingNote : "").toMatch(/paused the Researcher/);
    expect(await owlBalance(who)).toBe(7 * OWL);
    // The sweep leaves a paused Researcher's rows alone.
    await sweepResearcherWork();
    expect((await rows(id)).at(-1)!.status).toBe("open");
  });
});
