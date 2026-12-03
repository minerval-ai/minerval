/**
 * Citations of the constitution point at sections it has
 * (scripts/constitution-citations-lib.ts). The constitution numbers its
 * sections within their Part (§II.1); a live file that cites one it does not
 * have, or still cites the numbering before December 2026 (§2, §19,
 * Part VIII for the roles), fails here. `npm run constitution:citations --
 * --write` rewrites old citations through constitution-concordance.json.
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, expect, it } from "vitest";
import {
  ROOT,
  findOldCitations,
  headingAnchors,
  liveFiles,
  loadConcordance,
  resolveSplit,
  sectionIds,
  unknownAnchors,
  unknownCitations,
} from "../../../scripts/constitution-citations-lib.js";

const constitution = readFileSync(resolve(ROOT, "admin_constitution.md"), "utf-8");
const ids = sectionIds(constitution);
const anchors = headingAnchors(constitution);
const concordance = loadConcordance();
const files = liveFiles().map((f) => ({ f, text: readFileSync(resolve(ROOT, f), "utf-8") }));

describe("constitution citations", () => {
  it("the constitution numbers every section within its Part", () => {
    expect(ids.size).toBeGreaterThan(40);
    expect(constitution).not.toMatch(/^### \d/m);
    expect(unknownCitations(constitution, ids)).toEqual([]);
    expect(findOldCitations(constitution, concordance).filter((c) => !c.old.startsWith("Part"))).toEqual([]);
  });

  it("every new-form citation in a live file names a section the constitution has", () => {
    const bad = files.flatMap(({ f, text }) => unknownCitations(text, ids).map((id) => `${f}: §${id}`));
    expect(bad).toEqual([]);
  });

  it("no live file cites the old numbering", () => {
    const bad = files.flatMap(({ f, text }) =>
      findOldCitations(text, concordance).map((c) => `${f}:${c.line} ${c.old} (now ${c.next})`)
    );
    expect(bad).toEqual([]);
  });

  it("every link into the constitution lands on a heading", () => {
    const bad = files.flatMap(({ f, text }) => unknownAnchors(text, anchors).map((a) => `${f}: #${a}`));
    expect(bad).toEqual([]);
  });

  it("the concordance maps every old section and anchor to one that exists", () => {
    for (const targets of Object.values(concordance.sections)) {
      for (const t of targets) expect(ids.has(t.slice(1))).toBe(true);
    }
    for (const a of Object.values(concordance.anchors)) expect(anchors.has(a)).toBe(true);
  });

  it("leaves Parts that exist in both numberings alone", () => {
    expect(findOldCitations("the roles (Part VII); attention (Part VI)", concordance)).toEqual([]);
    expect(findOldCitations("bounded (Part IX)", concordance).map((c) => c.next)).toEqual(["Part I"]);
  });

  it("a split section is resolved from the sentence around it", () => {
    expect(resolveSplit("§2", "a claim and its denial are one node")).toBe("§II.2");
    expect(resolveSplit("§2", "the rule on private persons")).toBe("§II.8");
    expect(resolveSplit("§2", "every subclaim must pass the claim bar")).toBe("§II.1");
    expect(resolveSplit("§3", "a quantity's definition is its canonical form")).toBe("§II.4");
    expect(resolveSplit("§3", "the shortest neutral statement")).toBe("§II.3");
    expect(resolveSplit("§19", "importance anchors: 0.15 minor")).toBe("§VI.2");
    expect(resolveSplit("§19", "funding buys attention, never conclusions")).toBe("§VI.3");
    expect(resolveSplit("§19", "rival accounts constrain one another")).toBe("§VI.1");
  });
});
