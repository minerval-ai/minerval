import { describe, it, expect, vi, beforeEach } from "vitest";

const NEW_CLAIM_ID = "11111111-1111-1111-1111-111111111111";

const { insertedValues, updatedValues } = vi.hoisted(() => ({
  insertedValues: [] as Record<string, unknown>[],
  updatedValues: [] as Record<string, unknown>[],
}));

// Mock the DB so insert(...).values(...).returning() yields a deterministic id,
// and so the relationship insert (no .returning()) is awaitable. Capture every
// inserted row so tests can assert on the claim's steward_state (the #98 gate),
// and every update .set() payload so tests can assert on set_claim_importance.
// No node in these tests is a merged alias (#884): ids resolve to themselves.
vi.mock("../../../../src/services/claim-alias-service.js", async (importOriginal) =>
  (await import("../../../../tests/unit/claim-alias-mock.js")).passthroughClaimAlias(importOriginal)
);
vi.mock("../../../../src/db/client.js", () => {
  const values = (row: Record<string, unknown>) => {
    insertedValues.push(row);
    const p = Promise.resolve([{ id: NEW_CLAIM_ID }]);
    return Object.assign(p, { returning: () => Promise.resolve([{ id: NEW_CLAIM_ID }]) });
  };
  // Minimal query-builder stubs so update_claim_assessment's select (prev
  // subclaim summary → []) and update chains resolve.
  const select = () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
  const update = () => ({
    set: (row: Record<string, unknown>) => {
      updatedValues.push(row);
      return { where: async () => undefined };
    },
  });
  const rawQuery = vi.fn(async () => []);
  const db = { insert: () => ({ values }), select, update };
  return {
    getDb: () => db,
    rawQuery,
    // add_decomposition_edge writes the claim, edge, and membership in one
    // transaction; here the callback just runs against the same stubs.
    withTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ query: rawQuery, db })
    ),
  };
});

vi.mock("../../../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => [0.1, 0.2, 0.3]),
}));

// The edge and its argument membership go through relationship-service
// (#437); these tests are about the subclaim row, so stub the edge writes.
vi.mock("../../../../src/services/relationship-service.js", () => ({
  insertRelationshipEdge: vi.fn(async () => ({
    id: "22222222-2222-2222-2222-222222222222",
    created: true,
  })),
  attachEdgeToArgument: vi.fn(async () => ({ grouped: true })),
  getClaimBasisSubclaims: vi.fn(async () => []),
}));

vi.mock("../../../../src/services/queue-service.js", () => ({
  enqueueClaimPipeline: vi.fn(async () => {}),
  enqueueSteward: vi.fn(async () => {}),
}));

const SOURCE_ID = "44444444-4444-4444-4444-444444444444";

// Found-or-created by URL, never enqueueing extraction — the tool must reuse
// the intake-review-safe path (getOrCreateSource), not submitSource.
vi.mock("../../../../src/services/source-service.js", () => ({
  getOrCreateSource: vi.fn(async (input: { url: string; title?: string }) => ({
    id: SOURCE_ID,
    url: input.url,
    title: input.title ?? input.url,
  })),
  recordSourceKind: vi.fn(async (_id: string, kind: string) => ({ source_kind: kind })),
}));

import { executeStewardTool, getStewardToolDefinitions } from "../../../../src/llm/tools/steward-tools.js";
import {
  enqueueClaimPipeline,
  enqueueSteward,
} from "../../../../src/services/queue-service.js";
import { rawQuery, withTransaction } from "../../../../src/db/client.js";
import { insertRelationshipEdge } from "../../../../src/services/relationship-service.js";

