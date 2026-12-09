/**
 * Models (#488) and artifacts of no recurring kind (#1324) against a real
 * database: minted with only their specification, written and kept by their
 * Steward's tools, and judged; a proposer's material reaches the Steward as a
 * message. The Matcher is the only thing faked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({ matchTo: null as string | null, calls: [] as Array<Record<string, unknown>> }));

vi.mock("../../src/llm/agents/matcher.js", () => ({
  matchClaim: vi.fn(async (input: Record<string, unknown>) => {
    fake.calls.push(input);
    return fake.matchTo
      ? { outcome: "match", is_match: true, matched_claim_id: fake.matchTo, reasoning: "same model", alternative_matches: [] }
      : { outcome: "new", is_match: false, matched_claim_id: null, new_canonical_form: null, alternative_matches: [], curator_review: null };
  }),
}));
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));
vi.mock("../../src/workers/url-extraction.js", () => ({ requestNearMissCuration: vi.fn(async () => 0) }));

import { rawQuery } from "../../src/db/client.js";
import { mintArtifact, sendProposalMaterial } from "../../src/services/artifact-mint.js";
import { getDocument, getOtherDetail, recordOtherAssessment, writeArtifactDocument } from "../../src/services/artifact-document-service.js";
import {
  getModelDetail,
  recordModelAssessment,
  restateModelSpec,
  setModelRelation,
  writeModelComponent,
} from "../../src/services/model-service.js";
import { executeArtifactProposalTool } from "../../src/llm/tools/artifact-proposal-tools.js";
import { executeDocumentArtifactTool } from "../../src/llm/tools/document-artifact-tools.js";
import { seedClaim } from "./helpers.js";

beforeEach(() => {
  fake.matchTo = null;
  fake.calls = [];
});

async function mintModel(): Promise<string> {
  const { id } = await mintArtifact({
    title: "The SIR model of epidemic spread",
    statement: "The susceptible–infectious–recovered model of an epidemic's course in a closed population.",
    proposed: {
      subtype: "model",
      parts: { phenomenon: "The rise, peak and end of an epidemic of an immunizing infection.", orientation: "descriptive" },
    },
    createdBy: "test",
    pipelineEpoch: "test",
  });
  return id;
}

async function inbox(id: string): Promise<Array<{ trigger: string; sender_kind: string; body: string }>> {
  return rawQuery(`SELECT trigger, sender_kind, body FROM node_messages WHERE node_id = $1 ORDER BY created_at`, [id]);
}

async function drawsOn(id: string): Promise<string[]> {
  const rows = await rawQuery<{ child: string }>(
    `SELECT child_claim_id::text AS child FROM claim_relationships WHERE parent_claim_id = $1 AND relation_type = 'draws_on' ORDER BY 1`,
    [id]
  );
  return rows.map((r) => r.child);
}

describe("a model", () => {
  it("is minted with its specification and no description; material sent with it is a message to its Steward", async () => {
    const gear = await seedClaim("mass action");
    const model = await mintModel();
    expect(await getDocument(model)).toBeNull();
    await sendProposalMaterial({
      artifactId: model,
      proposed: { subtype: "model", material: { body: `New infections follow mass action.\n\n{{node ${gear}}}` } },
      specification: "The SIR model",
      trigger: "contribution_accepted",
      sender: { kind: "contribution_reviewer", ref: "c-1" },
      minted: true,
    });
    expect(await getDocument(model)).toBeNull();
    expect(await drawsOn(model)).toEqual([]);
    const [msg] = await inbox(model);
    expect(msg).toMatchObject({ trigger: "contribution_accepted", sender_kind: "contribution_reviewer" });
    expect(msg!.body).toContain("New infections follow mass action.");
  });

  it("keeps components, relations and a document, and judges no model faithful before its description is written", async () => {
    const mech = await seedClaim("mechanism");
    const assumption = await seedClaim("assumption");
    const model = await mintModel();

    await writeModelComponent({ modelId: model, nodeId: mech, role: "mechanism", statement: "The force of infection.", createdBy: "artifact_steward" });
    await writeModelComponent({ modelId: model, nodeId: assumption, role: "assumption", statement: "Homogeneous mixing.", createdBy: "artifact_steward" });
    expect(await drawsOn(model)).toEqual([mech, assumption].sort());

    // An artifact is not a gear.
    await expect(
      writeModelComponent({ modelId: model, nodeId: model, role: "mechanism", statement: "itself", createdBy: "artifact_steward" })
    ).rejects.toThrow(/not a component of itself/);

    await expect(
      recordModelAssessment({
        claimId: model, fidelity: "faithful", coherence: "coherent", coherenceBasis: "fits",
        regimes: [{ regime: "early growth", adequacy: "reliable", basis: "fits case counts" }], reasoningTrace: "read it",
      })
    ).rejects.toThrow(/no description/);

    const { revision } = await writeArtifactDocument({
      claimId: model,
      body: `The model rests on [claim:${mech}].`,
      createdBy: "artifact_steward",
    });
    expect(revision).toBe(1);

    // A headline adequacy that no regime carries is refused; superseded needs a comparison.
    await expect(
      recordModelAssessment({
        claimId: model, fidelity: "faithful", coherence: "coherent", coherenceBasis: "fits",
        regimes: [{ regime: "early growth", adequacy: "reliable", basis: "fits" }], headline: "poor", reasoningTrace: "read it",
      })
    ).rejects.toThrow(/no regime here has it/);
    await expect(
      recordModelAssessment({
        claimId: model, fidelity: "faithful", coherence: "coherent", coherenceBasis: "fits",
        regimes: [], headline: "superseded", reasoningTrace: "read it",
      })
    ).rejects.toThrow(/what superseded it/);

    await recordModelAssessment({
      claimId: model, fidelity: "faithful", coherence: "strained", coherenceBasis: "mixing is unstated",
      regimes: [
        { regime: "early growth", adequacy: "reliable", basis: "fits case counts" },
        { regime: "final size", adequacy: "poor", basis: "overstates it" },
      ],
      headline: "reliable", summary: "Useful early.", reasoningTrace: "read it",
    });

    const rival = await mintModel();
    await setModelRelation({ modelId: model, otherModelId: rival, relation: "rival", note: "network contacts", createdBy: "artifact_steward" });
    // Recorded from the other side, a rivalry is the same row.
    await setModelRelation({ modelId: rival, otherModelId: model, relation: "rival", note: "again", createdBy: "artifact_steward" });
    const n = await rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM model_relations WHERE model_id IN ($1, $2)`,
      [model, rival]
    );
    expect(n[0]!.n).toBe(1);

    const detail = await getModelDetail(model);
    expect(detail.spec).toMatchObject({ orientation: "descriptive" });
    expect(detail.document).toMatchObject({ revision: 1 });
    expect(detail.components.map((c) => c.role)).toEqual(["mechanism", "assumption"]);
    expect(detail).toMatchObject({ fidelity: "faithful", coherence: "strained", headline: "reliable" });
    expect(detail.assessment?.regimes).toHaveLength(2);
    expect(detail.relations).toHaveLength(1);
    expect((await getModelDetail(rival)).relations[0]).toMatchObject({ relation: "rival", other: { id: model } });
  });

  it("keeps its orientation: another orientation is another model", async () => {
    const model = await mintModel();
    await expect(
      restateModelSpec({
        claimId: model,
        spec: { phenomenon: "The same", orientation: "prescriptive" },
        createdBy: "artifact_steward",
      })
    ).rejects.toThrow(/two models/);
  });

  it("is kept through its Steward's tools, which answer with refusals it can act on", async () => {
    const model = await mintModel();
    const gear = await seedClaim("gear");
    const ok = JSON.parse(
      (await executeDocumentArtifactTool(
        "write_model_component",
        { node_id: gear, role: "prediction", statement: "It peaks at 1/R0." },
        { claimId: model, subtype: "model" }
      ))!
    );
    expect(ok.success).toBe(true);
    const refused = JSON.parse(
      (await executeDocumentArtifactTool(
        "write_artifact_document",
        { body: `{{node ${model}}}`, reasoning: "embed itself" },
        { claimId: model, subtype: "model" }
      ))!
    );
    expect(refused).toMatchObject({ success: false });
    expect(refused.message).toMatch(/does not embed its own artifact/);
    // A tool another kind of artifact keeps is not this one's.
    expect(await executeDocumentArtifactTool("restate_artifact_spec", { reasoning: "x" }, { claimId: model, subtype: "model" })).toBeNull();
  });
});

describe("an artifact of no recurring kind", () => {
  it("is judged on its document, and with no document only as ill-specified", async () => {
    const { id } = await mintArtifact({
      title: "A timeline of the 1918 pandemic's waves",
      statement: "A timeline of the three waves, for a reader who wants to see when each began.",
      proposed: { subtype: "other" },
      createdBy: "test",
      pipelineEpoch: "test",
    });
    await expect(recordOtherAssessment({ claimId: id, fidelity: "faithful", reasoningTrace: "nothing to read" })).rejects.toThrow(
      /no document/
    );
    await recordOtherAssessment({ claimId: id, fidelity: "ill_specified", reasoningTrace: "nothing written" });
    const node = await seedClaim("autumn wave");
    await writeArtifactDocument({ claimId: id, body: `## Autumn 1918\n\n{{node ${node}}}`, createdBy: "artifact_steward" });
    await recordOtherAssessment({ claimId: id, fidelity: "incomplete", gaps: "the third wave", reasoningTrace: "read it" });
    const detail = await getOtherDetail(id);
    expect(detail).toMatchObject({ fidelity: "incomplete", spec: { subtype: "other" }, document: { revision: 1 } });
    expect(detail.nodes.map((n) => n.id)).toEqual([node]);
  });
});

describe("propose_artifact for the graph's own agents", () => {
  it("asks the Matcher first and mints only when it finds nothing", async () => {
    const out = JSON.parse(
      (await executeArtifactProposalTool(
        "propose_artifact",
        {
          subtype: "model",
          specification: "The SEIR model of epidemic spread, as held in mathematical epidemiology.",
          parts: { phenomenon: "Epidemics of infections with a latent period.", orientation: "descriptive" },
          material: "Adds an exposed compartment.",
          reasoning: "The SIR model's Steward needs its refinement in the graph.",
        },
        { role: "artifact_steward" }
      ))!
    );
    expect(out).toMatchObject({ success: true, outcome: "created" });
    expect(fake.calls[0]).toMatchObject({ kind: "artifact", artifact: { subtype: "model" } });
    const [row] = await rawQuery<{ created_by: string; subtype: string }>(
      `SELECT c.created_by, s.subtype FROM claims c JOIN artifact_specs s ON s.claim_id = c.id WHERE c.id = $1`,
      [out.artifact_id]
    );
    expect(row).toMatchObject({ created_by: "artifact_steward", subtype: "model" });
    expect(await getDocument(out.artifact_id)).toBeNull();
    const [msg] = await inbox(out.artifact_id);
    expect(msg).toMatchObject({ trigger: "steward_note", sender_kind: "steward" });
    expect(msg!.body).toContain("Adds an exposed compartment.");

    fake.matchTo = out.artifact_id;
    const again = JSON.parse(
      (await executeArtifactProposalTool(
        "propose_artifact",
        { subtype: "model", specification: "SEIR", reasoning: "again" },
        { role: "curator" }
      ))!
    );
    expect(again).toMatchObject({ success: true, outcome: "match", artifact_id: out.artifact_id });
  });

  it("refuses material for a kind that keeps no document", async () => {
    const out = JSON.parse(
      (await executeArtifactProposalTool(
        "propose_artifact",
        { subtype: "list", specification: "Every trial of X", material: "body", reasoning: "r" },
        { role: "claim_steward" }
      ))!
    );
    expect(out.success).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });
});
