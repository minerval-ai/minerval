import { describe, expect, it } from "vitest";

// How the source page draws a document's text (model.ts, textPlan): a short
// document whole; a longer one with the sections the graph's work touched
// open and the rest folded to their headings, and inside an open section the
// passages far from a marked one folded. Each passage is drawn once.
import { markdownTableRows, noneLine, previewOf, tableRows, textPlan, WHOLE_TEXT_PASSAGES, type Group, type Leaf } from "../../../web/components/source/model";

let n = 0;
function leaf(sub: string | null = null, marked = false): Leaf {
  n += 1;
  return {
    sub,
    seg: {
      id: `s${n}`, parent_id: null, ordinal: n, kind: "passage", label: null, char_start: 0, char_end: 0,
      text: `Passage ${n} text.`,
      instances: marked ? [{ instance_id: `i${n}`, claim: { id: "c", text: "C", status: null }, stance: "denies", verbatim_text: "", reading: null }] : [],
    },
  };
}
const group = (label: string | null, leaves: Leaf[]): Group => ({ id: `g-${label}`, label, leaves });
const touched = (l: Leaf) => l.seg.instances.length > 0;
const shown = (p: ReturnType<typeof textPlan>[number]) =>
  p.parts.flatMap((x) => (x.kind === "leaf" ? [x.leaf.seg.id] : [`fold(${x.leaves.length})`]));

describe("textPlan", () => {
  it("shows a short document whole", () => {
    const plan = textPlan([group("Outcome", [leaf(), leaf(null, true)]), group("Findings", [leaf("1. A")])], touched, false);
    expect(plan.map((p) => p.folded)).toEqual([false, false]);
    expect(plan.flatMap(shown)).toHaveLength(3);
  });

  it("opens what is marked and folds the rest of a long document, each passage once", () => {
    const outcome = [leaf(null, true), ...Array.from({ length: 8 }, () => leaf())];
    const findings = Array.from({ length: WHOLE_TEXT_PASSAGES }, (_, i) => leaf(`${Math.floor(i / 2) + 1}. Finding`));
    const plan = textPlan([group("Outcome", outcome), group("Findings", findings), group("Empty", [])], touched, false);
    expect(plan.map((p) => p.g.label)).toEqual(["Outcome", "Findings"]);
    const [o, f] = plan;
    expect(o!.folded).toBe(false);
    // The marked passage, two after it, then the other six in one fold.
    expect(shown(o!)).toEqual([outcome[0]!.seg.id, outcome[1]!.seg.id, outcome[2]!.seg.id, "fold(6)"]);
    expect(f!.folded).toBe(true);
    expect(f!.subs[0]).toBe("1. Finding");
    expect(f!.subs).toHaveLength(WHOLE_TEXT_PASSAGES / 2);
    // Asked for whole, nothing folds.
    expect(textPlan([group("Outcome", outcome), group("Findings", findings)], touched, true).every((p) => !p.folded && p.parts.every((x) => x.kind === "leaf"))).toBe(true);
  });

  it("shows a section too short to fold", () => {
    const long = Array.from({ length: WHOLE_TEXT_PASSAGES }, () => leaf());
    const plan = textPlan([group("Long", long), group("Scores", [leaf()]), group("Open", [leaf(), leaf(), leaf()])], touched, false);
    expect(plan.map((p) => p.folded)).toEqual([true, false, true]);
  });

  it("does not fold fewer than three passages between shown ones", () => {
    const leaves = [leaf(null, true), leaf(), leaf(), leaf(), leaf(), leaf(null, true), ...Array.from({ length: WHOLE_TEXT_PASSAGES }, () => leaf())];
    const [p] = textPlan([group("A", leaves)], touched, false);
    expect(shown(p!).slice(0, 9)).toEqual(leaves.slice(0, 8).map((l) => l.seg.id).concat("fold(28)"));
  });
});

describe("tables", () => {
  it("reads a markdown table, the rule left out", () => {
    expect(markdownTableRows(["| Arm | Shift |", "|---|:--:|", "| All | +0.005 |"])).toEqual([["Arm", "Shift"], ["All", "+0.005"]]);
    expect(tableRows("| Arm | Shift |\n|---|---|\n| All | +0.005 |")).toEqual([["Arm", "Shift"], ["All", "+0.005"]]);
    expect(markdownTableRows(["| not | a table |", "| no rule |"])).toBeNull();
  });
});

describe("noneLine", () => {
  it("names in one phrase what a source has none of", () => {
    expect(noneLine(0, 0, 0, true)).toBe("No other versions, copies or corrections recorded");
    expect(noneLine(0, 2, 0, false)).toBe("No other versions recorded");
    expect(noneLine(1, 1, 1, true)).toBeNull();
  });
});

describe("previewOf", () => {
  it("says how a folded section begins without markdown's marks", () => {
    expect(previewOf("**Primary comparison.** The `match` rate.")).toBe("Primary comparison. The match rate.");
    expect(previewOf("| Set | Rate |\n|---|---|\n| A | 1 |")).toBe("A table: Set, Rate");
    expect(previewOf("- one\n- two")).toBe("one two");
  });
});
