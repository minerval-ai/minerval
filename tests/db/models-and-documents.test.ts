/**
 * Models (#488) and artifacts of other kinds (#1324) against a real
 * database: minted with only their title (§II.6), written and kept by their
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
  setModelRelation,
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
    statement: "The SIR model of epidemic spread",
    proposed: { subtype: "model" },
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
  it("is minted with its title and no description; material sent with it is a message to its Steward", async () => {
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

  it("keeps its description, relations and judgment, and judges no model faithful before its description is written", async () => {
    const mech = await seedClaim("mechanism");
    const assumption = await seedClaim("assumption");
    const named = await seedClaim("named with a phrase");
    const model = await mintModel();

    await expect(
      recordModelAssessment({
        claimId: model, fidelity: "faithful", coherence: "coherent", coherenceBasis: "fits",
        regimes: [{ regime: "early growth", adequacy: "reliable", basis: "fits case counts" }], reasoningTrace: "read it",
      })
    ).rejects.toThrow(/no description/);

    const { revision } = await writeArtifactDocument({
      claimId: model,
      body: `New infections follow mass action, [claim:${mech}], in [[claim:${named}|a population that mixes evenly]]:\n\n{{node ${assumption}}}\n\n\`\`\`svg S, I and R\n<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n\`\`\``,
      createdBy: "artifact_steward",
    });
    expect(revision).toBe(1);
    expect(await drawsOn(model)).toEqual([mech, assumption, named].sort());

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
    // A model is identified by its title: its page has no specification.
    expect(detail).not.toHaveProperty("spec");
    expect(detail.document).toMatchObject({ revision: 1 });
    expect(detail.nodes.map((n) => n.id).sort()).toEqual([mech, assumption, named].sort());
    expect(detail).toMatchObject({ fidelity: "faithful", coherence: "strained", headline: "reliable" });
    expect(detail.assessment?.regimes).toHaveLength(2);
    expect(detail.relations).toHaveLength(1);
    expect((await getModelDetail(rival)).relations[0]).toMatchObject({ relation: "rival", other: { id: model } });
  });

  it("records building on another model once, from either side, and reads it from both (#1397)", async () => {
    const circuits = await mintModel();
    const superposition = await mintModel();
    const tell = { subtype: "model" as const };
    const recorded = JSON.parse(
      (await executeDocumentArtifactTool(
        "set_model_relation",
        { other_model_id: circuits, relation: "component_of", note: "it is the representational layer" },
        { claimId: superposition, ...tell }
      ))!
    );
    expect(recorded).toMatchObject({ success: true });
    expect(recorded.message).toMatch(/is a component of/);
    expect((await inbox(circuits)).some((m) => m.trigger === "steward_note" && /is a component of this model/.test(m.body))).toBe(true);

    // From the other side it is the same relation, already held.
    const again = JSON.parse(
      (await executeDocumentArtifactTool(
        "set_model_relation",
        { other_model_id: superposition, relation: "builds_on", note: "its features layer" },
        { claimId: circuits, ...tell }
      ))!
    );
    expect(again).toMatchObject({ success: true });
    expect(again.message).toMatch(/Already recorded/);
    const rows = await rawQuery<{ model_id: string; relation: string }>(
      `SELECT model_id::text, relation FROM model_relations WHERE model_id IN ($1, $2) OR other_model_id IN ($1, $2)`,
      [circuits, superposition]
    );
    expect(rows).toEqual([{ model_id: superposition, relation: "component_of" }]);

    expect((await getModelDetail(circuits)).relations[0]).toMatchObject({ relation: "builds_on", other: { id: superposition } });
    expect((await getModelDetail(superposition)).relations[0]).toMatchObject({ relation: "component_of", other: { id: circuits } });

    // Either Steward may take it back.
    const removed = JSON.parse(
      (await executeDocumentArtifactTool(
        "remove_model_relation",
        { other_model_id: superposition, reason: "read again, they are rivals" },
        { claimId: circuits, ...tell }
      ))!
    );
    expect(removed).toMatchObject({ success: true });
    expect((await getModelDetail(circuits)).relations).toHaveLength(0);
  });

  it("is kept through its Steward's tools, which answer with refusals it can act on", async () => {
    const model = await mintModel();
    const other = await mintModel();
    const ok = JSON.parse(
      (await executeDocumentArtifactTool(
        "write_artifact_document",
        { body: `It refines this one:\n\n{{node ${other}}}\n\nAnd names itself: [claim:${model}].`, reasoning: "embed artifacts" },
        { claimId: model, subtype: "model" }
      ))!
    );
    expect(ok).toMatchObject({ success: true });
    // Another artifact it presents is drawn on; itself is not.
    expect(await drawsOn(model)).toEqual([other]);
    const refused = JSON.parse(
      (await executeDocumentArtifactTool(
        "write_artifact_document",
        { body: `{{node 00000000-0000-4000-8000-000000000000}}`, reasoning: "a node the graph does not hold" },
        { claimId: model, subtype: "model" }
      ))!
    );
    expect(refused).toMatchObject({ success: false });
    expect(refused.message).toMatch(/does not hold as active/);
    // A model has no specification to restate: its Steward keeps its title.
    expect(await executeDocumentArtifactTool("restate_model_spec", { reasoning: "x" }, { claimId: model, subtype: "model" })).toBeNull();
    // A tool another kind of artifact keeps is not this one's.
    expect(await executeDocumentArtifactTool("update_artifact_assessment", { fidelity: "faithful" }, { claimId: model, subtype: "model" })).toBeNull();
  });
});

describe("an artifact of another kind", () => {
  it("is judged on its document, and with no document only as ill-specified", async () => {
    const { id } = await mintArtifact({
      title: "A timeline of the 1918 pandemic's waves",
      statement: "A timeline of the 1918 pandemic's waves",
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
    expect(detail).toMatchObject({ fidelity: "incomplete", document: { revision: 1 } });
    expect(detail.nodes.map((n) => n.id)).toEqual([node]);
  });
});

describe("a document cites its sources (§II.6)", () => {
  it("takes a source the graph holds and refuses one it does not", async () => {
    const { id } = await mintArtifact({
      title: "The SIR model of an epidemic",
      statement: "The SIR model of an epidemic",
      proposed: { subtype: "model" },
      createdBy: "test",
      pipelineEpoch: "test",
    });
    const [src] = await rawQuery<{ id: string }>(
      `INSERT INTO sources (url, title, source_type) VALUES ('https://example.org/kermack-1927', 'A contribution to the mathematical theory of epidemics', 'journal_article') RETURNING id`
    );
    const { revision } = await writeArtifactDocument({
      claimId: id,
      body: `The model splits a population into three compartments, as [[source:${src!.id}|Kermack and McKendrick]] first set it out.`,
      createdBy: "artifact_steward",
    });
    expect(revision).toBe(1);
    await expect(
      writeArtifactDocument({
        claimId: id,
        body: `The model splits a population [[source:00000000-0000-4000-8000-00000000abcd|somewhere]].`,
        createdBy: "artifact_steward",
      })
    ).rejects.toThrow(/holds no source 00000000-0000-4000-8000-00000000abcd/);
    expect((await getDocument(id))?.revision).toBe(1);
  });
});

describe("propose_artifact for the graph's own agents", () => {
  it("asks the Matcher first and mints only when it finds nothing", async () => {
    const out = JSON.parse(
      (await executeArtifactProposalTool(
        "propose_artifact",
        {
          subtype: "model",
          specification: "The SEIR model of epidemic spread",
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
    // Its record's words are its title: there is no specification beside it.
    const [spec] = await rawQuery<{ statement: string; phenomenon: string | null }>(
      `SELECT statement, phenomenon FROM artifact_specs WHERE claim_id = $1`,
      [out.artifact_id]
    );
    expect(spec).toEqual({ statement: out.title, phenomenon: null });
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

  it("refuses parts for a model: it is proposed by its title, and an account goes as material", async () => {
    const out = JSON.parse(
      (await executeArtifactProposalTool(
        "propose_artifact",
        {
          subtype: "model",
          specification: "The SEIR model of epidemic spread",
          parts: { phenomenon: "Epidemics of infections with a latent period.", orientation: "descriptive" },
          reasoning: "r",
        },
        { role: "claim_steward" }
      ))!
    );
    expect(out.success).toBe(false);
    expect(out.message).toMatch(/title alone/);
    expect(fake.calls).toHaveLength(0);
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
