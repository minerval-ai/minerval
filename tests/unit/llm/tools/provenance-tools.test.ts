import { describe, it, expect, vi, beforeEach } from "vitest";

// The Provenance skill's executors (#286) over a mocked service: each takes
// the claim from the run's context, stamps the writer from the role, turns
// a SourceMapError into a structured refusal, and never throws.
// record_source_interest (§IV.1) is the same over the interest service.

const mocks = vi.hoisted(() => ({
  getClaimSourceMap: vi.fn(),
  listInstancesForMapping: vi.fn(),
  listDetachedInstances: vi.fn(),
  readSourceContent: vi.fn(),
  recordInstanceReading: vi.fn(),
  recordProvenanceEdge: vi.fn(),
  recordProvenanceRoot: vi.fn(),
  recordSourceRelationship: vi.fn(),
  writeSourceMap: vi.fn(),
}));
const story = vi.hoisted(() => ({ getProvenanceStory: vi.fn() }));
const facts = vi.hoisted(() => ({ getSourceFacts: vi.fn() }));
const interest = vi.hoisted(() => ({ recordSourceInterest: vi.fn() }));
const exams = vi.hoisted(() => ({
  listExaminations: vi.fn(),
  getExaminationOutline: vi.fn(),
  recordCoverage: vi.fn(),
  recordFinding: vi.fn(),
  citeFindings: vi.fn(),
  noteFinding: vi.fn(),
}));

vi.mock("../../../../src/services/source-map-service.js", () => {
  class SourceMapError extends Error {}
  return { SourceMapError, ...mocks };
});
vi.mock("../../../../src/services/provenance-story-service.js", () => story);
vi.mock("../../../../src/services/source-facts-service.js", () => facts);
vi.mock("../../../../src/services/source-interest-service.js", () => {
  class SourceInterestError extends Error {}
  return { SourceInterestError, ...interest };
});
vi.mock("../../../../src/services/examination-service.js", () => {
  class ExaminationError extends Error {}
  return { ExaminationError, ...exams };
});
vi.mock("../../../../src/db/client.js", () => ({ getDb: vi.fn(), rawQuery: vi.fn() }));

import { SourceMapError } from "../../../../src/services/source-map-service.js";
import { ExaminationError } from "../../../../src/services/examination-service.js";
import { SourceInterestError } from "../../../../src/services/source-interest-service.js";
import {
  PROVENANCE_TOOL_NAMES,
  executeCiteFindings,
  executeExaminationOutline,
  executeNoteFinding,
  executeRecordCoverage,
  executeRecordFinding,
  executeGetMap,
  executeReadSource,
  executeRecordEdge,
  executeRecordReading,
  executeRecordRoot,
  executeRecordSourceInterest,
  executeRecordSourceRelationship,
  executeWriteMap,
  registerProvenanceTools,
  writerFor,
} from "../../../../src/llm/tools/provenance-tools.js";
import { executeSkillTool } from "../../../../src/llm/tools/skill-tools.js";
import type { SkillToolContext } from "../../../../src/llm/tools/skill-tools.js";

const CLAIM = "aaaaaaaa-0000-4000-8000-000000000001";
const steward: SkillToolContext = {
  role: "claim-steward",
  claimId: CLAIM,
  run: { trigger: "structure_and_assess", context: "", model: "model-x" },
};

const EMPTY_STORY = { claim_id: CLAIM, nodes: [], counts: { sources: 0, origins: 0, untraced: 0, derived: 0, underlying: 0 } };

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listDetachedInstances.mockResolvedValue([]);
  story.getProvenanceStory.mockReset().mockResolvedValue(EMPTY_STORY);
  facts.getSourceFacts.mockReset().mockResolvedValue(null);
  interest.recordSourceInterest.mockReset();
  for (const fn of Object.values(exams)) fn.mockReset();
  exams.listExaminations.mockResolvedValue([]);
});

