import type {
  ArgumentVerdict, AssessmentStatus, CheckKind, ClaimType, LeanCheckSummary,
  QuestionStanding, RelationType, RequestOutcome, RequestState, Stance, TreeNode, ValueShown,
  SetAside, ListFidelity, CaseVerdict, ModelComponentRole, ModelCoherence, ModelHeadline, ModelRelationWord, ModelOrientation,
} from "./types";
import { orderByMention } from "./claim-links";

// Where each vocabulary family is defined in the narrative sources, so any
// rendered term can link the reader to the definition (#198). The constitution
// anchors are the GitHub-style slugs <Markdown> assigns its headings; the
// relation vocabulary is enumerated only in the Claim Steward's instructions,
// so it links there instead.
export const DEFINED_IN = {
  claim: "/docs/constitution#ii1-what-a-claim-is",
  status: "/docs/constitution#iv2-explicit-uncertainty",
  // Dispute is defined beside the statuses (§IV.2), as what they are not.
  dispute: "/docs/constitution#iv2-explicit-uncertainty",
  confidence: "/docs/constitution#iv2-explicit-uncertainty",
  claimType: "/docs/constitution#ii1-what-a-claim-is",
  relation: "/docs/agents/claim-steward#decomposition",
  argument: "/docs/constitution#iii2-arguments",
  quantity: "/docs/constitution#ii4-quantities",
  question: "/docs/constitution#ii5-questions",
  list: "/docs/constitution#ii6-artifacts",
  artifact: "/docs/constitution#ii6-artifacts",
  standing: "/docs/constitution#iv2-explicit-uncertainty",
  request: "/docs/constitution#vii3-instruments",
  importance: "/docs/constitution#vi2-claim-importance-and-proportional-effort",
  effect: "/docs/constitution#iii1-decomposition",
  // The prize vocabulary is defined by the official rules, not the
  // constitution (docs/mathematics.md §8.10).
  prize: "/prizes/rules",
  machineChecked: "/prizes/rules#review",
} as const;

// Terms defined by the prize rules carry this source label in their popover.
export const RULES_SOURCE = "prize rules";

// The relation source is the steward's instructions, not the constitution;
// terms show this label next to the link so the reader knows where they land.
export const STEWARD_SOURCE = "steward instructions";

// Status metadata. Definitions follow the Admin Constitution §IV.2 so the UI
// teaches the same vocabulary the agents reason in. The statuses form an
// evidential ladder (#524): verified and supported for the claim, inconclusive
// between, doubtful and contradicted against, unknown for "couldn't assess".
export const STATUS: Record<
  AssessmentStatus,
  { label: string; glyph: string; cls: string; def: string }
> = {
  verified: {
    label: "Verified", glyph: "✓", cls: "st-verified",
    def: "The evidence, examined directly, establishes the claim.",
  },
  supported: {
    label: "Supported", glyph: "↑", cls: "st-supported",
    def: "The evidence favors the claim, but the examination is incomplete or the evidence is indirect.",
  },
  inconclusive: {
    label: "Inconclusive", glyph: "⇄", cls: "st-inconclusive",
    def: "The evidence and argument have been examined and do not come down on either side.",
  },
  doubtful: {
    label: "Doubtful", glyph: "↓", cls: "st-doubtful",
    def: "The evidence weighs against the claim, but the examination is incomplete or the evidence is indirect.",
  },
  contradicted: {
    label: "Contradicted", glyph: "✕", cls: "st-contradicted",
    def: "The evidence, examined directly, weighs against the claim.",
  },
  unknown: {
    label: "Unknown", glyph: "?", cls: "st-unknown",
    def: "Insufficient information to assess.",
  },
};

export const STATUS_ORDER: AssessmentStatus[] = [
  "verified", "supported", "inconclusive", "doubtful", "contradicted", "unknown",
];

// Statuses retired by #524. Recorded eval replays and other archived
// artifacts still carry them; they read through the same provisional mapping
// migration 0066 applied to the live graph (contested to inconclusive,
// unsupported to unknown), so an old recording renders in today's vocabulary
// rather than falling through to Unknown.
export const RETIRED_STATUS: Readonly<Record<string, AssessmentStatus>> = {
  contested: "inconclusive",
  unsupported: "unknown",
};

// Live data can be mid-pipeline: an assessment may exist with a null/unknown
// status. Treat anything off-enum as "unknown" so rendering never throws.
export function isStatus(s: unknown): s is AssessmentStatus {
  return typeof s === "string" && Object.prototype.hasOwnProperty.call(STATUS, s);
}
/** The current status a value reads as: itself, its retired mapping, or unknown. */
export function normalizeStatus(s: unknown): AssessmentStatus {
  if (isStatus(s)) return s;
  if (typeof s === "string" && Object.prototype.hasOwnProperty.call(RETIRED_STATUS, s)) return RETIRED_STATUS[s]!;
  return "unknown";
}
export function statusMeta(s: unknown) {
  return STATUS[normalizeStatus(s)];
}

// ---------------------------------------------------------------------------
// Dispute, shown beside the verdict (#524). A status says where the evidence
// points; how actively the claim is disputed is the claim's `contestation`
// (0..1, set by the Steward with importance: how live the claim is in the
// discourse, disputed or actively consulted). The claim page reads both,
// e.g. "Doubtful · actively disputed", so neither stands in for the other.
//
// Thresholds: 0.6 and above reads as "actively disputed", the Steward's upper
// band (an actively argued crux sits near 1, a live point inside a larger
// debate around 0.35 to 0.6). From 0.3 it reads as "disputed". Below 0.3, or
// with no recorded value, nothing is shown: a settled or quiet claim needs no
// dispute label, and an unjudged value is not evidence of calm.
// ---------------------------------------------------------------------------

