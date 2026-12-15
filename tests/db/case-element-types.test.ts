/**
 * Element and relation types for safety cases (#1441) against real
 * Postgres: an assumption the case takes as given and who accepted it,
 * another case whose conclusion it relies on, a model it relies on in a
 * regime, and one case succeeding another.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";
import { readCaseExport } from "../../src/services/case-form.js";
import { recordModelAssessment } from "../../src/services/model-service.js";
import {
  exportCase,
  getCaseDetail,
  recordCaseAssessment,
  removeCaseSuccession,
  setCaseSuccession,
  setDefeaterStanding,
  writeCaseElement,
} from "../../src/services/safety-case-service.js";

const BY = "dbtest";

async function seedCase(system = "Model M-3, checkpoint of 2026-09-01") {
  const conclusion = await seedClaim(`${system} will not exfiltrate its weights in internal use ${Math.random()}.`);
  const { id } = await mintArtifact({
    title: `Safety case: ${system}, weight exfiltration ${Math.random()}`,
    statement: `That ${system} will not exfiltrate its weights in internal research use, to the standard policy P-7 sets.`,
    proposed: {
      subtype: "safety_case",
      parts: {
        system,
        deployment: "Internal research use by staff",
        conclusion_claim_id: conclusion,
        standard: "The standard deployment policy P-7 requires for internal deployment",
        standard_of: "The developer's deployment policy P-7",
        framework: "none",
      },
    },
    createdBy: BY,
    pipelineEpoch: "dbtest",
  });
  const top = (await getCaseDetail(id)).elements.find((e) => e.parent === null)!.id;
  return { caseId: id, conclusion, top };
}

async function seedModel(): Promise<string> {
  const { id } = await mintArtifact({
    title: `A threat model of weight exfiltration by a deployed model ${Math.random()}`,
    statement: "A threat model of weight exfiltration by a deployed model",
    proposed: { subtype: "model" },
    createdBy: BY,
    pipelineEpoch: "dbtest",
  });
  return id;
}

const judge = (claimId: string, verdict: "established" | "not_established") =>
  recordCaseAssessment({ claimId, fidelity: "faithful", verdict, verdictBasis: "dbtest", reasoningTrace: "dbtest" });

const add = (caseId: string, type: Parameters<typeof writeCaseElement>[0]["type"], parentId: string, rest: Partial<Parameters<typeof writeCaseElement>[0]> = {}) =>
  writeCaseElement({ caseId, type, parentId, statement: `${type} for the case`, createdBy: BY, ...rest }).then((r) => r.id);

describe("an assumption", () => {
  it("presents a claim, counts against the case until accepted, and is then something the verdict rests on", async () => {
    const { caseId, top } = await seedCase();
    const given = await seedClaim("The research cluster's egress filter is configured as documented.");
    const id = await add(caseId, "assumption", top, { nodeId: given });
    let detail = await getCaseDetail(caseId);
    expect(detail.counts_against.map((c) => `${c.kind}@${c.element}`)).toEqual([`assumption_not_accepted@${id}`]);
    await expect(judge(caseId, "established")).rejects.toThrow(/nobody has accepted/);

    // Accepted, the acceptance is kept through a revision that does not mention it, and taken back with null.
    await writeCaseElement({ caseId, elementId: id, type: "assumption", nodeId: given, statement: "Taken as given.", acceptedBy: "The infrastructure team", acceptance: "In its sign-off of October.", createdBy: BY });
    await writeCaseElement({ caseId, elementId: id, type: "assumption", nodeId: given, statement: "Taken as given, reworded.", createdBy: BY });
    detail = await getCaseDetail(caseId);
    expect(detail.elements.find((e) => e.id === id)).toMatchObject({ type: "assumption", accepted_by: "The infrastructure team", statement: "Taken as given, reworded." });
    expect(detail.accepted_assumptions).toEqual([id]);
    expect(detail.counts_against).toEqual([]);
    await judge(caseId, "established");

    await writeCaseElement({ caseId, elementId: id, type: "assumption", nodeId: given, statement: "Taken as given.", acceptedBy: null, acceptance: null, createdBy: BY });
    expect((await getCaseDetail(caseId)).accepted_assumptions).toEqual([]);
  });

  it("is the only element accepted here, with who and why together", async () => {
    const { caseId, top } = await seedCase();
    const c = await seedClaim("The monitor sees every outbound request.");
    await expect(add(caseId, "assumption", top, { nodeId: c, acceptedBy: "The board" })).rejects.toThrow(/records why/);
    await expect(add(caseId, "defeater", top, { nodeId: c, acceptedBy: "The board", acceptance: "x" })).rejects.toThrow(/set_defeater_standing/);
    await expect(add(caseId, "assumption", top, { nodeId: c, regime: "x" })).rejects.toThrow(/Only a model element names a regime/);
    const assumption = await add(caseId, "assumption", top, { nodeId: c });
    // A defeater may doubt an assumption.
    const doubt = await seedClaim("The monitor misses requests made through the debugging port.");
    await add(caseId, "defeater", assumption, { nodeId: doubt });
  });
});

describe("a case element", () => {
  it("relies on another case's conclusion and stands or falls with its verdict", async () => {
    const component = await seedCase("The monitoring pipeline of October 2026");
    const system = await seedCase();
    const step = await add(system.caseId, "step", system.top, { block: "decomposition" });
    const id = await add(system.caseId, "case", step, { nodeId: component.caseId, statement: "That the monitoring pipeline sees every attempt." });

    let detail = await getCaseDetail(system.caseId);
    const element = detail.elements.find((e) => e.id === id)!;
    expect(element.node).toMatchObject({ id: component.caseId, kind: "artifact", judgment: null, conclusion: { id: component.conclusion } });
    expect(detail.counts_against.map((c) => c.kind)).toEqual(["relied_case_not_established"]);
    // It is one of what the case draws on, so a change in that case reaches this one.
    const edges = await rawQuery<{ child: string }>(
      `SELECT child_claim_id::text AS child FROM claim_relationships WHERE parent_claim_id = $1 AND relation_type = 'draws_on'`,
      [system.caseId]
    );
    expect(edges.map((e) => e.child)).toContain(component.caseId);

    await judge(component.caseId, "not_established");
    expect((await getCaseDetail(system.caseId)).counts_against.map((c) => c.kind)).toEqual(["relied_case_not_established"]);
    await judge(component.caseId, "established");
    detail = await getCaseDetail(system.caseId);
    expect(detail.elements.find((e) => e.id === id)!.node!.judgment).toMatchObject({ fidelity: "faithful", verdict: "established" });
    expect(detail.counts_against).toEqual([]);

    // Judged against the component as established, the system case is stale when the component's verdict moves.
    await judge(system.caseId, "established");
    expect((await getCaseDetail(system.caseId)).stale).toBe(false);
    await judge(component.caseId, "not_established");
    expect((await getCaseDetail(system.caseId)).stale).toBe(true);
  });

  it("names a safety case and no other node, and refuses reliance that loops", async () => {
    const a = await seedCase("System A");
    const b = await seedCase("System B");
    const claim = await seedClaim("An ordinary claim.");
    const model = await seedModel();
    await expect(add(a.caseId, "case", a.top, { nodeId: claim })).rejects.toThrow(/not a safety case/);
    await expect(add(a.caseId, "claim", (await add(a.caseId, "step", a.top, { block: "decomposition" })), { nodeId: b.caseId })).rejects.toThrow(/present it as a case element/);
    await expect(add(a.caseId, "case", a.top, { nodeId: model })).rejects.toThrow(/not a safety case/);
    const stepA = await add(a.caseId, "step", a.top, { block: "decomposition" });
    await add(a.caseId, "case", stepA, { nodeId: b.caseId });
    const stepB = await add(b.caseId, "step", b.top, { block: "decomposition" });
    await expect(add(b.caseId, "case", stepB, { nodeId: a.caseId })).rejects.toThrow(/each rest on the other/);
  });

  it("answers a defeater with that case's conclusion", async () => {
    const { caseId, top } = await seedCase();
    const other = await seedCase("The weight store's access controls");
    const doubt = await seedClaim("A model with shell access could read the weight store.");
    const defeater = await add(caseId, "defeater", top, { nodeId: doubt });
    await add(caseId, "case", defeater, { nodeId: other.caseId });
    await setDefeaterStanding({ caseId, elementId: defeater, standing: "answered", reason: "The weight store's own case shows it out of reach." });
  });
});

describe("a model element", () => {
  it("names a model and a regime, and shows the model's judgment in a regime of the same words", async () => {
    const { caseId, top } = await seedCase();
    const model = await seedModel();
    const claim = await seedClaim("Another ordinary claim.");
    await expect(add(caseId, "model", top, { nodeId: model })).rejects.toThrow(/relied on in a regime/);
    await expect(add(caseId, "model", top, { nodeId: claim, regime: "x" })).rejects.toThrow(/not a model/);
    await expect(add(caseId, "claim", (await add(caseId, "step", top, { block: "decomposition" })), { nodeId: model })).rejects.toThrow(/present it as a model element/);
    const id = await add(caseId, "model", top, { nodeId: model, regime: "A single model acting alone  in a research cluster" });

    let element = (await getCaseDetail(caseId)).elements.find((e) => e.id === id)!;
    expect(element).toMatchObject({ type: "model", regime: "A single model acting alone  in a research cluster" });
    expect(element.node!.judgment).toBeNull();

    await recordModelAssessment({
      claimId: model,
      fidelity: "incomplete",
      gaps: "The description is not written yet.",
      coherence: "coherent",
      coherenceBasis: "dbtest",
      regimes: [
        { regime: "a single model acting alone in a research cluster", adequacy: "useful_approximation", basis: "It leaves out insiders." },
        { regime: "Several models coordinating", adequacy: "untested", basis: "Nobody has looked." },
      ],
      reasoningTrace: "dbtest",
    });
    const detail = await getCaseDetail(caseId);
    element = detail.elements.find((e) => e.id === id)!;
    expect(element.node!.judgment).toMatchObject({ fidelity: "incomplete", regime: { adequacy: "useful_approximation", basis: "It leaves out insiders." } });
    // Nothing about a model element counts against the case by itself.
    expect(detail.counts_against.filter((c) => c.element === id)).toEqual([]);

    // The export carries the regime and the model's judgment there, and reads back.
    const exported = await exportCase(caseId);
    expect(exported!.format).toBe("minerval-cae/2");
    const wire = JSON.parse(JSON.stringify(exported));
    expect(readCaseExport(wire).export.elements.find((e) => e.id === id)).toMatchObject({ regime: "A single model acting alone  in a research cluster" });
  });
});

describe("one case succeeding another", () => {
  it("is recorded by the later case with what changed, read from both, and taken back", async () => {
    const earlier = await seedCase("Model M-2");
    const later = await seedCase("Model M-3");
    await expect(setCaseSuccession({ caseId: later.caseId, earlierCaseId: earlier.caseId, note: " ", createdBy: BY })).rejects.toThrow(/what changed/);
    await expect(setCaseSuccession({ caseId: later.caseId, earlierCaseId: earlier.conclusion, note: "x", createdBy: BY })).rejects.toThrow(/not a safety case/);
    await setCaseSuccession({ caseId: later.caseId, earlierCaseId: earlier.caseId, note: "A later model, M-3, in the same deployment.", createdBy: BY });
    await setCaseSuccession({ caseId: later.caseId, earlierCaseId: earlier.caseId, note: "A later model, M-3, same deployment and standard.", createdBy: BY });

    const after = await getCaseDetail(later.caseId);
    expect(after.succeeds).toEqual([expect.objectContaining({ case_id: earlier.caseId, note: "A later model, M-3, same deployment and standard." })]);
    expect(after.succeeded_by).toEqual([]);
    expect((await getCaseDetail(earlier.caseId)).succeeded_by).toEqual([expect.objectContaining({ case_id: later.caseId })]);
    // No edge follows: a case does not present the case it succeeds.
    const edge = await rawQuery(`SELECT 1 FROM claim_relationships WHERE parent_claim_id = $1 AND child_claim_id = $2`, [later.caseId, earlier.caseId]);
    expect(edge).toEqual([]);

    await expect(setCaseSuccession({ caseId: earlier.caseId, earlierCaseId: later.caseId, note: "x", createdBy: BY })).rejects.toThrow(/already succeeds/);
    await removeCaseSuccession({ caseId: later.caseId, earlierCaseId: earlier.caseId });
    expect((await getCaseDetail(later.caseId)).succeeds).toEqual([]);
    await expect(removeCaseSuccession({ caseId: later.caseId, earlierCaseId: earlier.caseId })).rejects.toThrow(/records no succession/);
  });
});