describe("registration", () => {
  it("registers every tool the skill declares, under the names in tools.json", async () => {
    const names: string[] = [];
    registerProvenanceTools((name) => names.push(name));
    expect(names).toEqual(PROVENANCE_TOOL_NAMES);
    // The real registry refuses an undeclared name and runs a declared one.
    expect(JSON.parse(await executeSkillTool("provenance_nope", {}, steward)).success).toBe(false);
    mocks.readSourceContent.mockResolvedValue({
      source: { id: "s1" }, origin: "stored", total_chars: 1, offset: 0, content: "x", truncated: false,
    });
    expect(JSON.parse(await executeSkillTool("provenance_read_source", { source_id: "s1" }, steward)).success).toBe(true);
  });

  it("stamps the writer from the role, in the graph's own spelling", () => {
    expect(writerFor(steward)).toBe("claim_steward");
    expect(writerFor({ role: "audit-agent" })).toBe("audit_agent");
  });
});

describe("provenance_get_map", () => {
  it("orders instances by the Steward's ranks and lists detached ones apart", async () => {
    const inst = (id: string, rank: number | null) => ({
      instance_id: id,
      source: { id: `s-${id}`, title: id, url: null, source_type: "unknown", has_stored_text: false },
      source_date: null,
      display_rank: rank,
    });
    mocks.listInstancesForMapping.mockResolvedValue([inst("a", null), inst("b", 2), inst("c", 1)]);
    mocks.listDetachedInstances.mockResolvedValue([
      { instance_id: "d", source: { id: "s-d", title: "D", url: null }, stance: "affirms",
        detached_at: "2026-01-01T00:00:00.000Z", detached_reason: "passing mention", detached_by: "claim_steward" },
    ]);
    mocks.getClaimSourceMap.mockResolvedValue({ map: null, readings: {}, edges: [], source_relationships: [] });
    const out = JSON.parse(await executeGetMap({}, steward));
    expect(out.instances.map((i: { instance_id: string }) => i.instance_id)).toEqual(["c", "b", "a"]);
    expect(out.instances[0]).not.toHaveProperty("id");
    expect(out.detached_instances).toEqual([expect.objectContaining({ instance_id: "d", detached_reason: "passing mention" })]);
  });

  it("joins the instances with their readings and edges and takes the claim from the run", async () => {
    mocks.listInstancesForMapping.mockResolvedValue([
      { instance_id: "i1", source: { id: "s1", title: "A", url: null, source_type: "unknown", has_stored_text: true } },
      { instance_id: "i2", source: { id: "s2", title: "B", url: null, source_type: "unknown", has_stored_text: false } },
    ]);
    mocks.getClaimSourceMap.mockResolvedValue({
      map: { summary: "x", material: false },
      readings: { i1: { support: "supports" } },
      edges: [
        { id: "e1", from_instance_id: "i2", to_source: { id: "s1", title: "A", url: null }, to_instance_id: "i1",
          relation_type: "derives_from", fidelity: "faithful", evidence: "p", reasoning: "r", confidence: 0.7, target_read: true },
      ],
      source_relationships: [],
    });
    const out = JSON.parse(await executeGetMap({}, steward));
    expect(mocks.listInstancesForMapping).toHaveBeenCalledWith(CLAIM);
    expect(out.success).toBe(true);
    expect(out.claim_id).toBe(CLAIM);
    expect(out.source_map).toEqual({ summary: "x", material: false });
    expect(out.instances[0].reading).toEqual({ support: "supports" });
    expect(out.instances[0].draws_on).toEqual([]);
    expect(out.instances[1].reading).toBeNull();
    expect(out.instances[1].draws_on[0]).toMatchObject({ edge_id: "e1", relation_type: "derives_from" });
    expect(out.note).toMatch(/Nothing here is a score/);
    expect(out.top_of_story).toEqual([]);
  });

  it("lists the top of the story: sources with nothing upstream, and underlying ones", async () => {
    mocks.listInstancesForMapping.mockResolvedValue([]);
    mocks.getClaimSourceMap.mockResolvedValue({ map: null, readings: {}, edges: [], source_relationships: [] });
    const node = (id: string, standing: string, extra: Record<string, unknown> = {}) => ({
      source: { id, title: id.toUpperCase(), url: null, source_type: "unknown" },
      standing, basis: standing === "derived" ? "upstream" : "none", root: null, underlying: false,
      downstream_total: 0, ...extra,
    });
    story.getProvenanceStory.mockResolvedValue({
      ...EMPTY_STORY,
      nodes: [
        node("s1", "origin", { basis: "steward", root: { basis: "first record" }, downstream_total: 3 }),
        node("s2", "untraced"),
        node("s3", "derived"),
        node("s4", "derived", { underlying: true }),
      ],
    });
    const out = JSON.parse(await executeGetMap({}, steward));
    expect(story.getProvenanceStory).toHaveBeenCalledWith(CLAIM);
    expect(out.top_of_story.map((n: { source: { id: string } }) => n.source.id)).toEqual(["s1", "s2", "s4"]);
    expect(out.top_of_story[0]).toEqual({
      source: { id: "s1", title: "S1", source_type: "unknown" },
      standing: "origin", basis: "steward", root_basis: "first record", underlying: false, downstream_total: 3,
    });
  });

  it("needs a claim_id outside a claim-scoped run", async () => {
    const out = JSON.parse(await executeGetMap({}, { role: "audit-agent" }));
    expect(out).toEqual({ success: false, message: expect.stringMatching(/claim_id is required/) });
    mocks.listInstancesForMapping.mockResolvedValue([]);
    mocks.getClaimSourceMap.mockResolvedValue({ map: null, readings: {}, edges: [], source_relationships: [] });
    const ok = JSON.parse(await executeGetMap({ claim_id: CLAIM }, { role: "audit-agent" }));
    expect(ok.success).toBe(true);
  });
});