export const DISPUTE_ACTIVE_AT = 0.6;
export const DISPUTE_SHOWN_AT = 0.3;

export type DisputeLevel = "active" | "some";

export const DISPUTE: Record<DisputeLevel, { label: string; gloss: string }> = {
  active: {
    label: "actively disputed",
    gloss: "How actively this claim is disputed, recorded separately from its status. The status says where the evidence points; this says the question is a live crux in the discourse.",
  },
  some: {
    label: "disputed",
    gloss: "How actively this claim is disputed, recorded separately from its status. The status says where the evidence points; this says the claim is argued over in the discourse.",
  },
};

export function disputeLevel(contestation: number | null | undefined): DisputeLevel | null {
  if (contestation == null || !Number.isFinite(contestation)) return null;
  if (contestation >= DISPUTE_ACTIVE_AT) return "active";
  if (contestation >= DISPUTE_SHOWN_AT) return "some";
  return null;
}

export function disputeMeta(contestation: number | null | undefined) {
  const level = disputeLevel(contestation);
  return level ? { level, ...DISPUTE[level] } : null;
}

// A claim with no current assessment is a pending state, NOT a verdict — and
// specifically not the "Unknown" verdict, which is an assessed outcome
// ("insufficient information to assess"). Surfaces that render mixed
// populations (the dependents rail, map glyphs) must use this meta for null
// statuses instead of letting statusMeta() fall through to Unknown (#160).
export const UNASSESSED_META = {
  label: "Unassessed",
  glyph: "◌",
  cls: "st-unassessed",
  def: "No current assessment. Attention goes where its expected value is highest and someone funds it; nothing has funded an assessment of this claim yet, and anyone can.",
} as const;

export function nodeStatusMeta(s: unknown) {
  return s == null ? UNASSESSED_META : statusMeta(s);
}

export const RELATION: Record<RelationType, { label: string; cls: string; gloss: string }> = {
  requires:    { label: "requires",    cls: "rel-requires",    gloss: "a load-bearing premise: the parent is false without it" },
  supports:    { label: "supports",    cls: "rel-supports",    gloss: "this provides evidence for the parent" },
  contradicts: { label: "contradicts", cls: "rel-contradicts", gloss: "this argues against the parent" },
  specifies:   { label: "specifies",   cls: "rel-specifies",   gloss: "a more specific version of the parent" },
  defines:     { label: "defines",     cls: "rel-defines",     gloss: "defines a key term in the parent" },
  assumes:     { label: "assumes",     cls: "rel-assumes",     gloss: "background the parent's framing takes as given" },
  cuts:        { label: "cuts",        cls: "rel-cuts",        gloss: "states which side of a figure the quantity lies; its credence must agree with the quantity's estimate" },
  answers:     { label: "answers",     cls: "rel-answers",     gloss: "a candidate answer to the question" },
  part_of:     { label: "part of",     cls: "rel-part-of",     gloss: "a subquestion whose answer the question needs" },
};

// Legacy alias (#205): the relation was `presupposes` until it was renamed to
// `assumes`. Rows written before the data migration lands — or served by an API
// that redeploys after the frontend — still carry the old token, so resolve it
// to the same meta rather than rendering an unlabelled edge during the race.
(RELATION as Record<string, (typeof RELATION)["assumes"]>).presupposes = RELATION.assumes;

// True for both the current `assumes` token and its legacy `presupposes` form,
// so the map's special treatment survives the same deploy race.
export function isAssumesRelation(rel: string | null | undefined): boolean {
  return rel === "assumes" || rel === "presupposes";
}

// Claim types (constitution §II.1 and §II.1: the system treats all of these
// uniformly). The two empirical variants are the pipeline's split of the
// constitution's "factual" family: checkable directly, or only by inference.
export const CLAIM_TYPE: Record<ClaimType, { label: string; gloss: string }> = {
  empirical_verifiable: {
    label: "empirical · verifiable",
    gloss: "A factual claim that could be checked directly against observation or primary records.",
  },
  empirical_derived: {
    label: "empirical · derived",
    gloss: "A factual claim that rests on inference from other evidence rather than direct observation.",
  },
  definitional: {
    label: "definitional",
    gloss: "A claim about what a term means. It earns a node only when the definition itself is disputed.",
  },
  evaluative: {
    label: "evaluative",
    gloss: "A judgment of worth or quality against some standard: good, fair, effective.",
  },
  causal: {
    label: "causal",
    gloss: "A claim that one thing brings about another, not merely that the two go together.",
  },
  normative: {
    label: "normative",
    gloss: "A claim about what should be done or how things ought to be, settled by argument rather than evidence alone.",
  },
  mathematical: {
    label: "mathematical",
    gloss: "A proposition of mathematics: true or false by proof rather than by observation. Settled by a proof others can check, and most firmly by one a machine has checked.",
  },
};

export const CLAIM_TYPE_LABEL = Object.fromEntries(
  Object.entries(CLAIM_TYPE).map(([k, v]) => [k, v.label]),
) as Record<ClaimType, string>;

// Live data can carry claim types from outside the enum; render those as a
// plain label with no definition rather than throwing or guessing.
export function claimTypeMeta(t: unknown): { label: string; gloss: string } | null {
  return typeof t === "string" && t in CLAIM_TYPE ? CLAIM_TYPE[t as ClaimType] : null;
}

// The default decomposition (#204): the subclaims a claim rests on directly that
// are not (yet) gathered into a named line of reasoning (constitution §III.2, "a
// simple claim with one natural line of support ... no explicit grouping is
// needed"). Naming it stops the argument-less skeleton from reading as a
// mysterious unnamed argument, in both the centre tree and the left compass.
export const BASIS = {
  label: "Basis",
  gloss: "The claims this one rests on directly, not gathered into a named line of reasoning.",
} as const;

