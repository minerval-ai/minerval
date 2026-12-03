import { describe, it, expect } from "vitest";
import {
  computeStructuralMetrics,
  type GraphSnapshot,
} from "../../../scripts/corpus/metrics.js";

// A small hand-built graph:
//   root (top-level, has instance) —requires→ a —requires→ b (leaf)
//                                   —supports→ shared (leaf)
//   root2 (top-level, has instance) —requires→ shared (leaf, shared → 2 parents)
// root: importance 0.8, atomic? no. leaves a/b/shared varied.
function fixture(): GraphSnapshot {
  return {
    claims: [
      { id: "root", text: "A genuinely contestable proposition about the world", claimType: "causal", importance: 0.8, createdBy: "extractor" },
      { id: "root2", text: "Another top-level claim here", claimType: "empirical_derived", importance: 0.6, createdBy: "extractor" },
      { id: "a", text: "Intermediate dependency claim", claimType: "empirical_derived", importance: 0.5, createdBy: "claim_steward" },
      { id: "b", text: "Deep leaf bedrock fact", claimType: "empirical_derived", importance: 0.3, createdBy: "claim_steward" },
      { id: "shared", text: "A dependency two claims lean on", claimType: "empirical_derived", importance: 0.4, createdBy: "claim_steward" },
    ],
    edges: [
      { parent: "root", child: "a", rel: "requires" },
      { parent: "a", child: "b", rel: "requires" },
      { parent: "root", child: "shared", rel: "supports" },
      { parent: "root2", child: "shared", rel: "requires" },
    ],
    assessments: [
      { claimId: "root", status: "inconclusive", confidence: 0.7, reasoningTrace: "x".repeat(200) },
      { claimId: "root2", status: "verified", confidence: 0.9, reasoningTrace: "y".repeat(100) },
      { claimId: "a", status: "supported", confidence: 0.6, reasoningTrace: "" },
    ],
    instances: [{ claimId: "root" }, { claimId: "root" }, { claimId: "root2" }],
    sourceWords: 1000,
  };
}

describe("computeStructuralMetrics", () => {
  const m = computeStructuralMetrics(fixture());

  it("counts top-level claims by instance presence", () => {
    expect(m.extraction.topLevelClaims).toBe(2); // root, root2
    expect(m.extraction.instances).toBe(3);
    expect(m.extraction.totalClaims).toBe(5);
    expect(m.extraction.claimsPer1kWords).toBe(5); // 5 claims / 1000 words * 1000
  });

  it("computes canonical-form word-count stats", () => {
    expect(m.canonicalForm.wordCount.max).toBeGreaterThanOrEqual(7);
    expect(m.canonicalForm.overLongShare).toBe(0); // none > 25 words
  });

  it("derives the dedup ratio", () => {
    expect(m.matching.dedupRatio).toBe(1.5); // 3 instances / 2 top-level
  });

  it("measures decomposition depth without exploding on a shared DAG node", () => {
    // root → a → b is depth 3; shared is reachable from root and root2 but
    // must not be double-counted or loop.
    expect(m.decomposition.maxDepth).toBe(2); // root: max(a→b = 2, shared = 1)
    expect(m.decomposition.depthHistogram[2]).toBe(1); // root
    expect(m.decomposition.depthHistogram[1]).toBe(1); // root2 → shared
    // leaves b and shared are atomic → 2 of 5
    expect(m.decomposition.atomicShare).toBeCloseTo(0.4, 5);
  });

  it("counts subclaims shared across parents", () => {
    expect(m.crossDoc.sharedSubclaims).toBe(1); // "shared" has 2 parents
  });

  it("summarizes assessments and traces", () => {
    expect(m.assessment.statusDistribution).toEqual({ inconclusive: 1, verified: 1, supported: 1 });
    // only root & root2 have a substantive (>40 char) trace; a has empty trace
    expect(m.assessment.pctWithTrace).toBeCloseTo(2 / 3, 5);
  });

  it("splits importance for atomic vs compound claims", () => {
    // compound: root(0.8), root2(0.6), a(0.5); atomic: b(0.3), shared(0.4)
    // (means are rounded to 3 dp)
    expect(m.importance.meanCompound).toBeCloseTo((0.8 + 0.6 + 0.5) / 3, 3);
    expect(m.importance.meanAtomic).toBeCloseTo((0.3 + 0.4) / 2, 5);
  });

  it("does not loop on a cycle", () => {
    const g = fixture();
    g.edges.push({ parent: "b", child: "root", rel: "requires" }); // b → root cycle
    const cyc = computeStructuralMetrics(g);
    expect(Number.isFinite(cyc.decomposition.maxDepth)).toBe(true);
  });

  it("finds no §III.3 coherence problems in the clean fixture", () => {
    expect(m.coherence.violations).toBe(0);
    expect(m.coherence.tensions).toBe(0);
  });
});