describe("provenance_read_source", () => {
  it("passes the window through and says how to continue", async () => {
    mocks.readSourceContent.mockResolvedValue({
      source: { id: "s1" }, origin: "stored", total_chars: 100, offset: 0, content: "x".repeat(40), truncated: true,
    });
    const out = JSON.parse(await executeReadSource({ source_id: "s1", offset: 0, max_chars: 40 }, steward));
    expect(mocks.readSourceContent).toHaveBeenCalledWith({ sourceId: "s1", url: undefined, offset: 0, maxChars: 40 });
    expect(out.success).toBe(true);
    expect(out.note).toMatch(/offset 40/);
    const refused = JSON.parse(await executeReadSource({}, steward));
    expect(refused.success).toBe(false);
  });

  it("adds what is known about the document, corrections included, to the first window only", async () => {
    mocks.readSourceContent.mockResolvedValue({
      source: { id: "s1" }, origin: "stored", total_chars: 100, offset: 0, content: "x", truncated: true,
    });
    facts.getSourceFacts.mockResolvedValue({
      source: { authors: ["J"], publisher: "P", published_date: "2022", doi: "10.1/x", archived_url: null },
      events: [{ kind: "correction", occurred_at: "2026-08-12T00:00:00.000Z", notice_url: "https://doi.org/10.1/n", note: "Table 3", detected_at: "x", detected_by: "crossref_poll" }],
      versions: [], copies: [], copy_of: [], interests: [],
    });
    const out = JSON.parse(await executeReadSource({ source_id: "s1" }, steward));
    expect(out.facts).toMatchObject({
      authors: ["J"], doi: "10.1/x",
      events: [{ kind: "correction", occurred_at: "2026-08-12T00:00:00.000Z", notice_url: "https://doi.org/10.1/n", note: "Table 3" }],
    });
    // No interest recorded, so the facts carry no empty list to read past.
    expect(out.facts).not.toHaveProperty("interests");
    const stake = { party: "Acme Labs", stake: "Acme makes the system the card describes.", claim_id: null, recorded_at: "2026-11-01T00:00:00.000Z" };
    facts.getSourceFacts.mockResolvedValue({
      source: { authors: [], publisher: "Acme Labs", published_date: null, doi: null, archived_url: null },
      events: [], versions: [], copies: [], copy_of: [], interests: [stake],
    });
    const withStake = JSON.parse(await executeReadSource({ source_id: "s1" }, steward));
    expect(withStake.facts.interests).toEqual([stake]);
    mocks.readSourceContent.mockResolvedValue({
      source: { id: "s1" }, origin: "stored", total_chars: 100, offset: 50, content: "x", truncated: true,
    });
    facts.getSourceFacts.mockClear();
    const later = JSON.parse(await executeReadSource({ source_id: "s1", offset: 50 }, steward));
    expect(later.facts).toBeUndefined();
    expect(facts.getSourceFacts).not.toHaveBeenCalled();
  });

  it("adds them to the read that fetched the document, whatever window it asked for", async () => {
    // The fetch is when the facts are looked up, and a notice recorded then
    // is not sent to the reading Steward's own node: it has to be here.
    mocks.readSourceContent.mockResolvedValue({
      source: { id: "s1" }, origin: "fetched", total_chars: 100, offset: 50, content: "x", truncated: true,
    });
    facts.getSourceFacts.mockResolvedValue({
      source: { authors: [], publisher: null, published_date: null, doi: "10.1/x", archived_url: null },
      events: [{ kind: "retraction", occurred_at: null, notice_url: "https://doi.org/10.1/n", note: null, detected_at: "x", detected_by: "facts_fetch" }],
      versions: [], copies: [], copy_of: [], interests: [],
    });
    const out = JSON.parse(await executeReadSource({ source_id: "s1", offset: 50 }, steward));
    expect(out.facts.events).toEqual([{ kind: "retraction", occurred_at: null, notice_url: "https://doi.org/10.1/n", note: null }]);
  });

  it("turns a service refusal into a structured result rather than throwing", async () => {
    mocks.readSourceContent.mockRejectedValue(new SourceMapError("No source s9 exists."));
    const out = JSON.parse(await executeReadSource({ source_id: "s9" }, steward));
    expect(out).toEqual({ success: false, message: "No source s9 exists." });
  });
});