describe("steward add_decomposition_edge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues.length = 0;
  });

  it("writes the claim and its edge in one transaction, and does not onboard a subclaim whose edge failed (#451)", async () => {
    vi.mocked(insertRelationshipEdge).mockRejectedValueOnce(
      new Error('column "argument_id" does not exist')
    );
    const out = await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "Subclaim whose edge cannot be written",
      relation: "supports",
      reasoning: "load-bearing",
    }).catch((e: Error) => e);

    // The failure is surfaced (the tool runner relays thrown errors as
    // "Error: ..." text), not swallowed as success.
    const text = out instanceof Error ? out.message : String(out);
    expect(text).toContain("argument_id");
    expect(text).not.toContain('"success":true');
    // The claim row was written inside the transaction that the edge failure
    // rolls back, so no orphan survives ...
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(insertedValues.some((r) => "text" in r)).toBe(true);
    // ... and nothing was enqueued for a subclaim that no longer exists.
    expect(enqueueClaimPipeline).not.toHaveBeenCalled();
  });

  it("enqueues the newly created subclaim for the claim pipeline (not orphaned)", async () => {
    const parentId = "22222222-2222-2222-2222-222222222222";
    const out = await executeStewardTool("add_decomposition_edge", {
      parent_id: parentId,
      child_text: "Subclaim added by the steward",
      relation: "requires",
      reasoning: "needed dependency",
    });

    expect(JSON.parse(out).success).toBe(true);

    // Every minted claim is stamped with the current pipeline epoch, so cohorts
    // from before a prompt-era change stay identifiable (and archivable).
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow?.pipelineEpoch).toBeTruthy();

    // The regression this guards: the created claim must be enqueued (onboarded)
    // so its Steward structures/assesses it instead of it sitting `pending`
    // forever. Recursion no longer threads depth/ancestors — the child's Steward
    // calls match_claim before creating anything, so it links existing ancestors
    // rather than looping into them.
    expect(enqueueClaimPipeline).toHaveBeenCalledTimes(1);
    expect(enqueueClaimPipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        claimId: NEW_CLAIM_ID,
        jobId: "steward",
      })
    );
  });

  it("does NOT enqueue a low-importance subclaim — leaves it an embedded stub (#98)", async () => {
    // A subclaim the Steward judged uncontested/peripheral (below the default
    // 0.25 threshold) is created but not recursively decomposed — the economic
    // brake against over-decomposing settled bedrock.
    const out = await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "In a field of characteristic != 2, the element 2 is invertible",
      relation: "assumes",
      reasoning: "settled algebra, uncontested",
      importance: 0.1,
    });

    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.child_claim_id).toBe(NEW_CLAIM_ID); // still created + embedded
    expect(enqueueClaimPipeline).not.toHaveBeenCalled(); // but not decomposed
    // Must be created 'deferred' — a claim left at the default 'pending' would be
    // picked up by the importance-ordered drain regardless of the missing enqueue.
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow?.stewardState).toBe("deferred");
  });

  it("still enqueues a clearly important subclaim as a normal pending claim", async () => {
    await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "SARS-CoV-2 most likely had a zoonotic origin",
      relation: "supports",
      reasoning: "live disputed crux",
      importance: 0.7,
    });
    expect(enqueueClaimPipeline).toHaveBeenCalledTimes(1);
    // Not gated → left at the default steward_state (drain picks it up).
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow?.stewardState).toBeUndefined();
  });

  it("records contestation on the new subclaim without it affecting the gate (#172 phase 1)", async () => {
    // High contestation, importance below the deferral threshold: the gate must
    // still read only importance (phase 1 records, never acts), so the subclaim
    // defers even though the dispute is live.
    await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "A hotly argued but peripheral aside",
      relation: "supports",
      reasoning: "disputed but peripheral",
      importance: 0.1,
      contestation: 0.9,
    });
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow?.contestation).toBe(0.9);
    expect(claimRow?.stewardState).toBe("deferred");
    expect(enqueueClaimPipeline).not.toHaveBeenCalled();
  });

  it("leaves contestation unset (NULL = not judged) when omitted", async () => {
    await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "Subclaim without a contestation judgment",
      relation: "requires",
      reasoning: "needed dependency",
    });
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow).not.toHaveProperty("contestation");
  });

  it("stores the seed prior on the claim row with the parent as its author (#285)", async () => {
    const parentId = "22222222-2222-2222-2222-222222222222";
    const out = await executeStewardTool("add_decomposition_edge", {
      parent_id: parentId,
      child_text: "Atmospheric CO2 concentration has risen since 1850",
      relation: "requires",
      reasoning: "load-bearing premise",
      seed_credence: 0.97,
      seed_note: "Directly measured at Mauna Loa since 1958 and via ice cores before.",
    });
    expect(JSON.parse(out).success).toBe(true);
    const claimRow = insertedValues.find((r) => "text" in r);
    // On the CLAIMS row — never an assessments row, so no is_current query,
    // history, or trajectory read can ever surface the seed as an assessment.
    expect(claimRow).toMatchObject({
      seedCredence: 0.97,
      seedNote: "Directly measured at Mauna Loa since 1958 and via ice cores before.",
      seedSourceClaimId: parentId,
    });
    expect(insertedValues.find((r) => "status" in r)).toBeUndefined();
  });

  it("clamps the seed credence into [0, 1] like every unit-interval input", async () => {
    await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "A subclaim with an out-of-range prior",
      relation: "supports",
      reasoning: "supporting evidence",
      seed_credence: 1.4,
    });
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow?.seedCredence).toBe(1);
    expect(claimRow?.seedSourceClaimId).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("leaves all seed columns unset when no seed is given (extraction parity)", async () => {
    await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "Subclaim minted without a prior",
      relation: "requires",
      reasoning: "needed dependency",
    });
    const claimRow = insertedValues.find((r) => "text" in r);
    expect(claimRow).not.toHaveProperty("seedCredence");
    expect(claimRow).not.toHaveProperty("seedNote");
    expect(claimRow).not.toHaveProperty("seedSourceClaimId");
  });

  it("bounces a seed note long enough to be a full assessment", async () => {
    const out = await executeStewardTool("add_decomposition_edge", {
      parent_id: "22222222-2222-2222-2222-222222222222",
      child_text: "A subclaim whose seed note overreaches",
      relation: "requires",
      reasoning: "needed dependency",
      seed_credence: 0.8,
      seed_note: "x".repeat(2100),
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toMatch(/its own Steward/);
    // Nothing was written: the steward re-calls with a briefer note.
    expect(insertedValues.find((r) => "text" in r)).toBeUndefined();
  });
});