// §III.3's crisp rules (#334 S3 tier 2): verified cannot rest on a contradicted
// `requires` premise; a `contradicts` edge cannot join two verified claims.
// Supported-grade near-misses are tensions, not violations. `assumes` and
// `supports` children never fire the premise rule, and unassessed endpoints
// never fire anything.
describe("§III.3 coherence rules", () => {
  const base = (): GraphSnapshot => ({
    claims: [
      { id: "p", text: "Parent claim", claimType: "causal", importance: 0.5, createdBy: "x" },
      { id: "c", text: "Child claim", claimType: "causal", importance: 0.5, createdBy: "x" },
    ],
    edges: [],
    assessments: [],
    instances: [],
    sourceWords: 0,
  });

  it("flags verified-on-contradicted-premise as a violation, supported as a tension", () => {
    const g = base();
    g.edges.push({ parent: "p", child: "c", rel: "requires" });
    g.assessments.push(
      { claimId: "p", status: "verified", confidence: 0.9, reasoningTrace: "" },
      { claimId: "c", status: "contradicted", confidence: 0.9, reasoningTrace: "" }
    );
    const hard = computeStructuralMetrics(g).coherence;
    expect(hard.violations).toBe(1);
    expect(hard.items[0]).toMatchObject({ rule: "premise", severity: "violation" });

    g.assessments[0]!.status = "supported";
    const soft = computeStructuralMetrics(g).coherence;
    expect(soft.violations).toBe(0);
    expect(soft.tensions).toBe(1);
  });

  it("flags co-verified contradiction edges; mixed positive grades are tensions", () => {
    const g = base();
    g.edges.push({ parent: "p", child: "c", rel: "contradicts" });
    g.assessments.push(
      { claimId: "p", status: "verified", confidence: 0.9, reasoningTrace: "" },
      { claimId: "c", status: "verified", confidence: 0.9, reasoningTrace: "" }
    );
    expect(computeStructuralMetrics(g).coherence.violations).toBe(1);

    g.assessments[1]!.status = "supported";
    const mixed = computeStructuralMetrics(g).coherence;
    expect(mixed.violations).toBe(0);
    expect(mixed.tensions).toBe(1);
  });

  it("never fires on assumes/supports children or unassessed endpoints", () => {
    const g = base();
    g.edges.push(
      { parent: "p", child: "c", rel: "assumes" },
      { parent: "p", child: "c", rel: "supports" }
    );
    g.assessments.push(
      { claimId: "p", status: "verified", confidence: 0.9, reasoningTrace: "" },
      { claimId: "c", status: "contradicted", confidence: 0.9, reasoningTrace: "" }
    );
    expect(computeStructuralMetrics(g).coherence.items).toEqual([]);

    const h = base();
    h.edges.push({ parent: "p", child: "c", rel: "requires" });
    h.assessments.push({ claimId: "c", status: "contradicted", confidence: 0.9, reasoningTrace: "" });
    expect(computeStructuralMetrics(h).coherence.items).toEqual([]);
  });
});

describe("canonical-form authorship (#334 addendum)", () => {
  const base = fixture();

  it("reports nulls, not zeros, when no instance carries a proposal", () => {
    const m = computeStructuralMetrics(base);
    expect(m.canonicalAuthorship.authoringInstances).toBe(2);
    expect(m.canonicalAuthorship.withProposal).toBe(0);
    expect(m.canonicalAuthorship.rewriteRate).toBeNull();
    expect(m.canonicalAuthorship.matched.count).toBe(0);
    expect(m.canonicalAuthorship.matched.deniesShare).toBeNull();
  });

  it("splits authoring from matched instances and measures the rewrite", () => {
    const g: GraphSnapshot = {
      ...base,
      instances: [
        // root's authoring instance: the Matcher kept the proposal verbatim (case/punctuation aside).
        { claimId: "root", proposedCanonicalForm: "a genuinely contestable proposition about the world.", stance: "affirms", createdAt: "2026-09-01T00:00:00Z" },
        // root's later instance: matched, as a denial, from a differently worded proposal.
        { claimId: "root", proposedCanonicalForm: "This proposition about the world is not contestable at all", stance: "denies", createdAt: "2026-09-01T00:05:00Z" },
        // root2's authoring instance: the Matcher rewrote the proposal and lengthened it by one word.
        { claimId: "root2", proposedCanonicalForm: "Another claim here", stance: "affirms", createdAt: "2026-09-01T00:01:00Z" },
        // A steward-minted claim's instance reached it by a match (no authoring path).
        { claimId: "shared", proposedCanonicalForm: "A dependency two claims lean on", stance: "affirms", createdAt: "2026-09-01T00:02:00Z" },
      ],
    };
    const ca = computeStructuralMetrics(g).canonicalAuthorship;
    expect(ca.authoringInstances).toBe(2);
    expect(ca.withProposal).toBe(2);
    expect(ca.rewriteRate).toBe(0.5); // root kept, root2 rewritten
    expect(ca.rewriteMagnitude).toBeGreaterThan(0);
    expect(ca.rewriteMagnitude).toBeLessThan(1);
    // "Another top-level claim here" tokenizes to 5 words (the hyphen splits) − "Another claim here" (3).
    expect(ca.meanWordDelta).toBe(2);
    expect(ca.matched.count).toBe(2); // root's denial + shared's instance
    expect(ca.matched.deniesShare).toBe(0.5);
    expect(ca.matched.meanProposalDistance).toBeGreaterThan(0); // root's denial differs; shared's is identical
  });

  it("orders by created_at when present, else by array order", () => {
    const g: GraphSnapshot = {
      ...base,
      instances: [
        { claimId: "root", proposedCanonicalForm: "later, but listed first", stance: "denies", createdAt: "2026-09-02T00:00:00Z" },
        { claimId: "root", proposedCanonicalForm: "A genuinely contestable proposition about the world", stance: "affirms", createdAt: "2026-09-01T00:00:00Z" },
      ],
    };
    const ca = computeStructuralMetrics(g).canonicalAuthorship;
    expect(ca.rewriteRate).toBe(0); // the earlier one is the authoring instance and matches the text
    expect(ca.matched.count).toBe(1);
    expect(ca.matched.deniesShare).toBe(1);
  });
});
