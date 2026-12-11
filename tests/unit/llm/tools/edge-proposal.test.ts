import { describe, it, expect, vi, beforeEach } from "vitest";

// What the Steward that receives a proposed edge is told to do with it,
// in the tools its role has (#1402): an artifact presents a node and takes
// no edge of the proposed relation, so it is told how it presents one and
// where it says how the node bears.

const { kinds, subtypes } = vi.hoisted(() => ({
  kinds: new Map<string, string>(),
  subtypes: new Map<string, string>(),
}));

vi.mock("../../../../src/db/client.js", () => ({
  rawQuery: vi.fn(async (_sql: string, params: string[]) => {
    const kind = kinds.get(params[0]!);
    return kind ? [{ kind }] : [];
  }),
}));
vi.mock("../../../../src/services/safety-case-service.js", () => ({
  artifactSubtypeOf: vi.fn(async (id: string) => subtypes.get(id) ?? null),
}));

import { adoptionInstruction } from "../../../../src/llm/tools/edge-proposal.js";

const PARENT = "11111111-1111-1111-1111-111111111111";
const CHILD = "22222222-2222-2222-2222-222222222222";

describe("adoptionInstruction", () => {
  beforeEach(() => {
    kinds.clear();
    subtypes.clear();
  });

  it("names the edge tool for a claim", async () => {
    kinds.set(PARENT, "claim");
    const a = await adoptionInstruction(PARENT, CHILD, "contradicts");
    expect(a).toMatchObject({ presents: false, noun: "claim" });
    expect(a.instruction).toMatch(/add_relationship_edge/);
  });

  it("names a question's own tools", async () => {
    const a = await adoptionInstruction(PARENT, CHILD, "answers", { kind: "question" });
    expect(a.instruction).toMatch(/add_answer \(answer_id 2222/);
    expect((await adoptionInstruction(PARENT, CHILD, "part_of", { kind: "question" })).instruction).toMatch(/add_subquestion/);
  });

  it("tells a model's Steward to embed the node and say how it bears, never add_relationship_edge", async () => {
    kinds.set(PARENT, "artifact");
    subtypes.set(PARENT, "model");
    const a = await adoptionInstruction(PARENT, CHILD, "contradicts");
    expect(a).toMatchObject({ presents: true, noun: "model" });
    expect(a.instruction).toMatch(/write_artifact_document/);
    expect(a.instruction).toContain(`{{node ${CHILD}}}`);
    expect(a.instruction).toMatch(/no edge records "contradicts"/);
    expect(a.instruction).toMatch(/update_model_assessment/);
    expect(a.instruction).not.toMatch(/add_relationship_edge/);
  });

  it("names the entry tool for a list or a timeline, and the element tool for a safety case", async () => {
    kinds.set(PARENT, "artifact");
    subtypes.set(PARENT, "timeline");
    expect((await adoptionInstruction(PARENT, CHILD, "supports")).instruction).toMatch(/write_timeline_entry/);
    subtypes.set(PARENT, "list");
    expect((await adoptionInstruction(PARENT, CHILD, "supports")).instruction).toMatch(/write_list_entry/);
    subtypes.set(PARENT, "safety_case");
    const c = await adoptionInstruction(PARENT, CHILD, "contradicts");
    expect(c.noun).toBe("safety case");
    expect(c.instruction).toMatch(/write_case_element/);
  });

  it("treats an artifact of another kind as a document", async () => {
    kinds.set(PARENT, "artifact");
    subtypes.set(PARENT, "other");
    const a = await adoptionInstruction(PARENT, CHILD, "supports");
    expect(a.noun).toBe("artifact");
    expect(a.instruction).toMatch(/write_artifact_document/);
  });
});