describe("steward record_claim_instance", () => {
  const CLAIM = "22222222-2222-2222-2222-222222222222";

  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues.length = 0;
  });

  /** Existence check passes; dedup check falls through to the default [] mock. */
  const claimExists = () =>
    vi.mocked(rawQuery).mockResolvedValueOnce([{ id: CLAIM }]);

  it("records the kind of document the Steward says the source is, and reports what the kind now is", async () => {
    claimExists();
    const { recordSourceKind } = await import("../../../../src/services/source-service.js");
    vi.mocked(recordSourceKind).mockResolvedValueOnce({
      source_kind: "journal_article",
      source_kind_note: 'This source is already recorded as "journal_article", so "preprint" was not taken.',
    });
    const out = JSON.parse(
      await executeStewardTool("record_claim_instance", {
        claim_id: CLAIM,
        url: "https://example.org/paper",
        verbatim_text: "Rotating night work was associated with higher risk.",
        stance: "affirms",
        source_kind: "preprint",
      })
    );
    expect(out.success).toBe(true);
    expect(vi.mocked(recordSourceKind)).toHaveBeenCalledWith(SOURCE_ID, "preprint");
    // The agent is told its kind was not taken, not left to assume it was.
    expect(out.source_kind).toBe("journal_article");
    expect(out.source_kind_note).toMatch(/was not taken/);
  });

  it("refuses a source_kind off the list before writing anything, and records none when none is stated", async () => {
    const { getOrCreateSource, recordSourceKind } = await import("../../../../src/services/source-service.js");
    claimExists();
    const refused = JSON.parse(
      await executeStewardTool("record_claim_instance", {
        claim_id: CLAIM,
        url: "https://example.org/paper",
        verbatim_text: "Rotating night work was associated with higher risk.",
        stance: "affirms",
        source_kind: "peer_reviewed",
      })
    );
    expect(refused.success).toBe(false);
    expect(refused.message).toMatch(/source_kind must be one of/);
    expect(vi.mocked(getOrCreateSource)).not.toHaveBeenCalled();
    expect(insertedValues).toHaveLength(0);

    claimExists();
    const plain = JSON.parse(
      await executeStewardTool("record_claim_instance", {
        claim_id: CLAIM,
        url: "https://example.org/paper",
        verbatim_text: "Rotating night work was associated with higher risk.",
        stance: "affirms",
      })
    );
    expect(plain.success).toBe(true);
    expect(plain.source_kind).toBeUndefined();
    expect(vi.mocked(recordSourceKind)).not.toHaveBeenCalled();
  });

  it("refuses a quotation with cuts whose pieces are not in the stored text, and records one whose are", async () => {
    const stored =
      "<p>Colette Kress will become interim CEO, the board said in a statement.</p>" +
      "<p>The board thanked Huang for his service.</p>" +
      "<p>A company spokesperson clarified that Huang will not be working with Nvidia.</p>";
    vi.mocked(rawQuery).mockImplementation((async (sql: string) =>
      /SELECT raw_content FROM sources/.test(sql)
        ? [{ raw_content: stored }]
        : /FROM claims WHERE id/.test(sql)
          ? [{ id: CLAIM, kind: "claim" }]
          : []) as never);
    try {
      const record = async (verbatim_text: string) =>
        JSON.parse(
          await executeStewardTool("record_claim_instance", {
            claim_id: CLAIM,
            url: "https://example.org/story",
            verbatim_text,
            stance: "affirms",
          })
        );
      // Out of order: the second piece comes before the first in the story.
      const swapped = await record(
        "A company spokesperson clarified that Huang will not be working with Nvidia. [...] the board said in a statement."
      );
      expect(swapped.success).toBe(false);
      expect(swapped.message).toMatch(/piece "the board said in a statement\." is not in the source's stored text/);
      expect(insertedValues).toHaveLength(0);

      const held = await record(
        "Colette Kress will become interim CEO, the board said in a statement. [...] A company spokesperson clarified that Huang will not be working with Nvidia."
      );
      expect(held.success).toBe(true);
      expect(insertedValues.find((r) => "verbatimText" in r)).toBeTruthy();
    } finally {
      vi.mocked(rawQuery).mockImplementation((async () => []) as never);
    }
  });

  it("tells the recorder how a quotation may leave text out", () => {
    const tool = getStewardToolDefinitions().find((t) => t.name === "record_claim_instance")!;
    const props = (tool.input_schema as { properties: Record<string, { description?: string }> }).properties;
    expect(props.verbatim_text!.description).toMatch(/mark each cut "\[\.\.\.\]"/);
  });

  it("records a steward-encountered instance with provenance and metadata (#278)", async () => {
    claimExists();
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/interview",
      title: "Interview transcript",
      verbatim_text: "The vaccine rollout, she said, plainly reduced mortality.",
      context: "A retrospective on the 2021 rollout.",
      stance: "affirms",
      speaker: "Jane Doe",
      publication: "The Example Times",
      source_date: "2023-05",
      link: "https://example.org/interview#t=1204",
      confidence: 0.9,
    });

    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.instance_id).toBeTruthy();

    const row = insertedValues.find((r) => "verbatimText" in r);
    expect(row).toMatchObject({
      claimId: CLAIM,
      sourceId: SOURCE_ID,
      verbatimText: "The vaccine rollout, she said, plainly reduced mortality.",
      context: "A retrospective on the 2021 rollout.",
      stance: "affirms",
      confidence: 0.9,
      speaker: "Jane Doe",
      publication: "The Example Times",
      sourceDate: "2023-05",
      link: "https://example.org/interview#t=1204",
      // Distinguishes steward sightings from ingest-time extraction rows.
      createdBy: "claim_steward",
    });
  });

  it("normalizes a prose-cased stance and defaults confidence to 1", async () => {
    claimExists();
    await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/oped",
      verbatim_text: "This is simply not true.",
      stance: "DENIES",
    });
    const row = insertedValues.find((r) => "verbatimText" in r);
    expect(row?.stance).toBe("denies");
    expect(row?.confidence).toBe(1.0);
    // Metadata the steward didn't see stays unset (NULL), never guessed.
    expect(row?.speaker).toBeUndefined();
    expect(row?.sourceDate).toBeUndefined();
  });

  it("dedups on (claim, source) so re-assessments don't pile up duplicates", async () => {
    claimExists();
    // The dedup query finds an existing instance for this pair.
    vi.mocked(rawQuery).mockResolvedValueOnce([
      { id: "55555555-5555-5555-5555-555555555555", stance: "affirms" },
    ]);
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/interview",
      verbatim_text: "Restating the same claim on a re-read.",
      stance: "affirms",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.deduplicated).toBe(true);
    expect(parsed.instance_id).toBe("55555555-5555-5555-5555-555555555555");
    expect(insertedValues.find((r) => "verbatimText" in r)).toBeUndefined();
  });

  it("keys the dedup on the speaker too, case-insensitively (#481)", async () => {
    claimExists();
    await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/joint-paper",
      verbatim_text: "Section 9: the claim holds.",
      stance: "affirms",
      speaker: "  Jacob Tsimerman ",
    });
    const dedup = vi
      .mocked(rawQuery)
      .mock.calls.find(([sql]) => /FROM claim_instances/.test(String(sql)));
    expect(String(dedup?.[0])).toMatch(/lower\(speaker\) = lower\(\$3::text\)/);
    expect(dedup?.[1]).toEqual([CLAIM, SOURCE_ID, "Jacob Tsimerman"]);
    // No instance for this voice yet, so it is written with its speaker.
    const row = insertedValues.find((r) => "verbatimText" in r);
    expect(row?.speaker).toBe("Jacob Tsimerman");
  });

  it("flags a stance conflict with the already-recorded instance instead of writing", async () => {
    claimExists();
    vi.mocked(rawQuery).mockResolvedValueOnce([
      { id: "55555555-5555-5555-5555-555555555555", stance: "affirms" },
    ]);
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/interview",
      verbatim_text: "Actually the source denies it here.",
      stance: "denies",
    });
    const parsed = JSON.parse(out);
    expect(parsed.deduplicated).toBe(true);
    expect(parsed.message).toMatch(/stance differs/);
    expect(parsed.message).toMatch(/update_claim_instance/);
    expect(insertedValues.find((r) => "verbatimText" in r)).toBeUndefined();
  });

  it("records a posing instance: a source that states the claim as an open question (#445)", async () => {
    claimExists();
    await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/survey",
      verbatim_text: "The Jacobian conjecture asks whether such a map has a polynomial inverse.",
      stance: "poses",
    });
    const row = insertedValues.find((r) => "verbatimText" in r);
    expect(row?.stance).toBe("poses");
  });

  it("records a mention: a source that refers to the claim without taking a side", async () => {
    claimExists();
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/explainer",
      verbatim_text: "The claim that the proof is complete has been widely cited in the debate.",
      stance: "MENTIONS",
      speaker: "An explainer",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.message).toMatch(/takes no side and is never counted as affirming or denying/);
    const row = insertedValues.find((r) => "verbatimText" in r);
    // Normalized like every stance, and recorded as the Steward's.
    expect(row?.stance).toBe("mentions");
    expect(row?.createdBy).toBe("claim_steward");
  });

  it("bounces an out-of-enum stance without writing anything", async () => {
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/a",
      verbatim_text: "Some passage.",
      stance: "cites",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toMatch(/affirms/);
    expect(parsed.message).toMatch(/"mentions"/);
    expect(insertedValues).toHaveLength(0);
  });

  it("requires an http(s) url — an instance without provenance is not recordable", async () => {
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      verbatim_text: "Some passage.",
      stance: "affirms",
    });
    expect(JSON.parse(out).success).toBe(false);
    expect(insertedValues).toHaveLength(0);
  });

  it("bounces a hallucinated claim id with a readable message (not an FK error)", async () => {
    // The existence check finds nothing (default rawQuery mock returns []).
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: "99999999-9999-9999-9999-999999999999",
      url: "https://example.org/a",
      verbatim_text: "Some passage.",
      stance: "affirms",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toMatch(/not found/i);
    expect(insertedValues).toHaveLength(0);
  });

  it("bounces a document-sized verbatim_text (record the passage, not the page)", async () => {
    const out = await executeStewardTool("record_claim_instance", {
      claim_id: CLAIM,
      url: "https://example.org/a",
      verbatim_text: "x".repeat(2100),
      stance: "affirms",
    });
    expect(JSON.parse(out).success).toBe(false);
    expect(insertedValues).toHaveLength(0);
  });
});