export const STANCE_LABEL: Record<Stance, string> = {
  for: "for", against: "against", neutral: "neutral",
};

// What an argument's stance says about its bearing on the claim it hangs from
// (constitution §III.2).
export const STANCE_GLOSS: Record<Stance, string> = {
  for: "This argument, if it holds, bears in favour of the claim.",
  against: "This argument, if it holds, weighs against the claim.",
  neutral: "This argument informs or reframes the claim without taking a side.",
};

// The steward's evaluation of a named argument (issues #173, #540): how far
// the conclusion follows IF the premises hold. Worded conditionally on every
// surface, because readers take "a strong argument" to mean the conclusion is
// probably true, and this rating does not say that: whether the premises hold
// is read from their own assessments and shown beside it (premiseSummary).
// Distinct from the computed net effect below, which mechanically rolls up
// premise statuses; this is the steward's recorded judgment of the step.
export const ARGUMENT_VERDICT: Record<
  ArgumentVerdict,
  { label: string; cls: string; gloss: string }
> = {
  certain: {
    label: "certain if the premises hold", cls: "st-supported",
    gloss: "If the premises are true, the conclusion must be. Whether they are is shown beside this.",
  },
  likely: {
    label: "likely if the premises hold", cls: "st-supported",
    gloss: "If the premises are true, the conclusion is much more likely, though not guaranteed.",
  },
  slight: {
    label: "slight even if the premises hold", cls: "st-inconclusive",
    gloss: "Even if the premises are true, they make the conclusion only a little more likely.",
  },
  none: {
    label: "no support even if the premises hold", cls: "st-contradicted",
    gloss: "Even if the premises are true, they give the conclusion no real support.",
  },
};

export function isArgumentVerdict(v: unknown): v is ArgumentVerdict {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(ARGUMENT_VERDICT, v);
}

// Null for an unevaluated argument (render nothing, not a default rating).
// Ratings from the scale #540 retired (holds, holds_with_caveats, fails,
// contested) also read as null: none of them maps cleanly onto the new scale,
// so an archived recording shows no rating rather than a relabelled one.
export function argumentVerdictMeta(v: unknown) {
  return isArgumentVerdict(v) ? ARGUMENT_VERDICT[v] : null;
}

// The Steward's decisive mark (§III.2): the argument, taken alone and with its
// premises as they are now assessed, settles its conclusion. The one label on
// an argument that speaks to whether the conclusion is true.
export const DECISIVE = {
  label: "Decisive",
  gloss: "Taken alone, with its premises as they are now assessed, this argument settles the question.",
};

// "Do the premises hold?": the argument's own premises counted by their
// current status, beside the rating of the step. A display of judgments
// already recorded, deciding nothing. It counts statuses rather than saying
// "all hold", since several premises that are each probably true can be
// doubtful together. Ordered so what undermines the argument reads first.
const PREMISE_ORDER: (AssessmentStatus | "unassessed")[] = [
  "contradicted", "doubtful", "inconclusive", "unknown", "supported", "verified", "unassessed",
];

export interface PremiseCount {
  key: AssessmentStatus | "unassessed";
  count: number;
  label: string;
  cls: string;
}

