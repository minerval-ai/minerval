/**
 * Lists (constitution §II.6, #845) against real Postgres: a list is a node of
 * kind 'artifact' with its specification, its entries (nodes, or things
 * named that the graph holds no node for) with a 'draws_on' edge for each
 * node an entry is or embeds, and its fidelity in artifact_assessments, read through
 * artifact_assessments_in_force. What the Steward judged against is
 * recorded, so an entry that moves afterwards makes the list stale.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";
import {
  getListDetail,
  recordListAssessment,
  removeListEntry,
  restateListSpec,
  writeListEntry,
} from "../../src/services/artifact-service.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";
import { markQuestion } from "../../src/services/question-service.js";

const SPEC = {
  purpose: "Which places have been seriously proposed as the origin of the 1918 pandemic.",
  inclusion: "A claim that the pandemic began in a named place, argued in scholarly work from pre-1918 evidence.",
  ordering: "By the earliest date the hypothesis puts the start.",
  entry_description: "A claim of the graph.",
  entry_fields: ["proposed by"],
};

const WORDS = "Every place seriously proposed as where the 1918 pandemic began.";

async function seedList(parts: typeof SPEC | null = SPEC): Promise<string> {
  const { id } = await mintArtifact({
    title: `Hypotheses of origin ${Math.random()}`,
    statement: WORDS,
    proposed: { subtype: "list", ...(parts ? { parts } : {}) },
    createdBy: "dbtest",
    pipelineEpoch: "dbtest",
  });
  return id;
}

async function assess(claimId: string, status: string): Promise<void> {
  await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1 AND is_current`, [claimId]);
  await rawQuery(
    `INSERT INTO assessments (claim_id, status, confidence, reasoning_trace, is_current)
     VALUES ($1, $2, 0.6, 'dbtest', true)`,
    [claimId, status]
  );
}

describe("lists", () => {
  it("are nodes of kind artifact with a specification", async () => {
    const list = await seedList();
    const [row] = await rawQuery<{ kind: string; steward_state: string }>(`SELECT kind, steward_state FROM claims WHERE id = $1`, [list]);
    expect(row!.kind).toBe("artifact");
    const detail = await getListDetail(list);
    expect(detail.spec).toMatchObject({
      subtype: "list",
      statement: WORDS,
      purpose: SPEC.purpose,
      inclusion: SPEC.inclusion,
      entry_description: "A claim of the graph.",
      entry_fields: ["proposed by"],
    });
    expect(detail.fidelity).toBeNull();
    expect(detail.stale).toBeNull();
    expect(detail.entries).toEqual([]);
  });

  it("may be made from its words alone, its Steward writing the parts out whole", async () => {
    const list = await seedList(null);
    expect((await getListDetail(list)).spec).toMatchObject({ subtype: "list", statement: WORDS, purpose: null, inclusion: null });
    // Parts, where they are written, come whole: from the proposer, and from the Steward.
    await expect(
      mintArtifact({
        title: "Things",
        statement: "Things.",
        proposed: { subtype: "list", parts: { purpose: "x", inclusion: "" } as never },
        createdBy: "dbtest",
        pipelineEpoch: "dbtest",
      })
    ).rejects.toThrow(/inclusion/);
    await expect(
      restateListSpec({ claimId: list, spec: { purpose: "x", inclusion: "" } as never, createdBy: "dbtest" })
    ).rejects.toThrow(/inclusion/);
    await expect(
      rawQuery(`UPDATE artifact_specs SET purpose = 'only a purpose' WHERE claim_id = $1`, [list])
    ).rejects.toThrow(/ck_artifact_specs_list/);
    await restateListSpec({ claimId: list, spec: SPEC, createdBy: "dbtest" });
    expect((await getListDetail(list)).spec).toMatchObject({ statement: WORDS, purpose: SPEC.purpose, inclusion: SPEC.inclusion });
  });

  it("holds entries that are nodes, and things named, with a draws_on edge for each node it presents", async () => {
    const list = await seedList();
    const a = await seedClaim("The 1918 pandemic began in Kansas.");
    const q = await seedClaim("Where did the 1918 pandemic begin?");
    const date = await seedClaim("Haskell County saw severe influenza in early 1918.");
    await markQuestion(q);
    const { id: kansas } = await writeListEntry({ artifactId: list, nodeId: a, note: "Names a place; argued by Barry.", createdBy: "dbtest" });
    await expect(writeListEntry({ artifactId: list, nodeId: list, note: "n", createdBy: "dbtest" })).rejects.toThrow(/not an entry of itself/);
    await expect(writeListEntry({ artifactId: list, note: "n", createdBy: "dbtest" })).rejects.toThrow(/node \(node_id\) or a thing named/);
    await expect(writeListEntry({ artifactId: list, name: "x", createdBy: "dbtest" })).rejects.toThrow(/note/);
    await expect(
      writeListEntry({ artifactId: list, name: "x", fields: { deaths: 1 }, note: "n", createdBy: "dbtest" })
    ).rejects.toThrow(/deaths is not among them/);
    await expect(
      writeListEntry({ artifactId: list, name: "x", body: `{{node ${list}}}`, note: "n", createdBy: "dbtest" })
    ).rejects.toThrow(/not embed the list itself/);
    // Another artifact, and a question, may be entries: what qualifies is the specification's to say.
    const other = await seedList();
    await writeListEntry({ artifactId: list, nodeId: other, note: "A list of the same.", createdBy: "dbtest" });
    await writeListEntry({ artifactId: list, nodeId: q, note: "The question itself.", createdBy: "dbtest" });

    // A thing the graph holds no node for, named, with fields, its body embedding a node.
    const { id: camp } = await writeListEntry({
      artifactId: list,
      name: "Étaples army camp",
      body: `British army base in France, 1916.\n\n{{node ${date}}}`,
      fields: { "proposed by": "Oxford" },
      note: "A place argued from pre-1918 evidence.",
      createdBy: "dbtest",
    });

    const edges = await rawQuery<{ child_claim_id: string; reasoning: string }>(
      `SELECT child_claim_id, reasoning FROM claim_relationships WHERE parent_claim_id = $1 AND relation_type = 'draws_on' ORDER BY reasoning`,
      [list]
    );
    expect(edges).toHaveLength(4);
    expect(edges.find((e) => e.child_claim_id === a)!.reasoning).toBe("Names a place; argued by Barry.");
    expect(edges.find((e) => e.child_claim_id === date)!.reasoning).toMatch(/Étaples/);

    let detail = await getListDetail(list);
    expect(detail.entries.find((e) => e.id === camp)).toMatchObject({
      node_id: null,
      name: "Étaples army camp",
      fields: { "proposed by": "Oxford" },
    });
    expect(detail.nodes.map((n) => n.id).sort()).toEqual([a, q, date, other].sort());

    // A change keeps what it does not give; a note given is the edge's reasoning too.
    await writeListEntry({ artifactId: list, entryId: kansas, note: "Kansas, argued by Barry (2004).", createdBy: "dbtest" });
    detail = await getListDetail(list);
    expect(detail.entries.find((e) => e.id === kansas)).toMatchObject({ node_id: a, note: "Kansas, argued by Barry (2004)." });
    const [edge] = await rawQuery<{ reasoning: string }>(
      `SELECT reasoning FROM claim_relationships WHERE parent_claim_id = $1 AND child_claim_id = $2`,
      [list, a]
    );
    expect(edge!.reasoning).toBe("Kansas, argued by Barry (2004).");
    // Its body changed: the node it embedded is no longer drawn on.
    await writeListEntry({ artifactId: list, entryId: camp, body: "British army base in France, 1916.", createdBy: "dbtest" });
    expect((await getListDetail(list)).nodes.map((n) => n.id)).not.toContain(date);

    expect(await removeListEntry({ artifactId: list, entryId: kansas })).toBe(true);
    detail = await getListDetail(list);
    expect(detail.entries.map((e) => e.id)).not.toContain(kansas);
    expect(detail.nodes.map((n) => n.id)).not.toContain(a);
  });

  it("records fidelity with the order and what was left out, and goes stale when an entry moves", async () => {
    const list = await seedList();
    const kansas = await seedClaim("The 1918 pandemic began in Kansas.");
    const france = await seedClaim("The 1918 pandemic began in France.");
    const spread = await seedClaim("The first wave followed troop movements.");
    await assess(kansas, "inconclusive");
    await assess(france, "inconclusive");
    const k = (await writeListEntry({ artifactId: list, nodeId: kansas, note: "Kansas, early 1918.", createdBy: "dbtest" })).id;
    const f = (await writeListEntry({ artifactId: list, nodeId: france, note: "France, 1916.", createdBy: "dbtest" })).id;
    const n = (await writeListEntry({ artifactId: list, name: "Shanxi, China", note: "Argued by Humphries (2013).", createdBy: "dbtest" })).id;

    await expect(
      recordListAssessment({ claimId: list, fidelity: "incomplete", reasoningTrace: "t" })
    ).rejects.toThrow(/gaps/);
    await expect(
      recordListAssessment({ claimId: list, fidelity: "faithful", reasoningTrace: "t", entryOrder: [spread] })
    ).rejects.toThrow(/not entries/);
    await expect(
      recordListAssessment({ claimId: list, fidelity: "faithful", reasoningTrace: "t", leftOut: [{ node_id: kansas, reason: "r" }] })
    ).rejects.toThrow(/not both/);
    await expect(
      recordListAssessment({ claimId: list, fidelity: "verified" as never, reasoningTrace: "t" })
    ).rejects.toThrow(/Unknown fidelity/);

    await recordListAssessment({ claimId: list, fidelity: "faithful", reasoningTrace: "first" });
    const current = await recordListAssessment({
      claimId: list,
      fidelity: "faithful",
      summary: "Faithful.",
      reasoningTrace: "second",
      entryOrder: [f, n, k],
      leftOut: [
        { node_id: spread, reason: "About spread, not origin." },
        { name: "New York", reason: "Argued only in the press." },
      ],
      confidence: 0.7,
    });
    const [count] = await rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM artifact_assessments WHERE claim_id = $1 AND is_current`,
      [list]
    );
    expect(count!.n).toBe(1);

    let detail = await getListDetail(list);
    expect(detail.fidelity).toBe("faithful");
    expect(detail.assessment).toMatchObject({ id: current.id, reasoning_trace: "second", confidence: 0.7 });
    expect(detail.entries.map((e) => e.id)).toEqual([f, n, k]);
    expect(detail.entries[0]).toMatchObject({ node_id: france, note: "France, 1916.", changed_since: false });
    expect(detail.nodes.find((x) => x.id === france)).toMatchObject({ status: "inconclusive" });
    expect(detail.left_out).toEqual([
      expect.objectContaining({ id: spread, kind: "claim", reason: "About spread, not origin." }),
      expect.objectContaining({ id: null, name: "New York", reason: "Argued only in the press." }),
    ]);
    expect(detail.stale).toBe(false);

    // An entry judged again to another verdict: the list was judged against the old one.
    await assess(kansas, "doubtful");
    detail = await getListDetail(list);
    expect(detail.stale).toBe(true);
    expect(detail.changed_entries).toBe(1);
    expect(detail.entries.find((e) => e.id === k)!.changed_since).toBe(true);
    expect(detail.nodes.find((x) => x.id === kansas)).toMatchObject({ status: "doubtful" });
    expect(detail.entries.find((e) => e.id === f)!.changed_since).toBe(false);

    // Its Steward looks again and records the judgment: current once more.
    await recordListAssessment({ claimId: list, fidelity: "faithful", reasoningTrace: "third", entryOrder: [f, n, k] });
    expect((await getListDetail(list)).stale).toBe(false);

    // An entry that is no node, changed or taken off since: stale again.
    await new Promise((r) => setTimeout(r, 5));
    await writeListEntry({ artifactId: list, entryId: n, note: "Argued by Humphries (2013) from labour records.", createdBy: "dbtest" });
    detail = await getListDetail(list);
    expect(detail.entries.find((e) => e.id === n)!.changed_since).toBe(true);
    expect(detail.stale).toBe(true);
    await recordListAssessment({ claimId: list, fidelity: "faithful", reasoningTrace: "fourth", entryOrder: [f, n, k] });
    await removeListEntry({ artifactId: list, entryId: n });
    detail = await getListDetail(list);
    expect(detail.stale).toBe(true);
    expect(detail.changed_entries).toBe(1);
  });

  it("restates the specification under the same identity", async () => {
    const list = await seedList();
    await restateListSpec({ claimId: list, spec: { ...SPEC, purpose: "Where the 1918 pandemic may have begun." }, createdBy: "dbtest" });
    const detail = await getListDetail(list);
    expect(detail.spec!.purpose).toBe("Where the 1918 pandemic may have begun.");
    const [n] = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM artifact_specs WHERE claim_id = $1`, [list]);
    expect(n!.n).toBe(1);
  });

  it("reads the list's judgment through the views of judgments in force", async () => {
    const list = await seedList();
    await recordListAssessment({ claimId: list, fidelity: "ill_specified", reasoningTrace: "The criteria cannot be checked." });
    const [inForce] = await rawQuery<{ fidelity: string }>(`SELECT fidelity FROM artifact_assessments_in_force WHERE claim_id = $1`, [list]);
    expect(inForce!.fidelity).toBe("ill_specified");
    const [version] = await rawQuery<{ in_force: boolean }>(`SELECT in_force FROM artifact_assessments_versions WHERE claim_id = $1`, [list]);
    expect(version!.in_force).toBe(true);
  });
});