describe("steward update_claim_instance", () => {
  const CLAIM = "22222222-2222-2222-2222-222222222222";
  const INSTANCE = "55555555-5555-5555-5555-555555555555";

  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues.length = 0;
    updatedValues.length = 0;
  });

  /** The ownership check finds the instance on this claim. */
  const instanceExists = () =>
    vi.mocked(rawQuery).mockResolvedValueOnce([
      {
        id: INSTANCE,
        stance: "affirms",
        confidence: 0.97,
        speaker: null,
        source_url: "https://example.org/report",
      },
    ]);

  it("re-stances an instance and writes the reason to the audit trail (#420)", async () => {
    instanceExists();
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      stance: "DENIES",
      speaker: "Peter Scholze",
      reasoning: "The passage quotes Scholze denying the proof, not affirming it.",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(parsed.instance_id).toBe(INSTANCE);
    expect(parsed.updated).toEqual(["stance", "speaker"]);

    // Stance is enum-normalized like record_claim_instance's; untouched
    // fields are absent from the patch, never reset.
    expect(updatedValues).toHaveLength(1);
    expect(updatedValues[0]).toEqual({ stance: "denies", speaker: "Peter Scholze" });

    const audit = insertedValues.find((r) => r.action === "updated_claim_instance");
    expect(audit).toMatchObject({ claimId: CLAIM, createdBy: "claim_steward" });
    expect(audit?.reasoning).toMatch(/was stance=affirms, confidence=0.97/);
    expect(audit?.reasoning).toMatch(/quotes Scholze denying/);
  });

  it("refuses to overwrite a question instance's role with a proposition stance (#711)", async () => {
    vi.mocked(rawQuery).mockResolvedValueOnce([
      { id: INSTANCE, stance: "asks", confidence: 0.9, speaker: null, source_url: "https://example.org/q" },
    ]);
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      stance: "poses",
      reasoning: "It asks the question.",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toMatch(/record_question_instance/);
    expect(updatedValues).toHaveLength(0);
  });

  it("still corrects a question instance's other fields", async () => {
    vi.mocked(rawQuery).mockResolvedValueOnce([
      { id: INSTANCE, stance: "asks", confidence: 0.9, speaker: null, source_url: "https://example.org/q" },
    ]);
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      speaker: "Terence Tao",
      reasoning: "The question is put by Tao, not the outlet.",
    });
    expect(JSON.parse(out).success).toBe(true);
    expect(updatedValues[0]).toEqual({ speaker: "Terence Tao" });
  });

  it("lowers a mention's confidence toward 0 without touching its stance", async () => {
    instanceExists();
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      confidence: 0.05,
      reasoning: "A neutral report ('supposedly prove'), not an assertion.",
    });
    expect(JSON.parse(out).success).toBe(true);
    expect(updatedValues[0]).toEqual({ confidence: 0.05 });
  });

  it("clamps confidence into [0, 1]", async () => {
    instanceExists();
    await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      confidence: -3,
      reasoning: "Mention only.",
    });
    expect(updatedValues[0]).toEqual({ confidence: 0 });
  });

  it("requires a reasoning note — a correction without its reason is not written", async () => {
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      stance: "denies",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toMatch(/reasoning/);
    expect(updatedValues).toHaveLength(0);
    expect(insertedValues).toHaveLength(0);
  });

  it("bounces an out-of-enum stance without writing anything", async () => {
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      stance: "cites",
      reasoning: "It only cites the claim.",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    // The refusal names the stance a source that only refers to the claim
    // takes, rather than sending it to be detached or demoted.
    expect(parsed.message).toMatch(/"mentions"/);
    expect(parsed.message).not.toMatch(/detach_claim_instance/);
    expect(parsed.message).not.toMatch(/confidence near 0/);
    expect(updatedValues).toHaveLength(0);
  });

  it("re-stances an instance that only mentions the claim to mentions, not detaching it", async () => {
    instanceExists();
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      stance: "Mentions",
      reasoning: "The report says others hold the view; it takes no side itself.",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(true);
    expect(updatedValues[0]).toEqual({ stance: "mentions" });
    const audit = insertedValues.find((r) => r.action === "updated_claim_instance");
    expect(audit?.reasoning).toMatch(/was stance=affirms/);
  });

  it("bounces a call with nothing to change", async () => {
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      reasoning: "No change.",
    });
    expect(JSON.parse(out).success).toBe(false);
    expect(updatedValues).toHaveLength(0);
  });

  it("bounces an instance that is not on this claim (no edit to another claim's record)", async () => {
    // The ownership check finds nothing (default rawQuery mock returns []).
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: "99999999-9999-9999-9999-999999999999",
      stance: "denies",
      reasoning: "Wrong stance.",
    });
    const parsed = JSON.parse(out);
    expect(parsed.success).toBe(false);
    expect(parsed.message).toMatch(/not found/i);
    expect(updatedValues).toHaveLength(0);
    expect(insertedValues).toHaveLength(0);
  });

  it("bounces a document-sized verbatim_text", async () => {
    const out = await executeStewardTool("update_claim_instance", {
      claim_id: CLAIM,
      instance_id: INSTANCE,
      verbatim_text: "x".repeat(2100),
      reasoning: "Whole page pasted.",
    });
    expect(JSON.parse(out).success).toBe(false);
    expect(updatedValues).toHaveLength(0);
  });
});

