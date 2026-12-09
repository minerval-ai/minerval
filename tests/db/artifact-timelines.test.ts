/**
 * Timelines (constitution §II.6, #1357) against real Postgres: a list whose
 * entries are dated. Its specification names the period it spans; each entry
 * carries its date to the precision known, and the timeline reads in the
 * order of its dates, its Steward's order settling dates that are the same.
 */
import { describe, it, expect } from "vitest";
import { rawQuery } from "../../src/db/client.js";
import { seedClaim } from "./helpers.js";
import {
  getListDetail,
  getTimelineDetail,
  recordListAssessment,
  restateListSpec,
  writeListEntry,
} from "../../src/services/artifact-service.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";
import { getArtifactDetail } from "../../src/services/safety-case-service.js";

const SPEC = {
  purpose: "The 1918–1920 influenza pandemic: its spread, its waves, and the events that shaped them.",
  span: "From the earliest outbreaks proposed as its beginning, in 1916, to its last regional waves in 1920.",
  inclusion: "An outbreak, a wave, or an event the scholarship counts as changing the pandemic's course.",
};

async function seedTimeline(parts: typeof SPEC | null = SPEC): Promise<string> {
  const { id } = await mintArtifact({
    title: `Timeline of the 1918 pandemic ${Math.random()}`,
    statement: "When the 1918 pandemic spread, where, and when it killed most.",
    proposed: { subtype: "timeline", ...(parts ? { parts } : {}) },
    createdBy: "dbtest",
    pipelineEpoch: "dbtest",
  });
  return id;
}

describe("timelines", () => {
  it("are artifacts with a span, read under the timeline key", async () => {
    const t = await seedTimeline();
    const detail = await getArtifactDetail(t);
    expect(detail.list).toBeNull();
    expect(detail.timeline!.spec).toMatchObject({ subtype: "timeline", span: SPEC.span, purpose: SPEC.purpose });
    expect(detail.timeline!.spec).not.toHaveProperty("entry_fields");
  });

  it("may be made from its words alone, and its parts come whole", async () => {
    const t = await seedTimeline(null);
    expect((await getTimelineDetail(t)).spec).toMatchObject({ purpose: null, span: null, inclusion: null });
    await expect(
      restateListSpec({ claimId: t, spec: { purpose: "x", inclusion: "y" } as never, createdBy: "dbtest" })
    ).rejects.toThrow(/span/);
    await restateListSpec({ claimId: t, spec: SPEC, createdBy: "dbtest" });
    expect((await getTimelineDetail(t)).spec!.span).toBe(SPEC.span);
  });

  it("dates every entry and reads in the order of the dates", async () => {
    const t = await seedTimeline();
    const node = await seedClaim("Severe influenza struck Haskell County, Kansas, in early 1918.");
    await expect(writeListEntry({ artifactId: t, name: "Undated", note: "n", createdBy: "dbtest" })).rejects.toThrow(/starts_on/);
    await expect(
      writeListEntry({ artifactId: t, name: "Bad", startsOn: "March 1918", note: "n", createdBy: "dbtest" })
    ).rejects.toThrow(/not a date/);
    await expect(
      writeListEntry({ artifactId: t, name: "Backwards", startsOn: "1918-11", endsOn: "1918-09", note: "n", createdBy: "dbtest" })
    ).rejects.toThrow(/before/);
    const parade = await writeListEntry({ artifactId: t, name: "Liberty Loan parade", startsOn: "1918-09-28", note: "n", createdBy: "dbtest" });
    const peak = await writeListEntry({ artifactId: t, name: "The deadliest period", startsOn: "1918-09", endsOn: "1918-11", note: "n", createdBy: "dbtest" });
    const haskell = await writeListEntry({ artifactId: t, nodeId: node, startsOn: "1918", dateNote: "early in the year", note: "n", createdBy: "dbtest" });
    const start = await writeListEntry({ artifactId: t, name: "Étaples", startsOn: "1916", dateNote: "disputed", note: "n", createdBy: "dbtest" });
    const funston = await writeListEntry({ artifactId: t, name: "Camp Funston", startsOn: "1918-03-04", note: "n", createdBy: "dbtest" });
    let detail = await getTimelineDetail(t);
    expect(detail.entries.map((e) => e.id)).toEqual([start.id, haskell.id, funston.id, peak.id, parade.id]);
    expect(detail.entries[1]).toMatchObject({ node_id: node, starts_on: "1918", ends_on: null, date_note: "early in the year" });

    // Two entries with the same date: the Steward's order settles them.
    const second = await writeListEntry({ artifactId: t, name: "Brest", startsOn: "1918-09-28", note: "n", createdBy: "dbtest" });
    await recordListAssessment({ claimId: t, fidelity: "faithful", reasoningTrace: "dbtest", entryOrder: [second.id, parade.id] });
    detail = await getTimelineDetail(t);
    expect(detail.entries.map((e) => e.id).slice(-2)).toEqual([second.id, parade.id]);

    // A change keeps the date it is not given.
    await writeListEntry({ artifactId: t, entryId: funston.id, note: "First cases in the army's records.", createdBy: "dbtest" });
    const [row] = await rawQuery<{ starts_on: string }>(`SELECT starts_on FROM list_entries WHERE id = $1`, [funston.id]);
    expect(row!.starts_on).toBe("1918-03-04");
  });

  it("keeps dates off a list's entries, and the database refuses a malformed date", async () => {
    const { id: list } = await mintArtifact({
      title: `A list ${Math.random()}`,
      statement: "Some things.",
      proposed: { subtype: "list" },
      createdBy: "dbtest",
      pipelineEpoch: "dbtest",
    });
    await expect(writeListEntry({ artifactId: list, name: "x", startsOn: "1918", note: "n", createdBy: "dbtest" })).rejects.toThrow(/no date/);
    const { id } = await writeListEntry({ artifactId: list, name: "x", note: "n", createdBy: "dbtest" });
    expect((await getListDetail(list)).entries[0]).not.toHaveProperty("starts_on");
    await expect(rawQuery(`UPDATE list_entries SET starts_on = '1918/03' WHERE id = $1`, [id])).rejects.toThrow(/ck_list_entries_starts_on/);
  });
});