export function premiseSummary(nodes: ReadonlyArray<{ assessment_status?: string | null }>): PremiseCount[] {
  const counts = new Map<AssessmentStatus | "unassessed", number>();
  for (const n of nodes) {
    const key = n.assessment_status ? normalizeStatus(n.assessment_status) : "unassessed";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return PREMISE_ORDER.filter((k) => counts.has(k)).map((key) => {
    const count = counts.get(key)!;
    if (key === "unassessed") {
      return { key, count, label: `${count} not separately assessed`, cls: "st-unassessed" };
    }
    const meta = STATUS[key];
    return { key, count, label: `${count} ${meta.label.toLowerCase()}`, cls: meta.cls };
  });
}

// The machine-checked badge (docs/mathematics.md §2.3, §11.4): derived at
// read time from an argument whose evidence is a check the Lean checker
// accepted. Not a seventh status; the six statuses are closed. The gloss says
// what the checker settles and what it does not.
export const MACHINE_CHECKED: Record<
  CheckKind,
  { label: string; glyph: string; gloss: string }
> = {
  proof: {
    label: "machine-checked proof", glyph: "⊢",
    gloss:
      "A Lean 4 proof of this claim's published formal statement has been checked by a machine against Mathlib at the pinned revision. The checker confirms the proof; the verdict beside it is still the steward's judgment of the claim as worded.",
  },
  disproof: {
    label: "machine-checked disproof", glyph: "⊢",
    gloss:
      "A Lean 4 disproof of this claim's published formal statement has been checked by a machine against Mathlib at the pinned revision. The checker confirms the disproof; the verdict beside it is still the steward's judgment of the claim as worded.",
  },
};

export function confidenceLabel(c: number): string {
  return c.toFixed(2).replace(/^0/, "·");
}

// Credence is the one number an assessment shows; every surface that shows
// it must say what it is. Verdict confidence and the other reading (§IV.2) are
// kept in the record and the API, not shown to readers.
export const CREDENCE_GLOSS =
  "Credence, from 0 to 1: the Steward's probability that the claim, as stated, is true. Stated only where a single number is an honest summary; normative and evaluative claims usually carry none.";

// Decomposition status — the backend stores this as a free-text column with four
// values (pending → processing → atomic | complete). The UI must not conflate
// "atomic" (decomposed and found irreducible) with "pending" (not yet looked at).
export type DecompositionState = "atomic" | "complete" | "processing" | "pending";

export function decompositionState(status: string): DecompositionState {
  if (status === "atomic" || status === "complete") return status;
  if (status === "processing") return "processing";
  return "pending";
}

// "Atomic" claims have finished decomposition with no subclaims; both the
// terminal statuses count, since a complete decomposition that produced no
// children is, in effect, atomic.
export function isAtomic(status: string): boolean {
  return status === "atomic" || status === "complete";
}

// Has the Steward actually processed this claim? Only then can "no subclaims"
// mean "irreducible" rather than "not looked at yet". A claim is processed if it
// carries a current assessment or its steward queue state has reached "done".
export function isProcessed(opts: { assessed: boolean; stewardState?: string }): boolean {
  return opts.assessed || opts.stewardState === "done";
}

// The decomposition section's caption when there are no rendered subclaims. The
// correction this encodes: under the Steward's importance budget most low-value
// claims are left queued, so an unprocessed claim with no children is NOT atomic
// — it simply hasn't been decomposed yet and very likely still will be. We only
// call a claim atomic once it has actually been processed and found irreducible.
export function decompositionNote(opts: {
  decompositionStatus: string;
  assessed: boolean;
  stewardState?: string;
}): string {
  if (opts.stewardState === "running") {
    return "This claim is being decomposed; its subclaims are still being worked out.";
  }
  if (isProcessed(opts)) {
    return isAtomic(opts.decompositionStatus)
      ? "This claim is atomic: it bottoms out in a bedrock fact, an open empirical question, or a value premise, and does not decompose further."
      : "This claim has been assessed but its decomposition is not yet recorded.";
  }
  return "This claim has not been assessed yet. Once its assessment is funded and runs, it may well decompose into subclaims.";
}

// The same state in the claim page's left rail, where the decomposition is
// summarised when there is one. A claim with no rendered subclaims shows a
// short label there, with the full sentence above as its gloss, instead of a
// section in the reading column that held one sentence.
export function decompositionRailState(opts: {
  decompositionStatus: string;
  assessed: boolean;
  stewardState?: string;
}): { label: string; note: string; gloss: string } {
  const gloss = decompositionNote(opts);
  if (opts.stewardState === "running") {
    return { label: "being decomposed…", note: "Its subclaims are being worked out now.", gloss };
  }
  if (isProcessed(opts)) {
    return isAtomic(opts.decompositionStatus)
      ? { label: "atomic", note: "Bottoms out here; no subclaims.", gloss }
      : { label: "not yet recorded", note: "Assessed, but no decomposition is on record.", gloss };
  }
  return { label: "awaits assessment", note: "Subclaims come with its first assessment.", gloss };
}

// Claim importance — how much it is worth spending scarce intelligence to get the
// claim right (roughly consequence-if-wrong × liveness), 0..1, a revisable
// judgment set by the Steward that orders its work queue. NOT mere graph
// centrality: an uncontested claim is low importance even when much depends on it,
// because getting a settled fact right is essentially free (#68). We bucket the
// continuous score into five named bands for display and keep the exact value for
// the tooltip. The default for an unjudged claim is 0.5, so a "notable" reading is
// not necessarily a deliberate judgment.
// The union keys are historical; the user-facing wording lives in `label`/`gloss`.
export type ImportanceLevel = "foundational" | "high" | "medium" | "low" | "peripheral";

export const IMPORTANCE_ORDER: ImportanceLevel[] = [
  "peripheral", "low", "medium", "high", "foundational",
];

export function importanceLevel(v: number): ImportanceLevel {
  if (v >= 0.85) return "foundational";
  if (v >= 0.65) return "high";
  if (v >= 0.45) return "medium";
  if (v >= 0.25) return "low";
  return "peripheral";
}

export const IMPORTANCE: Record<ImportanceLevel, { label: string; gloss: string }> = {
  foundational: { label: "central",  gloss: "consequential and genuinely contested: a live crux" },
  high:         { label: "major",    gloss: "real consequence within a domain, actively argued" },
  medium:       { label: "notable",  gloss: "a contested point in a live debate (also the default before judging)" },
  low:          { label: "minor",    gloss: "narrow or largely settled, cheap to get right" },
  peripheral:   { label: "settled",  gloss: "uncontested, so low even when much depends on it" },
};

// Minimum-importance bands for the browse/search filter. Each `min` is the lower
// bound of an importanceLevel() band, so e.g. "high" means "high or foundational".
// Kept in lockstep with importanceLevel()'s cut points above.
export type ImportanceFloor = "any" | "low" | "medium" | "high" | "foundational";

export const IMPORTANCE_FLOORS: { value: ImportanceFloor; label: string; short: string; min: number }[] = [
  { value: "any",          label: "Any importance", short: "Any",     min: 0 },
  { value: "low",          label: "Minor & up",     short: "Minor",   min: 0.25 },
  { value: "medium",       label: "Notable & up",   short: "Notable", min: 0.45 },
  { value: "high",         label: "Major & up",     short: "Major",   min: 0.65 },
  { value: "foundational", label: "Central",        short: "Central", min: 0.85 },
];

// URL band value → numeric floor passed to the API (0 = no constraint).
export function importanceFloorMin(value: string | undefined): number {
  return IMPORTANCE_FLOORS.find((f) => f.value === value)?.min ?? 0;
}

// Numeric floor → the band value, so a shared link round-trips back into the
// dropdown's selected option.
export function importanceFloorValue(min: number | undefined): ImportanceFloor {
  if (!min) return "any";
  let match: ImportanceFloor = "any";
  for (const f of IMPORTANCE_FLOORS) if (min >= f.min) match = f.value;
  return match;
}

// ---------------------------------------------------------------------------
// Effect on the parent claim — "what does this subclaim do to the claim above
// it", as distinct from "how verified is this subclaim". Colouring decomposition
// by a subclaim's own status is misleading: a *verified* subclaim on a
// `contradicts` edge is strong evidence AGAINST the parent, yet it would read as
// reassuring green. So we score every node by its effect on the ROOT claim,
// composing edge polarity down the tree (`contradicts` flips the sign) and
// combining it with how established the node itself is.
//
// "Unassessed" is its own state, NOT a flavour of "unsettled" (#189): a node
// the Steward has not reached yet says nothing about the claim, whereas an
// assessed-but-inconclusive node is itself a finding. Folding the two together
// biased the compass toward whichever side happened to be assessed first — a
// Supported claim whose in-favour side was still queued read as all-against.
// ---------------------------------------------------------------------------

export type Effect = "supports" | "against" | "uncertain" | "weak" | "unassessed";

export const EFFECT: Record<Effect, { label: string; cls: string; gloss: string }> = {
  supports:   { label: "in favour",  cls: "st-supported",    gloss: "established evidence that bears in favour of this claim" },
  against:    { label: "against",    cls: "st-contradicted", gloss: "established evidence that weighs against this claim" },
  uncertain:  { label: "inconclusive", cls: "st-inconclusive", gloss: "examined, and the evidence does not come down on either side" },
  weak:       { label: "unsettled",  cls: "st-unknown",      gloss: "assessed, but too little is known to move the needle either way" },
  unassessed: { label: "unassessed", cls: "st-unassessed",   gloss: "no assessment yet, so nothing here bears on this claim either way" },
};

// Reading order for the bar/legend: favour, inconclusive, against, unsettled,
// then the still-queued remainder. We deliberately do NOT lead with "verified"
// — the point is to stop the eye reading green-first when the green doesn't
// actually support the claim.
export const EFFECT_ORDER: Effect[] = ["supports", "uncertain", "against", "weak", "unassessed"];

// Which way a node's edge chain points, independent of any assessment: the
// direction it WOULD bear if it were established. For an unseeded unassessed
// node this is the only directional signal there is, so surfaces render it
// distinctly (hatched, lightened — a direction, never a verdict). A confident
// steward-seeded prior credence (#285) REFINES this — same unassessed state,
// same preliminary styling, but the tint now says where the seed points
// instead of merely where the edge does.
export type EffectLean = "for" | "against";

export const EFFECT_LEAN_ORDER: EffectLean[] = ["for", "against"];

export const EFFECT_LEAN: Record<EffectLean, { label: string; cls: string; gloss: string }> = {
  for: {
    label: "unassessed · edge for", cls: "st-supported",
    gloss: "Not yet assessed. Its edge points in favour of this claim: a direction, not a verdict.",
  },
  against: {
    label: "unassessed · edge against", cls: "st-contradicted",
    gloss: "Not yet assessed. Its edge points against this claim: a direction, not a verdict.",
  },
};

// ---------------------------------------------------------------------------
// Steward-seeded prior credence (#285). When a parent claim's Steward mints a
// subclaim it may seed a prior credence — its probability the subclaim is
// true — and a brief preliminary note. The subclaim STILL reads as
// unassessed: the seed never changes state, only how the unassessed node is
// tinted in scan-over-many surfaces (map, compass, tree). Only a confident
// seed colours anything; a mid-range prior is an honest "don't know yet" and
// renders exactly like an unseeded node.
// ---------------------------------------------------------------------------

export const SEED_LEANS_TRUE = 0.75;   // seed credence at/above: likely true
export const SEED_LEANS_FALSE = 0.25;  // seed credence at/below: likely false

// What a seed says about the node's OWN truth: +1 likely true, -1 likely
// false, 0 no confident signal. This is the map's tint (the map colours each
// claim by its own standing); the compass/tree compose it with edge polarity.
export function seedVerity(credence: number | null | undefined): -1 | 0 | 1 {
  if (credence == null) return 0;
  if (credence >= SEED_LEANS_TRUE) return 1;
  if (credence <= SEED_LEANS_FALSE) return -1;
  return 0;
}

// The mechanical "preliminary" label (#285): every surface that shows a seed
// says what it is, so it can never read as an assessment.
export const SEED_PRELIM_GLOSS =
  "Preliminary credence: the prior probability the parent claim's Steward gave this claim when creating it, pending this claim's own assessment. A seed, not a verdict; the claim is still unassessed.";

// Only `contradicts` reverses polarity. requires / supports / specifies /
// defines / assumes are all structurally affirmative edges (a failed
// assumption leaves the parent ill-posed, not argued-against, so it must not
// flip the sign).
function flipsPolarity(relation: string | null): boolean {
  return relation === "contradicts";
}

// sign: +1 if, walking from the root, this node ultimately bears in favour of
// the root; -1 if it bears against it. A node with no assessment scores
// "unassessed", never "weak" — pending is not a finding (#189, cf. #160's
// UNASSESSED_META for statuses).
function nodeEffect(status: string | null, sign: number): Effect {
  if (status == null) return "unassessed";
  const st = normalizeStatus(status);
  if (st === "inconclusive") return "uncertain";
  let truth = 0; // +1 established, -1 weighs against, 0 unknown
  if (st === "verified" || st === "supported") truth = 1;
  else if (st === "contradicted" || st === "doubtful") truth = -1;
  const contribution = sign * truth;
  if (contribution > 0) return "supports";
  if (contribution < 0) return "against";
  return "weak";
}

export interface ScoredNode {
  node: TreeNode;
  effect: Effect;
  // The structural direction of the node's edge chain toward the root — where
  // it would push if established. Carried for every node; it only drives
  // rendering where the effect is "unassessed".
  lean: EffectLean;
  // Where a confident steward-seeded prior says the node WOULD push the root
  // (#285): the seed's likely-truth composed with the edge chain's sign, so a
  // likely-FALSE premise on a supporting chain tints AGAINST even though its
  // edge leans for. Null when there is no seed, the seed is mid-range, or the
  // node is assessed (a real assessment supersedes any seed).
  seed: EffectLean | null;
}

function scoreNode(node: TreeNode, sign: number): ScoredNode {
  const effect = nodeEffect(node.assessment_status, sign);
  const verity = effect === "unassessed" ? seedVerity(node.seed_credence) : 0;
  return {
    node,
    effect,
    lean: sign < 0 ? "against" : "for",
    seed: verity === 0 ? null : sign * verity > 0 ? "for" : "against",
  };
}

// How an unassessed node is tinted (#285/#189): the seed's refined direction
// when a confident seed exists, the structural edge lean otherwise. Null for
// assessed nodes — their effect colours them solid.
export type UnassessedTint = "seed-for" | "seed-against" | "lean-for" | "lean-against";

export const UNASSESSED_TINT_ORDER: UnassessedTint[] = [
  "seed-for", "lean-for", "seed-against", "lean-against",
];

export const UNASSESSED_TINT: Record<
  UnassessedTint,
  { label: string; cls: string; gloss: string; seeded: boolean }
> = {
  "seed-for": {
    label: "unassessed · leans in favour", cls: "st-supported", seeded: true,
    gloss:
      "Not yet assessed, but the parent claim's Steward seeded it with a preliminary credence that would bear in favour of this claim: a hint pending its own assessment, not a verdict.",
  },
  "seed-against": {
    label: "unassessed · leans against", cls: "st-contradicted", seeded: true,
    gloss:
      "Not yet assessed, but the parent claim's Steward seeded it with a preliminary credence that would weigh against this claim: a hint pending its own assessment, not a verdict.",
  },
  "lean-for": { ...EFFECT_LEAN.for, seeded: false },
  "lean-against": { ...EFFECT_LEAN.against, seeded: false },
};

export function unassessedTintOf(s: ScoredNode): UnassessedTint | null {
  if (s.effect !== "unassessed") return null;
  return s.seed ? `seed-${s.seed}` : `lean-${s.lean}`;
}

// Flatten the decomposition (excluding the root) in outline order, tagging each
// node with its effect on the root claim.
export function decompositionEffects(root: TreeNode): ScoredNode[] {
  const out: ScoredNode[] = [];
  const walk = (node: TreeNode, sign: number) => {
    for (const child of node.children) {
      const childSign = flipsPolarity(child.relation_type) ? -sign : sign;
      out.push(scoreNode(child, childSign));
      walk(child, childSign);
    }
  };
  walk(root, 1);
  return out;
}

// The direct children only, each tagged with its effect on this claim. Surfaces
// that summarise a claim by its own top-level lines of reasoning (the compass,
// #204/#189) score these, rather than the whole recursive subtree.
export function topLevelEffects(root: TreeNode): ScoredNode[] {
  return root.children.map((child) =>
    scoreNode(child, flipsPolarity(child.relation_type) ? -1 : 1),
  );
}

export function effectCounts(scored: ScoredNode[]): Record<Effect, number> {
  const counts: Record<Effect, number> = {
    supports: 0, against: 0, uncertain: 0, weak: 0, unassessed: 0,
  };
  // A premise a label the reader reads has set aside, or one under an
  // argument it has set aside, is listed but not counted: the assessment at
  // that label does not rest on it.
  for (const s of scored) if (!s.node.set_aside && !s.node.argument_set_aside) counts[s.effect] += 1;
  return counts;
}

// Collapse a set of effects into a single net effect for an argument: which way,
// on balance, does this line of reasoning push the main claim? A genuine split
// reads as inconclusive; an argument with nothing established reads as unsettled;
// an argument nothing of which has been assessed reads as unassessed, so a
// still-queued line of reasoning never masquerades as an evaluated one (#189).
export function netEffect(counts: Record<Effect, number>): Effect {
  if (counts.supports > counts.against) return "supports";
  if (counts.against > counts.supports) return "against";
  if (counts.supports > 0 || counts.uncertain > 0) return "uncertain";
  if (counts.weak > 0) return "weak";
  return counts.unassessed > 0 ? "unassessed" : "weak";
}

export interface ArgumentGroup {
  id: string | null;
  name: string | null;
  stance: Stance | null;
  // The written form (issue #129): prose with [[claim:<id>]] links stating how
  // the subclaims combine. Null for the unnamed group and legacy label-only
  // arguments (render via hasClaimLinks to skip the latter).
  content: string | null;
  // The steward's evaluation (issue #173): verdict on the inference plus prose
  // naming the load-bearing premises. Null until the argument is evaluated.
  verdict: string | null;
  // The Steward's decisive mark (#540); false or null when not marked.
  decisive: boolean;
  evaluation: string | null;
  // On a quantity (§III.2): what the argument shows about the value, in place of
  // a for/against stance.
  shows: ValueShown | null;
  // The checker record when the argument is machine-checked (mathematics);
  // null for every other argument.
  leanCheck: LeanCheckSummary | null;
  // Inside a deployment with more than one label: the label the argument is
  // recorded at, and the label that has set it aside for its readers.
  label?: string;
  setAside?: SetAside;
  named: boolean;
  nodes: ScoredNode[];
  counts: Record<Effect, number>;
  net: Effect;
}

// Group scored subclaims by the argument their edge belongs to, preserving
// first-appearance order. The argument primitive is OPTIONAL: nodes with no
// named argument collect into a single unnamed group, so a decomposition that
// never names an argument still renders as a flat outline.
export function groupByArgument(scored: ScoredNode[]): ArgumentGroup[] {
  const groups: ArgumentGroup[] = [];
  const byId = new Map<string | null, ArgumentGroup>();
  for (const s of scored) {
    const id = s.node.argument_name ? s.node.argument_id : null;
    let g = byId.get(id);
    if (!g) {
      g = {
        id,
        name: s.node.argument_name ?? null,
        stance: s.node.argument_stance ?? null,
        content: s.node.argument_content ?? null,
        verdict: s.node.argument_verdict ?? null,
        decisive: s.node.argument_decisive === true,
        evaluation: s.node.argument_evaluation ?? null,
        shows: s.node.argument_shows ?? null,
        leanCheck: s.node.argument_lean_check ?? null,
        ...(id && s.node.argument_label ? { label: s.node.argument_label } : {}),
        ...(id && s.node.argument_set_aside ? { setAside: s.node.argument_set_aside } : {}),
        named: Boolean(s.node.argument_name),
        nodes: [],
        counts: { supports: 0, against: 0, uncertain: 0, weak: 0, unassessed: 0 },
        net: "weak",
      };
      byId.set(id, g);
      groups.push(g);
    }
    g.nodes.push(s);
    if (!s.node.set_aside) g.counts[s.effect] += 1;
  }
  for (const g of groups) {
    g.net = netEffect(g.counts);
    // Within an argument, the written form's reading order wins (#201).
    g.nodes = orderByMention(g.nodes, (s) => s.node.id, g.content);
  }
  return groups;
}

// How well answered a question is (constitution §II.5, §IV.2). Its own visual
// family, round and in ink, so it is never read as a claim's verdict: a
// question is answered, not affirmed or denied.
export const QUESTION_STANDING: Record<QuestionStanding, { label: string; glyph: string; def: string }> = {
  answered: {
    label: "Answered", glyph: "●",
    def: "The evidence establishes an answer.",
  },
  leaning: {
    label: "Leaning", glyph: "◐",
    def: "The evidence favors an answer without establishing it.",
  },
  open: {
    label: "Open", glyph: "○",
    def: "The evidence has been examined and leaves the leading answers level.",
  },
  ill_posed: {
    label: "Ill-posed", glyph: "⊘",
    def: "The question rests on a presupposition that is false.",
  },
  unknown: {
    label: "Unknown", glyph: "?",
    def: "Too little is known to say how well the question is answered.",
  },
};

export function isStanding(s: unknown): s is QuestionStanding {
  return typeof s === "string" && s in QUESTION_STANDING;
}

// A list's fidelity (constitution §II.6): whether it faithfully represents
// what it draws on under its stated criteria. Never "verified": the judgment
// is of the list, not of its entries, whose own verdicts show beside them.
export const LIST_FIDELITY: Record<ListFidelity, { label: string; glyph: string; def: string }> = {
  faithful: {
    label: "Faithful", glyph: "▣",
    def: "Every entry meets the criteria, every node the graph holds that meets them is on the list or accounted for, and the order and notes present them honestly.",
  },
  incomplete: {
    label: "Incomplete", glyph: "◫",
    def: "Entries that meet the criteria are known to be missing; the list says which.",
  },
  misleading: {
    label: "Misleading", glyph: "◩",
    def: "Its selection, order or framing would lead a reader to a conclusion its entries do not support.",
  },
  ill_specified: {
    label: "Ill-specified", glyph: "⊘",
    def: "Its criteria cannot be checked against, or quietly assert something contested.",
  },
};

export function isFidelity(s: unknown): s is ListFidelity {
  return typeof s === "string" && s in LIST_FIDELITY;
}

// A safety case's fidelity (constitution §II.6): the same four words every
// artifact carries, said of a case. It is how far the case can be relied on
// as a piece of work, and is neither the case's verdict nor the assessment of
// its conclusion.
export const CASE_FIDELITY_DEF: Record<ListFidelity, string> = {
  faithful:
    "The case's structure is accurate to the nodes it draws on, complete for its specification, current, and fair in what it selects and how it presents it.",
  incomplete: "Parts the case needs under its specification are known to be missing; the case says which.",
  misleading: "Its selection or presentation would lead a reader to a conclusion the nodes it draws on do not support.",
  ill_specified: "Its specification does not fix which system, deployment or standard the case is about, or quietly asserts something contested.",
};

// A safety case's verdict: whether the case establishes its conclusion to the
// standard in its specification. The burden is on the case, so there is no
// third word. It is a statement about the case and is never shown as the
// conclusion's status.
export const CASE_VERDICT: Record<CaseVerdict, string> = {
  established: "The case establishes its conclusion to this standard",
  not_established: "The case does not yet establish its conclusion to this standard",
};

export function isCaseVerdict(s: unknown): s is CaseVerdict {
  return typeof s === "string" && s in CASE_VERDICT;
}

export const CASE_FRAMEWORK: Record<string, string> = {
  assurance_2_cae: "Assurance 2.0, Claims, Arguments, Evidence",
  none: "No named framework",
};

// A model (constitution §II.6, #488): a gears-level account of how
// something works. Its fidelity is every artifact's, said of its
// description; the rest of its judgment says how the model fares. None of
// it is a verdict on a component, which keeps its own status.
export const MODEL_FIDELITY_DEF: Record<ListFidelity, string> = {
  faithful:
    "The description is the model as those who hold it hold it, neither weaker nor stronger, and presents the nodes it draws on as the graph holds them.",
  incomplete: "Parts of the model its specification covers are known to be missing from the description; the model's page says which.",
  misleading: "The description would lead a reader to a model its holders would not recognise, or to a conclusion what it draws on does not support.",
  ill_specified: "Its specification does not fix which model of which phenomenon this is, or quietly asserts something contested.",
};

// An artifact of no recurring kind (#1324): the four words said of a document.
export const OTHER_FIDELITY_DEF: Record<ListFidelity, string> = {
  faithful: "Accurate to what it draws on, complete for its specification, current, and fair in what it selects and how it presents it.",
  incomplete: "Something its specification covers is known to be missing; the page says what.",
  misleading: "Its selection, order or framing would lead a reader to a conclusion what it draws on does not support.",
  ill_specified: "Its specification does not say what belongs in it, or quietly asserts something contested.",
};

export const MODEL_ROLE: Record<ModelComponentRole, { label: string; plural: string; def: string }> = {
  mechanism: { label: "Mechanism", plural: "Mechanisms", def: "A causal or structural part the model posits." },
  assumption: { label: "Assumption", plural: "Assumptions", def: "What the model takes as given." },
  prediction: { label: "Prediction", plural: "Predictions", def: "What the model implies that could be checked." },
  scope_condition: { label: "Scope condition", plural: "Scope conditions", def: "Where the model is meant to apply." },
};

export const MODEL_COHERENCE: Record<ModelCoherence, { label: string; def: string }> = {
  coherent: { label: "Coherent", def: "Its gears fit together as the model is held." },
  strained: {
    label: "Strained",
    def: "Its gears fit only with an assumption the model does not state, or pull against each other somewhere.",
  },
  incoherent_as_held: { label: "Incoherent as held", def: "Two of its gears, as the model is held, cannot both hold." },
};

export const MODEL_ADEQUACY: Record<ModelHeadline, { label: string; def: string }> = {
  reliable: { label: "Reliable", def: "Its predictions hold in this regime, and it can be relied on there." },
  useful_approximation: {
    label: "Useful approximation",
    def: "Wrong in its details in this regime, and good enough for the use it is put to there.",
  },
  contested: { label: "Contested", def: "Informed judges disagree, on the evidence, about how well it does here." },
  poor: { label: "Poor", def: "Its predictions fail in this regime." },
  untested: { label: "Untested", def: "Nothing the graph holds shows how it does here." },
  superseded: { label: "Superseded", def: "Another model does what this one does, and better." },
};

export function isModelAdequacy(s: unknown): s is ModelHeadline {
  return typeof s === "string" && s in MODEL_ADEQUACY;
}

export const MODEL_RELATION: Record<ModelRelationWord, string> = {
  rival: "Rival",
  refines: "Refines",
  refined_by: "Refined by",
  special_case_of: "A special case of",
  has_special_case: "Has as a special case",
  variant_of: "A variant of",
  has_variant: "Has as a variant",
};

export const MODEL_ORIENTATION: Record<ModelOrientation, string> = {
  descriptive: "Describes how it works",
  prescriptive: "Describes how it was designed or is meant to work",
};

// A request's life and what came back from work on it (Part VII, Requests;
// the Researcher role). Every outcome is a complete one.
export const REQUEST_STATE: Record<RequestState, { label: string; def: string }> = {
  open:        { label: "Open",        def: "Open to anyone who can do what it asks." },
  addressed:   { label: "Open", def: "Open to work. A graph older than request addresses marked it so because it was asked of a particular party, named beside it." },
  in_progress: { label: "In progress", def: "Someone has taken it up." },
  met:         { label: "Met",         def: "Its keeper judged that the work met it." },
  declined:    { label: "Declined",    def: "Whoever it was asked of declined, or it was judged not worth doing; the reason is on the record." },
  withdrawn:   { label: "Withdrawn",   def: "Withdrawn by whoever filed it, or closed by its keeper, with the reason." },
  moot:        { label: "Moot",        def: "It no longer bears on anything the graph holds." },
};

export const REQUEST_OUTCOME: Record<RequestOutcome, { label: string; def: string }> = {
  met:           { label: "met",               def: "The work did what the request asked." },
  partly_met:    { label: "partly met",        def: "The work did part of what the request asked; the report says which." },
  negative:      { label: "negative result",   def: "The work was done properly and the evidence was not there, or pointed the other way." },
  cannot_be_met: { label: "cannot be met",     def: "The request cannot be met as asked, for the reason given." },
  declined:      { label: "declined",          def: "The request was flawed, moot, or could be met only by intrusion." },
  revise:        { label: "revise the request", def: "The work recommends asking for something different, and says what." },
};

// The mark for an argument about a quantity (§III.2), by what it shows about the
// value: = a figure, ≈ about a figure, ↔ a range, > < ≥ ≤ a side of a
// figure, and ? for an argument that bears on whether the value can be pinned
// down at all, which has no place on the axis.
export function showsMark(shows: ValueShown | null | undefined): { glyph: string; label: string } | null {
  if (!shows) return null;
  const r = shows.range;
  if (!r) return { glyph: "?", label: "bears on whether the value can be pinned down" };
  switch (r.side) {
    case "at": return { glyph: "=", label: "places the value at a figure" };
    case "about": return { glyph: "≈", label: "places the value about a figure" };
    case "between": return { glyph: "↔", label: "places the value within a range" };
    case "above": return r.inclusive
      ? { glyph: "≥", label: "places the value at or above a figure" }
      : { glyph: ">", label: "places the value above a figure" };
    case "below": return r.inclusive
      ? { glyph: "≤", label: "places the value at or below a figure" }
      : { glyph: "<", label: "places the value below a figure" };
  }
}