describe("steward log_stewardship_decision", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues.length = 0;
  });

  it("persists a durable audit_log row (not just a bumped timestamp)", async () => {
    // The regression this guards (#100): the tool used to only touch
    // claims.updated_at, so the audit trail the constitution promises
    // ("Log All Changes") never actually existed.
    const out = await executeStewardTool("log_stewardship_decision", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      action_taken: "reassessed",
      reasoning: "Two new credible denying instances; moved SUPPORTED -> INCONCLUSIVE.",
    });

    expect(JSON.parse(out).success).toBe(true);
    const row = insertedValues.find((r) => "action" in r);
    expect(row).toMatchObject({
      claimId: "22222222-2222-2222-2222-222222222222",
      action: "reassessed",
      reasoning: "Two new credible denying instances; moved SUPPORTED -> INCONCLUSIVE.",
      createdBy: "claim_steward",
    });
  });
});

describe("steward update_claim_assessment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues.length = 0;
  });

  it("persists the reader-facing assessment distinctly from the reasoning trace", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "inconclusive",
      confidence: 0.6,
      assessment: "The origin of SARS-CoV-2 remains genuinely disputed among experts.",
      reasoning_trace: "Instances split 1 affirm / 2 deny; market-origin and lab-leak both credible.",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.summary).toBe("The origin of SARS-CoV-2 remains genuinely disputed among experts.");
    expect(row?.reasoningTrace).toBe("Instances split 1 affirm / 2 deny; market-origin and lab-leak both credible.");
  });

  it("still accepts the legacy `summary` key from an in-flight older-prompt call", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "supported",
      confidence: 0.7,
      summary: "Legacy key still lands in the assessment column.",
      reasoning_trace: "Trace.",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.summary).toBe("Legacy key still lands in the assessment column.");
  });

  it("lowercase-normalizes the status so a prompt-cased VERIFIED can't leave the enum", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "VERIFIED",
      confidence: 0.9,
      assessment: "Well established.",
      reasoning_trace: "Traces to primary sources.",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.status).toBe("verified");
  });

  it("bounces a write whose status is missing instead of persisting \"undefined\"", async () => {
    const reply = JSON.parse(
      await executeStewardTool("update_claim_assessment", {
        claim_id: "22222222-2222-2222-2222-222222222222",
        confidence: 0.7,
        assessment: "Supported on the evidence.",
        reasoning_trace: "Trace.",
      })
    );
    expect(reply.success).toBe(false);
    expect(reply.message).toContain("status is missing");
    expect(insertedValues.find((r) => "reasoningTrace" in r)).toBeUndefined();
  });

  // The other reading (§IV.2): which way the doubt about the status runs,
  // shown to readers in place of the verdict confidence figure.
  it("records the other reading, normalized, and none when it is left out", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "inconclusive",
      alternative_status: "Doubtful",
      confidence: 0.6,
      assessment: "x",
      reasoning_trace: "y",
    });
    expect(insertedValues.find((r) => "reasoningTrace" in r)?.alternativeStatus).toBe("doubtful");

    insertedValues.length = 0;
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "verified",
      confidence: 0.95,
      assessment: "x",
      reasoning_trace: "y",
    });
    expect(insertedValues.find((r) => "reasoningTrace" in r)?.alternativeStatus).toBeNull();
  });

  it.each([
    ["probably", "is not one of"],
    ["inconclusive", "is the status itself"],
  ])("bounces the other reading %s and writes nothing", async (alternative, why) => {
    const reply = JSON.parse(
      await executeStewardTool("update_claim_assessment", {
        claim_id: "22222222-2222-2222-2222-222222222222",
        status: "inconclusive",
        alternative_status: alternative,
        confidence: 0.6,
        assessment: "x",
        reasoning_trace: "y",
      })
    );
    expect(reply.success).toBe(false);
    expect(reply.message).toContain(why);
    expect(insertedValues.find((r) => "reasoningTrace" in r)).toBeUndefined();
  });

  it("bounces an out-of-enum status", async () => {
    const reply = JSON.parse(
      await executeStewardTool("update_claim_assessment", {
        claim_id: "22222222-2222-2222-2222-222222222222",
        status: "probably",
        confidence: 0.7,
        assessment: "x",
        reasoning_trace: "y",
      })
    );
    expect(reply.success).toBe(false);
    expect(reply.message).toContain('"probably" is not one of');
  });

  // #524: contested and unsupported left the ladder. A model still reasoning
  // in the old vocabulary is told why the write bounced and what to choose.
  it.each([
    ["contested", "described the debate, not the evidence"],
    ["CONTESTED", "described the debate, not the evidence"],
    ["unsupported", "'doubtful'"],
  ])("bounces the retired status %s with guidance", async (status, hint) => {
    const reply = JSON.parse(
      await executeStewardTool("update_claim_assessment", {
        claim_id: "22222222-2222-2222-2222-222222222222",
        status,
        confidence: 0.7,
        assessment: "x",
        reasoning_trace: "y",
      })
    );
    expect(reply.success).toBe(false);
    expect(reply.message).toContain("is not one of");
    expect(reply.message).toContain("inconclusive | doubtful");
    expect(reply.message).toContain(hint);
    expect(insertedValues.find((r) => "reasoningTrace" in r)).toBeUndefined();
  });

  it.each(["inconclusive", "doubtful"])("persists the new ladder status %s", async (status) => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status,
      confidence: 0.7,
      assessment: "x",
      reasoning_trace: "y",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.status).toBe(status);
  });

  it("advertises the evidential ladder in the tool schema, not the retired statuses", () => {
    const tool = getStewardToolDefinitions().find((t) => t.name === "update_claim_assessment")!;
    const status = (tool.input_schema.properties as Record<string, { enum?: string[]; description?: string }>).status!;
    expect(status.enum).toEqual(["verified", "supported", "inconclusive", "doubtful", "contradicted", "unknown"]);
    expect(status.description).toContain("contestation");
  });

  it("records the run's actual trigger and context on the assessment row (#182)", async () => {
    await executeStewardTool(
      "update_claim_assessment",
      {
        claim_id: "22222222-2222-2222-2222-222222222222",
        status: "inconclusive",
        confidence: 0.5,
        assessment: "Now inconclusive.",
        reasoning_trace: "A depended-on subclaim flipped.",
      },
      {
        trigger: "subclaim_change",
        context: "[subclaim_change] Subclaim X changed: moved to REFUTED",
      }
    );
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    // The regression this guards: every steward write stamped the generic
    // "steward_reassessment", so the cause of a re-assessment was
    // unrecoverable from the row.
    expect(row?.trigger).toBe("subclaim_change");
    expect(row?.triggerContext).toBe(
      "[subclaim_change] Subclaim X changed: moved to REFUTED"
    );
  });

  it("records the run's model on the assessment row (#294)", async () => {
    await executeStewardTool(
      "update_claim_assessment",
      {
        claim_id: "22222222-2222-2222-2222-222222222222",
        status: "supported",
        confidence: 0.7,
        assessment: "Supported.",
        reasoning_trace: "Trace.",
      },
      { trigger: "structure_and_assess", model: "claude-opus-5-5" }
    );
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    // Every verdict names its assessor: the model id the run resolved to.
    expect(row?.model).toBe("claude-opus-5-5");
  });

  it("writes a null model when the run doesn't carry one (legacy call sites)", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "supported",
      confidence: 0.7,
      assessment: "Fine.",
      reasoning_trace: "Trace.",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.model).toBeNull();
  });

  it("still stamps steward_reassessment when no run info is threaded", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "supported",
      confidence: 0.7,
      assessment: "Fine.",
      reasoning_trace: "Trace.",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.trigger).toBe("steward_reassessment");
    expect(row?.triggerContext).toBeNull();
  });

  it("falls back to the reasoning trace when the assessment is omitted (never writes blank)", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "verified",
      confidence: 0.9,
      reasoning_trace: "Traces to primary sources; no credible challenge.",
    });
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.summary).toBe("Traces to primary sources; no credible challenge.");
  });

  it("persists marginal_yield on the assessment, and null when not stated (#172 phase 1)", async () => {
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "verified",
      confidence: 0.95,
      assessment: "Settled; traces to primary sources.",
      reasoning_trace: "Uncontested fact, now assessed.",
      marginal_yield: 0.05,
    });
    let row = insertedValues.find((r) => "reasoningTrace" in r);
    expect(row?.marginalYield).toBe(0.05);

    insertedValues.length = 0;
    await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "supported",
      confidence: 0.7,
      assessment: "Supported.",
      reasoning_trace: "No yield judgment stated.",
    });
    row = insertedValues.find((r) => "reasoningTrace" in r);
    // null, not 0: "not stated" must stay distinct from "judged zero-yield".
    expect(row?.marginalYield).toBeNull();
  });

  it("bounces a [[claim:<uuid>]] link to a claim that does not exist (#203)", async () => {
    const ghost = "99999999-9999-9999-9999-999999999999";
    // The existence check finds nothing (default rawQuery mock returns []).
    const out = await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "supported",
      confidence: 0.7,
      assessment: `Rests on [[claim:${ghost}|a hallucinated subclaim]].`,
      reasoning_trace: "Trace.",
    });
    const parsed = JSON.parse(out);
    // A dead link would sit in front of every reader; the write must not land.
    expect(parsed.success).toBe(false);
    expect(parsed.message).toContain(ghost);
    expect(insertedValues.find((r) => "reasoningTrace" in r)).toBeUndefined();
  });

  it("persists assessment prose whose [[claim:<uuid>]] links all exist (#203)", async () => {
    const linked = "33333333-3333-3333-3333-333333333333";
    vi.mocked(rawQuery).mockResolvedValueOnce([{ id: linked }]);
    const out = await executeStewardTool("update_claim_assessment", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      status: "supported",
      confidence: 0.7,
      assessment: `Rests on [[claim:${linked}|the measured figure]].`,
      reasoning_trace: `The trace also cites [[claim:${linked}]].`,
    });
    expect(JSON.parse(out).success).toBe(true);
    const row = insertedValues.find((r) => "reasoningTrace" in r);
    // Link markup is stored verbatim; renderers resolve it at display time.
    expect(row?.summary).toBe(`Rests on [[claim:${linked}|the measured figure]].`);
  });
});

