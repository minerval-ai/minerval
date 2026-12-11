/**
 * A held item or petition comes back with what the runs it was held for
 * came to (#1412): an officer that held an item until an ingest settled was
 * handed back the criteria and nothing of the ingest, so it could not tell
 * whether the source's claims merited follow-up work.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { rawQuery } from "../../src/db/client.js";
import { heldRunsText } from "../../src/llm/agents/program-officer.js";
import { filePetition, getPetition, holdPetition, releaseHolds } from "../../src/services/petition-service.js";
import { getOrCreateSource } from "../../src/services/source-service.js";
import { recordExtraction } from "../../src/services/ingest-focus-service.js";
import { createJob } from "../../src/services/job-service.js";
import { OWL, seedAction, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

describe("what a hold's runs came to", () => {
  it("reports an ingest's extraction, the problem the Extractor found, and the nodes the source carries", async () => {
    const url = `https://example.org/held-${randomUUID()}.pdf`;
    const ingest = await seedAction({ kind: "ingest", group: `ingest:${url}`, targetRef: url, costMicroUsd: OWL, status: "done" });
    await rawQuery(`UPDATE actions SET metered_cost_micro_usd = $2 WHERE id = $1`, [ingest, 1.5 * OWL]);
    const source = await getOrCreateSource({ url, title: "A held paper" });
    const job = await createJob("url_extraction", { sourceId: source.id, url }, undefined, ingest);
    await rawQuery(`UPDATE jobs SET status = 'completed' WHERE id = $1`, [job.id]);
    await recordExtraction({
      sourceId: source.id,
      focus: null,
      jobId: job.id,
      claimsExtracted: 4,
      claimsCreated: 1,
      claimsMatched: 3,
      documentProblem: { kind: "abstract_only", note: "Only the abstract was served." },
    });
    const node = await seedClaim("drawn from the held paper");
    await rawQuery(`INSERT INTO claim_instances (claim_id, source_id, verbatim_text) VALUES ($1, $2, 'x')`, [node, source.id]);
    const missing = randomUUID();

    const text = await heldRunsText([ingest, missing, "not-an-id"]);
    expect(text).toContain("What the runs it was held for came to:");
    expect(text).toContain(`${ingest})`);
    expect(text).toContain("done, spending 1.5 owls");
    expect(text).toContain(`Source ${source.id} ("A held paper")`);
    expect(text).toContain("4 proposition(s) drawn, 1 new node(s), 3 matched");
    expect(text).toContain("(abstract_only): Only the abstract was served.");
    expect(text).toContain(node);
    expect(text).toContain(`${missing}: no run with this id is on the ledger`);
    expect(await heldRunsText([])).toBe("");
    expect(await heldRunsText(null)).toBe("");
  });

  it("names a cancelled run's reason, and a petition back from its hold keeps the runs it named", async () => {
    const { grantId } = await seedGrantWithJob({ funderId: await seedUser("held runs"), budgetMicroUsd: 50 * OWL });
    const url = `https://example.org/refused-${randomUUID()}`;
    const run = await seedAction({ kind: "ingest", group: `ingest:${url}`, targetRef: url, costMicroUsd: OWL, status: "running" });
    const petitionId = await filePetition({ grantId, kind: "more_budget", askedMicroUsd: 2 * OWL, plan: "Read the source once it is in.", waiting: false });
    expect(
      (await holdPetition({ petitionId, until: new Date(Date.now() + 6 * 3_600_000), refs: [run], criteria: "what the ingest yields", decidedBy: "officer" })).ok
    ).toBe(true);
    await rawQuery(`UPDATE actions SET status = 'cancelled', closed_reason = 'the site refused the fetch' WHERE id = $1`, [run]);
    expect(await releaseHolds()).toContain(grantId);
    const back = await getPetition(petitionId);
    expect(back!.hold_refs).toEqual([run]);
    const text = await heldRunsText(back!.hold_refs);
    expect(text).toContain("cancelled: the site refused the fetch");
    expect(text).toContain("No extraction was submitted for it.");
    await rawQuery(`UPDATE petitions SET status = 'refused' WHERE id = $1`, [petitionId]);
  });
});