describe("the write tools", () => {
  it("record_reading stamps the claim, the model, and the writer, and explains the quote check", async () => {
    mocks.recordInstanceReading.mockResolvedValue({
      id: "r1", quote_check: "not_found", replaced: false, source_kind: "journal_article",
    });
    const out = JSON.parse(
      await executeRecordReading(
        {
          instance_id: "i1", support: "overstates", note: "n", worth_reading: true, worth_reading_reason: "why",
          source_read: true, source_kind: "journal_article",
        },
        steward
      )
    );
    expect(mocks.recordInstanceReading).toHaveBeenCalledWith({
      claimId: CLAIM,
      instanceId: "i1",
      support: "overstates",
      deployment: null,
      note: "n",
      worthReading: true,
      worthReadingReason: "why",
      sourceRead: true,
      sourceKind: "journal_article",
      model: "model-x",
      createdBy: "claim_steward",
    });
    expect(out.success).toBe(true);
    // The source's kind after the call is reported back to the agent.
    expect(out.source_kind).toBe("journal_article");
    expect(out.quote_check_note).toMatch(/NOT found/);
  });

  it("record_reading says when the quote was checked in another record of the same arXiv paper (#1047)", async () => {
    mocks.recordInstanceReading.mockResolvedValue({
      id: "r1", quote_check: "verbatim", replaced: false,
      quote_checked_in: { source_id: "s-pdf", url: "https://arxiv.org/pdf/2401.01234" },
    });
    const out = JSON.parse(await executeRecordReading({ instance_id: "i1", support: "supports" }, steward));
    expect(out.quote_check_note).toMatch(/another record of the same paper and version: source s-pdf \(https:\/\/arxiv\.org\/pdf\/2401\.01234\)/);
    expect(out.quote_check_note).toMatch(/is present in the stored text/);
  });

  it("record_edge forwards the target by id or URL and reports whether the upstream instance was linked", async () => {
    mocks.recordProvenanceEdge.mockResolvedValue({ id: "e1", to_source_id: "s2", to_instance_id: null, replaced: false });
    const out = JSON.parse(
      await executeRecordEdge(
        {
          from_instance_id: "i1",
          to_source_url: "https://x.example/study",
          to_source_title: "Study",
          to_source_kind: "official_statistics",
          relation_type: "derives_from",
          fidelity: "strengthened",
          evidence: "p",
          reasoning: "r",
          confidence: 0.9,
          target_read: false,
        },
        steward
      )
    );
    expect(mocks.recordProvenanceEdge).toHaveBeenCalledWith({
      claimId: CLAIM,
      fromInstanceId: "i1",
      toSourceId: null,
      toSourceUrl: "https://x.example/study",
      toSourceTitle: "Study",
      toSourceKind: "official_statistics",
      relationType: "derives_from",
      fidelity: "strengthened",
      evidence: "p",
      reasoning: "r",
      confidence: 0.9,
      targetRead: false,
      createdBy: "claim_steward",
    });
    expect(out.note).toMatch(/not recorded as asserting this claim itself/);
  });

  it("record_source_relationship and write_map forward their inputs; write_map insists on a boolean material", async () => {
    mocks.recordSourceRelationship.mockResolvedValue({ id: "sr1", parent_source_id: "a", child_source_id: "b", replaced: false });
    const rel = JSON.parse(
      await executeRecordSourceRelationship(
        { parent_source_id: "a", child_source_id: "b", relation_type: "shares_authorship", reasoning: "byline" },
        steward
      )
    );
    expect(rel.success).toBe(true);
    expect(mocks.recordSourceRelationship).toHaveBeenCalledWith(
      expect.objectContaining({ relationType: "shares_authorship", confidence: null, createdBy: "claim_steward" })
    );

    const noMaterial = JSON.parse(await executeWriteMap({ summary: "s" }, steward));
    expect(noMaterial.success).toBe(false);
    expect(noMaterial.message).toMatch(/material is required/);

    mocks.writeSourceMap.mockResolvedValue({ id: "m1", sources_considered: 2, sources_read: 1, edges_recorded: 1, replaced: true });
    const written = JSON.parse(await executeWriteMap({ summary: "s", material: false }, steward));
    expect(mocks.writeSourceMap).toHaveBeenCalledWith({
      claimId: CLAIM,
      summary: "s",
      material: false,
      model: "model-x",
      mappedBy: "claim_steward",
    });
    expect(written.note).toMatch(/immaterial/);
  });

  it("record_root stamps the claim and writer and says how the map will show it", async () => {
    mocks.recordProvenanceRoot.mockResolvedValue({ id: "o1", source_id: "s1", status: "origin", has_upstream: false, replaced: false });
    const out = JSON.parse(
      await executeRecordRoot({ source_id: " s1 ", status: "origin", basis: "the video of the meeting" }, steward)
    );
    expect(mocks.recordProvenanceRoot).toHaveBeenCalledWith({
      claimId: CLAIM, sourceId: "s1", status: "origin", basis: "the video of the meeting", createdBy: "claim_steward",
    });
    expect(out.success).toBe(true);
    expect(out.note).toMatch(/origins row/);

    mocks.recordProvenanceRoot.mockResolvedValue({ id: "o1", source_id: "s1", status: "untraced", has_upstream: true, replaced: true });
    const shadowed = JSON.parse(await executeRecordRoot({ source_id: "s1", status: "untraced", basis: "b" }, steward));
    expect(shadowed.note).toMatch(/has an upstream edge/);

    mocks.recordProvenanceRoot.mockRejectedValue(new SourceMapError("That source is not in this claim's map"));
    const refused = JSON.parse(await executeRecordRoot({ source_id: "s9", status: "origin", basis: "b" }, steward));
    expect(refused).toEqual({ success: false, message: "That source is not in this claim's map" });
  });

  it("refuses to write outside a claim-scoped run", async () => {
    for (const fn of [executeRecordReading, executeRecordEdge, executeRecordRoot, executeWriteMap]) {
      const out = JSON.parse(await fn({ material: true }, { role: "audit-agent" }));
      expect(out.success).toBe(false);
      expect(out.message).toMatch(/no claim is in scope/);
    }
  });
});