describe("steward set_claim_importance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues.length = 0;
    updatedValues.length = 0;
  });

  it("records contestation alongside importance when stated (#172 phase 1)", async () => {
    const out = await executeStewardTool("set_claim_importance", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      importance: 0.6,
      contestation: 0.8,
      reasoning: "Consequential and actively argued.",
    });
    expect(JSON.parse(out).success).toBe(true);
    const row = updatedValues.find((r) => "importance" in r);
    expect(row?.importance).toBe(0.6);
    expect(row?.contestation).toBe(0.8);
  });

  it("leaves the stored contestation untouched when omitted (no reset to unjudged)", async () => {
    await executeStewardTool("set_claim_importance", {
      claim_id: "22222222-2222-2222-2222-222222222222",
      importance: 0.4,
      reasoning: "Notable.",
    });
    const row = updatedValues.find((r) => "importance" in r);
    expect(row).not.toHaveProperty("contestation");
  });
});

describe("instance tools: recording a mention", () => {
  const tool = (name: string) => getStewardToolDefinitions().find((t) => t.name === name)!;
  const props = (name: string) =>
    (tool(name).input_schema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties;

  it("offers mentions on record and update; the description says what the tool does, and who curates the set", () => {
    expect(props("record_claim_instance").stance.enum).toEqual(["affirms", "denies", "poses", "mentions"]);
    expect(props("update_claim_instance").stance.enum).toEqual(["affirms", "denies", "poses", "mentions"]);
    const record = tool("record_claim_instance").description;
    expect(record).toMatch(/never counted as affirming or denying/);
    expect(record).toMatch(/claim_id may name any claim or artifact the graph holds/);
    expect(record).toMatch(/its Steward's judgment: the Steward may correct,\s+detach or reattach any instance, whoever recorded it/);
    expect(record).not.toMatch(/is not an instance/);
    // When a mention is worth recording is the Steward's prompt's to say,
    // not the tool's (CLAUDE.md, "Constraints on agents").
    expect(record).not.toMatch(/worth a reader seeing/);
    expect(props("record_claim_instance").claim_id).toBeDefined();
    expect((tool("record_claim_instance").input_schema as { required: string[] }).required).toContain("claim_id");
  });

  it("keeps detach for a different proposition or a misreading, not for a mention", () => {
    const detach = tool("detach_claim_instance").description;
    expect(detach).toMatch(/states a different proposition/);
    expect(detach).toMatch(/misreads the source/);
    expect(detach).toMatch(/is not detached: correct its stance to mentions/);
    expect(tool("update_claim_instance").description).not.toMatch(/detach_claim_instance instead/);
  });
});