describe("record_source_interest (§IV.1)", () => {
  const SOURCE = "bbbbbbbb-0000-4000-8000-000000000002";
  const recorded = (claimId: string | null, supersedes = false) => ({
    id: "n1", source_id: SOURCE, claim_id: claimId, party: "Acme Labs",
    stake: "Acme makes the system the card describes.", recorded_at: "2026-11-01T00:00:00.000Z",
    supersedes_earlier: supersedes,
  });

  it("scopes a record to the run's claim, stamps the writer, and says where it is shown", async () => {
    interest.recordSourceInterest.mockResolvedValue(recorded(CLAIM));
    const out = JSON.parse(
      await executeRecordSourceInterest(
        { source_id: ` ${SOURCE} `, party: " Acme Labs ", stake: "Acme makes the system the card describes.", scope: "claim" },
        steward
      )
    );
    expect(interest.recordSourceInterest).toHaveBeenCalledWith({
      sourceId: SOURCE,
      claimId: CLAIM,
      party: "Acme Labs",
      stake: "Acme makes the system the card describes.",
      recordedBy: "claim_steward",
    });
    expect(out).toMatchObject({ success: true, id: "n1", source_id: SOURCE, claim_id: CLAIM, party: "Acme Labs", supersedes_earlier: false });
    expect(out.note).toMatch(/Recorded for this claim/);
    expect(out.note).toMatch(/still evidence/);
    expect(out.note).not.toMatch(/earlier record/);
  });

  it("records for the source as a whole with no claim, whatever claim the run serves", async () => {
    interest.recordSourceInterest.mockResolvedValue(recorded(null, true));
    const out = JSON.parse(
      await executeRecordSourceInterest(
        { source_id: SOURCE, party: "Acme Labs", stake: "s", scope: "source", claim_id: CLAIM },
        { role: "researcher", claimId: CLAIM }
      )
    );
    expect(interest.recordSourceInterest).toHaveBeenCalledWith(
      expect.objectContaining({ claimId: null, recordedBy: "researcher" })
    );
    expect(out.claim_id).toBeNull();
    expect(out.note).toMatch(/source as a whole/);
    expect(out.note).toMatch(/earlier record for the same source and scope is kept as history/);
  });

  it("refuses a missing or unknown scope, and scope 'claim' with no claim in reach, without writing", async () => {
    for (const scope of [undefined, "", "everything"]) {
      const out = JSON.parse(await executeRecordSourceInterest({ source_id: SOURCE, party: "p", stake: "s", scope }, steward));
      expect(out.success).toBe(false);
      expect(out.message).toMatch(/scope is required/);
    }
    const noClaim = JSON.parse(
      await executeRecordSourceInterest({ source_id: SOURCE, party: "p", stake: "s", scope: "claim" }, { role: "researcher" })
    );
    expect(noClaim.success).toBe(false);
    expect(noClaim.message).toMatch(/needs a claim/);
    expect(interest.recordSourceInterest).not.toHaveBeenCalled();
    // Outside a claim-scoped run a claim can be named, and a source-wide
    // record needs none.
    interest.recordSourceInterest.mockResolvedValue(recorded(CLAIM));
    await executeRecordSourceInterest({ source_id: SOURCE, party: "p", stake: "s", scope: "claim", claim_id: CLAIM }, { role: "researcher" });
    expect(interest.recordSourceInterest).toHaveBeenLastCalledWith(expect.objectContaining({ claimId: CLAIM }));
    interest.recordSourceInterest.mockResolvedValue(recorded(null));
    await executeRecordSourceInterest({ source_id: SOURCE, party: "p", stake: "s", scope: "source" }, { role: "researcher" });
    expect(interest.recordSourceInterest).toHaveBeenLastCalledWith(expect.objectContaining({ claimId: null }));
  });

  it("turns the service's refusal into a structured result, through the registry too", async () => {
    interest.recordSourceInterest.mockRejectedValue(new SourceInterestError("party is required."));
    const out = JSON.parse(await executeRecordSourceInterest({ source_id: SOURCE, stake: "s", scope: "source" }, steward));
    expect(out).toEqual({ success: false, message: "party is required." });
    const viaRegistry = JSON.parse(
      await executeSkillTool("record_source_interest", { source_id: SOURCE, stake: "s", scope: "source" }, steward)
    );
    expect(viaRegistry).toEqual({ success: false, message: "party is required." });
  });
});

describe("examinations (#507)", () => {
  const researcher: SkillToolContext = { role: "researcher", claimId: CLAIM, examinationId: "exam-1" };

  it("lists the examinations of the claim's documents in get_map, findings and notes included", async () => {
    mocks.listInstancesForMapping.mockResolvedValue([]);
    mocks.getClaimSourceMap.mockResolvedValue({ map: null, readings: {}, edges: [], source_relationships: [] });
    story.getProvenanceStory.mockResolvedValue({ ...EMPTY_STORY, nodes: [{ source: { id: "s1" } }] });
    exams.listExaminations.mockResolvedValue([
      {
        id: "exam-1", source_id: "s1", scope: "claim", claim: { id: "other", text: "Another claim" }, facets: ["data"],
        coverage: [{ segment_id: "g1", facet: "data" }, { segment_id: "g1", facet: "method" }, { segment_id: "g2", facet: "data" }],
        findings: [{ id: "f1", segment_label: "Table 3", facet: "data", statement: "s", evidence: "e", audit_notes: [{ note: "n" }] }],
      },
    ]);
    const out = JSON.parse(await executeGetMap({}, steward));
    expect(exams.listExaminations).toHaveBeenCalledWith(["s1"]);
    expect(out.examinations).toEqual([
      {
        examination_id: "exam-1", source_id: "s1", scope: "claim", commissioned_for: "Another claim", facets: ["data"],
        segments_covered: 2,
        findings: [{ finding_id: "f1", segment_label: "Table 3", facet: "data", statement: "s", evidence: "e", audit_notes: ["n"] }],
      },
    ]);
  });

  it("records only on the examination the run carries out", async () => {
    for (const fn of [executeExaminationOutline, executeRecordCoverage, executeRecordFinding]) {
      const out = JSON.parse(await fn({}, { role: "researcher", claimId: CLAIM }));
      expect(out.success).toBe(false);
      expect(out.message).toMatch(/not launched to examine a document/);
    }
    exams.getExaminationOutline.mockResolvedValue({ examination_id: "exam-1", source_id: "s1", facets: ["data"], segments: [], covered: [], findings: 0 });
    const outline = JSON.parse(await executeExaminationOutline({}, researcher));
    expect(exams.getExaminationOutline).toHaveBeenCalledWith("exam-1");
    expect(outline.note).toMatch(/no stored text yet/);

    exams.recordCoverage.mockResolvedValue({ recorded: 2, facet: "data" });
    expect(JSON.parse(await executeRecordCoverage({ segment_ids: ["g1", "g2"], facet: "data" }, researcher))).toEqual({
      success: true, recorded: 2, facet: "data",
    });
    expect(exams.recordCoverage).toHaveBeenCalledWith({ examinationId: "exam-1", segmentIds: ["g1", "g2"], facet: "data" });

    exams.recordFinding.mockResolvedValue({ id: "f1", covered: true });
    const finding = JSON.parse(
      await executeRecordFinding({ segment_id: "g1", facet: "data", statement: "s", evidence: "e" }, researcher)
    );
    expect(finding).toEqual({ success: true, finding_id: "f1" });
    expect(exams.recordFinding).toHaveBeenCalledWith(expect.objectContaining({ examinationId: "exam-1", createdBy: "researcher" }));

    exams.recordFinding.mockRejectedValue(new ExaminationError("facet must be one this examination checks"));
    const refused = JSON.parse(await executeRecordFinding({ segment_id: "g1", facet: "x", statement: "s", evidence: "e" }, researcher));
    expect(refused).toEqual({ success: false, message: "facet must be one this examination checks" });
  });

  it("lets the Steward cite findings from its claim's readings, and Audit annotate a finding", async () => {
    exams.citeFindings.mockResolvedValue({ reading_id: "r1", cited: 1 });
    const cited = JSON.parse(await executeCiteFindings({ instance_id: "i1", finding_ids: ["f1"] }, steward));
    expect(cited).toEqual({ success: true, reading_id: "r1", cited: 1 });
    expect(exams.citeFindings).toHaveBeenCalledWith({ claimId: CLAIM, instanceId: "i1", findingIds: ["f1"], createdBy: "claim_steward" });
    expect(JSON.parse(await executeCiteFindings({ instance_id: "i1", finding_ids: ["f1"] }, { role: "audit-agent" })).success).toBe(false);

    exams.noteFinding.mockResolvedValue({ id: "n1" });
    const noted = JSON.parse(await executeNoteFinding({ finding_id: "f1", note: "The table shows the opposite." }, { role: "audit-agent" }));
    expect(noted).toEqual({ success: true, note_id: "n1" });
    expect(exams.noteFinding).toHaveBeenCalledWith({ findingId: "f1", note: "The table shows the opposite.", createdBy: "audit_agent" });
  });
});
