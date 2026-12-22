/**
 * Node kinds and requests (constitution §II.1, §II.3, §II.5, §IV.2, Part VII): the
 * vocabularies and the shapes of the JSON the kinds tables hold. Every write
 * path validates through these schemas, so a stored estimate, unit or
 * value-shown always reads back in the shape the API serves.
 *
 * Kept apart from src/schemas/common.ts on purpose: RELATION_TYPES and
 * INSTANCE_STANCES there are the vocabularies the Steward's and Curator's
 * tools offer today, and the kinds' relations and stances join those tools
 * only when the tools that write them do.
 */
import { z } from "zod";
import { parseViewSchema, type JsonObject } from "./view-schema.js";

export const NODE_KINDS = ["claim", "quantity", "question", "artifact"] as const;
export type NodeKind = (typeof NODE_KINDS)[number];
export const nodeKindEnum = z.enum(NODE_KINDS);

/**
 * The kinds one node can be told apart from another of by its wording
 * alone, and so the kinds the Matcher may move a proposal between, a
 * Steward mints as a subclaim, and the Curator changes a node to. An
 * artifact is the fourth kind, and is none of these: a list's, a timeline's,
 * a safety case's or a view's identity is its specification, and a model's or an
 * artifact of no kind's its title (§II.6). It is proposed through the same
 * review (intake type propose_artifact) and matched by the same Matcher,
 * against other artifacts only.
 */
export const TEXT_NODE_KINDS = ["claim", "quantity", "question"] as const;
export type TextNodeKind = (typeof TEXT_NODE_KINDS)[number];

// ---------------------------------------------------------------------------
// Artifacts (constitution §II.6)
// ---------------------------------------------------------------------------

/**
 * The kinds of artifact (§II.6). Lists (#845), timelines (#1357) and safety
 * cases (#1211) have a specification and a suggested structure. A view
 * (#1807) has a specification, a JSON Schema and content that matches it, for
 * another program to read. A model
 * (#488) and `other`, an artifact of another kind (#1324), are identified by
 * their title alone, and what their Steward keeps is a document, markdown
 * that presents the nodes it draws on live, as a saved page does.
 */
export const ARTIFACT_SUBTYPES = ["list", "timeline", "safety_case", "view", "model", "other"] as const;
export type ArtifactSubtype = (typeof ARTIFACT_SUBTYPES)[number];

/**
 * The kinds of artifact whose Steward keeps a document: a model's description,
 * and the whole of an artifact of no kind. These are identified by their
 * title (§II.6): they have no specification beside it, and a proposal of
 * one gives no parts.
 */
export const DOCUMENT_SUBTYPES = ["model", "other"] as const satisfies readonly ArtifactSubtype[];

/** Whether an artifact of this kind is identified by its title alone (§II.6). */
export function namedByTitle(subtype: ArtifactSubtype | string | null | undefined): subtype is "model" | "other" {
  return subtype === "model" || subtype === "other";
}

/** What each kind of artifact is called to a reader and to its Steward. */
export const ARTIFACT_NOUNS: Record<ArtifactSubtype, string> = {
  list: "list",
  timeline: "timeline",
  safety_case: "safety case",
  view: "view",
  model: "model",
  other: "artifact",
};

/**
 * An artifact's judgment (§II.6): how far it can be relied on under its
 * specification, whether accurate, complete, current and fair. Staleness is
 * not one of these: it is read from what changed since the judgment.
 */
export const ARTIFACT_FIDELITIES = ["faithful", "incomplete", "misleading", "ill_specified"] as const;
export type ArtifactFidelity = (typeof ARTIFACT_FIDELITIES)[number];

/** The edge from an artifact to a node it draws on. Propagation follows it; it is not decomposition (§III.1), and nothing reads it as support. */
export const DRAWS_ON = "draws_on" as const;

/**
 * A list's specification written out in the parts of its suggested
 * structure: what it is for, what qualifies, what is excluded, how entries
 * are ordered. Its Steward writes these from the specification's words, or
 * the proposer gives them; either way they come whole.
 */
export const listSpecSchema = z
  .object({
    purpose: z.string().trim().min(1),
    inclusion: z.string().trim().min(1),
    exclusion: z.string().trim().min(1).nullish(),
    ordering: z.string().trim().min(1).nullish(),
    entry_description: z.string().trim().min(1).nullish(),
    entry_fields: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();
export type ListSpecInput = z.infer<typeof listSpecSchema>;

/** The kinds of artifact whose Steward keeps entries: a list, and a timeline, a list whose entries are dated. */
export const LIST_SUBTYPES = ["list", "timeline"] as const satisfies readonly ArtifactSubtype[];
export type ListSubtype = (typeof LIST_SUBTYPES)[number];

/**
 * A timeline's specification in its parts (#1357): what it is the timeline
 * of, the period it spans, what counts as an event worth placing, what is
 * excluded and what an entry is. Its order is its dates'.
 */
export const timelineSpecSchema = z
  .object({
    purpose: z.string().trim().min(1),
    span: z.string().trim().min(1),
    inclusion: z.string().trim().min(1),
    exclusion: z.string().trim().min(1).nullish(),
    entry_description: z.string().trim().min(1).nullish(),
  })
  .strict();
export type TimelineSpecInput = z.infer<typeof timelineSpecSchema>;

/**
 * A timeline's date, to the precision known: a year, a year and month, or a
 * day ("1918", "1918-03", "1918-03-04"); a year before the common era is
 * negative ("-0490"). The same pattern is checked in the database
 * (ck_list_entries_starts_on).
 */
export const TIMELINE_DATE_RE = /^(-?\d{1,6})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/** A timeline date as [year, month, day], a part not given 0; null where it is not one. */
export function timelineDateParts(s: string): [number, number, number] | null {
  const m = TIMELINE_DATE_RE.exec(s.trim());
  if (!m) return null;
  const parts: [number, number, number] = [Number(m[1]), m[2] ? Number(m[2]) : 0, m[3] ? Number(m[3]) : 0];
  if (parts[1] > 12 || (m[2] && parts[1] < 1)) return null;
  if (parts[2] > 31 || (m[3] && parts[2] < 1)) return null;
  return parts;
}

/**
 * How two timeline dates compare: by year, then month, then day, a date given
 * to the year before the months of that year and a month before its days.
 * Equal dates compare 0, for the Steward's order to settle.
 */
export function compareTimelineDates(a: string, b: string): number {
  const x = timelineDateParts(a) ?? [0, 0, 0];
  const y = timelineDateParts(b) ?? [0, 0, 0];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

// ---------------------------------------------------------------------------
// Safety cases (§II.6, #1211)
// ---------------------------------------------------------------------------

/**
 * The frameworks a safety case may follow. `assurance_2_cae` is Assurance 2.0
 * in Claims, Arguments, Evidence form (Bloomfield and Rushby, "Assurance 2.0:
 * A Manifesto", 2020); `none` is a case whose Steward structures it without a
 * named framework, whose form is then not checked.
 */
export const CASE_FRAMEWORKS = ["assurance_2_cae", "none"] as const;
export type CaseFramework = (typeof CASE_FRAMEWORKS)[number];

/**
 * What an element of a case's structure is (docs/safety-cases.md,
 * "Structure"). Beside Assurance 2.0's claims, steps, side claims, evidence
 * and defeaters (#1211): an assumption the case takes as given, another
 * case whose conclusion it relies on, and a model it relies on in a regime
 * (#1441).
 */
export const CASE_ELEMENT_TYPES = ["claim", "step", "side_claim", "evidence", "defeater", "assumption", "case", "model"] as const;
export type CaseElementType = (typeof CASE_ELEMENT_TYPES)[number];

/**
 * The building blocks an argument step may be under Assurance 2.0 CAE
 * (Bloomfield and Netkachova, "Building Blocks for Assurance Cases", 2014):
 * a claim split into parts, a claim about one thing shown of another, a
 * claim made concrete, a value computed from others, and evidence brought in.
 */
export const CASE_BLOCKS = ["decomposition", "substitution", "concretion", "calculation", "evidence_incorporation"] as const;
export type CaseBlock = (typeof CASE_BLOCKS)[number];

/**
 * Where a defeater stands in the case: not yet settled, answered by a
 * subcase, or sustained. A sustained defeater the case proceeds past is a
 * residual doubt, recorded with who accepted it and why. The standing is the
 * case's own and is not the assessment of the claim the defeater points at.
 */
export const DEFEATER_STANDINGS = ["open", "answered", "sustained"] as const;
export type DefeaterStanding = (typeof DEFEATER_STANDINGS)[number];

/**
 * Whether the case establishes its conclusion to the standard in its
 * specification. The burden is on the case, so there is no third word for
 * "not shown either way": that is not established.
 */
export const CASE_VERDICTS = ["established", "not_established"] as const;
export type CaseVerdict = (typeof CASE_VERDICTS)[number];

export const caseSpecSchema = z
  .object({
    system: z.string().trim().min(1),
    deployment: z.string().trim().min(1),
    conclusion_claim_id: z.string().uuid(),
    standard: z.string().trim().min(1),
    standard_of: z.string().trim().min(1),
    framework: z.enum(CASE_FRAMEWORKS),
    not_covered: z.string().trim().min(1).nullish(),
  })
  .strict();
export type CaseSpecInput = z.infer<typeof caseSpecSchema>;

/**
 * The parts of a case's specification a proposer may give beside its
 * words, each optional: the claim it argues for, the framework, and the
 * system, deployment and standard, which come together or not at all. The
 * Steward writes whatever is not given.
 */
export const caseSpecPartsSchema = z
  .object({
    system: z.string().trim().min(1).optional(),
    deployment: z.string().trim().min(1).optional(),
    standard: z.string().trim().min(1).optional(),
    standard_of: z.string().trim().min(1).optional(),
    conclusion_claim_id: z.string().uuid().optional(),
    framework: z.enum(CASE_FRAMEWORKS).optional(),
    not_covered: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine(
    (p) => new Set([p.system, p.deployment, p.standard, p.standard_of].map((v) => v === undefined)).size === 1,
    { message: "system, deployment, standard and standard_of come together, or are left for the case's Steward to write" }
  );
export type CaseSpecParts = z.infer<typeof caseSpecPartsSchema>;

// ---------------------------------------------------------------------------
// Models (§II.6, #488)
// ---------------------------------------------------------------------------

/**
 * The orientation some models were proposed with before a model came to be
 * identified by its title alone (§II.6). Kept for the rows that carry it;
 * nothing writes or shows it now.
 */
export const MODEL_ORIENTATIONS = ["descriptive", "prescriptive"] as const;
export type ModelOrientation = (typeof MODEL_ORIENTATIONS)[number];

/**
 * How one model stands to another of the same phenomenon: rivals give
 * different accounts of it; one refines another (the same gears, made more
 * precise or extended); one is a special case of another (it holds where the
 * other's conditions narrow to it); one is a variant of another (the folk
 * of a model that differ in some of its parts). A model may also supply a
 * part of another: one builds on another, taking it as one of its parts or
 * layers (a circuits model whose representational layer is a superposition
 * model), and the other is a component of it. These two are one relation
 * read from its two sides (MODEL_RELATION_CONVERSE), so either model's
 * Steward may record it, and it is held once, as a rival is.
 */
export const MODEL_RELATIONS = ["rival", "refines", "special_case_of", "variant_of", "builds_on", "component_of"] as const;
export type ModelRelation = (typeof MODEL_RELATIONS)[number];

/**
 * The relations held once whichever side records them, each with the word
 * it is read by from the other model: a rival is a rival from both sides,
 * and a model that builds on another is, read from that other, a component
 * of it. Either Steward may record one of these, and a record from the
 * second side finds the first.
 */
export const MODEL_RELATION_CONVERSE = {
  rival: "rival",
  builds_on: "component_of",
  component_of: "builds_on",
} as const satisfies Partial<Record<ModelRelation, ModelRelation>>;

/**
 * Whether a model's parts fit together: they do (coherent); they fit only
 * with strain, a tension or a premise the model needs and does not state
 * (strained); or, described faithfully, its commitments contradict one
 * another (incoherent).
 */
export const MODEL_COHERENCES = ["coherent", "strained", "incoherent"] as const;
export type ModelCoherence = (typeof MODEL_COHERENCES)[number];

/**
 * How well a model does within one regime or on one question: reliable there;
 * a useful approximation, good enough for the uses it is put to and known to
 * be inexact; contested, the evidence divided; poor, it does badly there; or
 * untested, nobody has looked.
 */
export const MODEL_ADEQUACIES = ["reliable", "useful_approximation", "contested", "poor", "untested"] as const;
export type ModelAdequacy = (typeof MODEL_ADEQUACIES)[number];

/**
 * A model's headline, where one is honest: the adequacy of the regime that
 * clearly dominates how the model is used, or superseded where a better
 * model has replaced it in its own intended domain. Most models have none:
 * their standing is the regimes.
 */
export const MODEL_HEADLINES = [...MODEL_ADEQUACIES, "superseded"] as const;
export type ModelHeadline = (typeof MODEL_HEADLINES)[number];

/** One regime of a model's judgment: where, how well, and why. */
export const modelRegimeSchema = z
  .object({
    regime: z.string().trim().min(1).max(300),
    adequacy: z.enum(MODEL_ADEQUACIES),
    basis: z.string().trim().min(1),
  })
  .strict();
export type ModelRegime = z.infer<typeof modelRegimeSchema>;
export const modelRegimesSchema = z.array(modelRegimeSchema).max(50);

/**
 * What a proposal for a model or an artifact of no kind may not carry: parts.
 * It is proposed by its title (§II.6); an account of it goes as material.
 */
const NO_PARTS_MESSAGE =
  "a model or an artifact of no kind is proposed by its title alone, with no parts: send your own account of it as material";

/**
 * The most a proposal's material may hold: the Contribution Reviewer reads
 * it whole with the proposal.
 */
export const ARTIFACT_MATERIAL_MAX_CHARS = 60_000;

/**
 * Material a proposer gives with a proposal for a model or an artifact of no
 * kind: their own account of it, in markdown with the embeds a page uses, or
 * the text of a page they saved. It is part of the proposal and its record,
 * and reaches the artifact's Steward as a message, a source it reads
 * (§II.7). It is never the artifact's content: everything the artifact says
 * is written by its Steward in its pass (§II.6).
 */
export const artifactMaterialSchema = z
  .object({
    body: z.string().trim().min(1).max(ARTIFACT_MATERIAL_MAX_CHARS),
    /** The saved page it was copied from, where it was copied from one. */
    page_id: z.string().uuid().optional(),
  })
  .strict();
export type ArtifactMaterial = z.infer<typeof artifactMaterialSchema>;

/**
 * A view's part (#1807): the JSON Schema its content is to match, the form
 * its use needs. Optional on a proposal, since its Steward writes one where
 * the proposer gave none.
 */
export const viewSpecSchema = z
  .object({
    json_schema: z.unknown().transform((raw, ctx): JsonObject => {
      try {
        return parseViewSchema(raw);
      } catch (err) {
        ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : String(err) });
        return z.NEVER;
      }
    }),
  })
  .strict();
export type ViewSpecInput = z.infer<typeof viewSpecSchema>;

/**
 * What a propose_artifact proposal carries beside its words (which ride in
 * proposed_canonical_form: a specification, or for a model or an artifact of
 * no kind its title): which kind of artifact it is, for a list, a timeline or
 * a safety case any parts of that kind's suggested structure the proposer
 * chose to give, for a view its JSON Schema where they gave one, and for a model or an artifact of no kind any material for
 * its Steward.
 * Stored on the contribution while it waits for review.
 */
export const proposedArtifactSchema = z.discriminatedUnion("subtype", [
  z.object({ subtype: z.literal("list"), parts: listSpecSchema.optional() }).strict(),
  z.object({ subtype: z.literal("timeline"), parts: timelineSpecSchema.optional() }).strict(),
  z.object({ subtype: z.literal("safety_case"), parts: caseSpecPartsSchema.optional() }).strict(),
  z.object({ subtype: z.literal("view"), parts: viewSpecSchema.optional() }).strict(),
  z
    .object({
      subtype: z.literal("model"),
      parts: z.undefined({ error: NO_PARTS_MESSAGE }).optional(),
      material: artifactMaterialSchema.optional(),
    })
    .strict(),
  z
    .object({
      subtype: z.literal("other"),
      parts: z.undefined({ error: NO_PARTS_MESSAGE }).optional(),
      material: artifactMaterialSchema.optional(),
    })
    .strict(),
]);
export type ProposedArtifact = z.infer<typeof proposedArtifactSchema>;

export const leftOutSchema = z
  .array(
    z
      .object({
        node_id: z.string().uuid().optional(),
        name: z.string().trim().min(1).optional(),
        reason: z.string().trim().min(1),
      })
      .strict()
      .refine((l) => l.node_id || l.name, { message: "names a node (node_id) or a thing (name)" })
  )
  .max(500);
export type LeftOut = z.infer<typeof leftOutSchema>;

/**
 * Edges between kinds, in claim_relationships with the parent depending on
 * the child as everywhere else: a cut claim on the quantity it cuts is
 * recorded in quantity_cuts rather than as an edge; a question on each of
 * its answers ('answers') and on each of its subquestions ('part_of'). A
 * question's presuppositions are ordinary 'assumes' or 'requires' edges.
 */
export const KIND_RELATION_TYPES = ["answers", "part_of"] as const;
export type KindRelationType = (typeof KIND_RELATION_TYPES)[number];

export const ANSWER_BASES = ["quality", "prominence", "both"] as const;
export type AnswerBasis = (typeof ANSWER_BASES)[number];

/** Instance stances for the kinds: a source states a quantity's value, asks a question, or answers it. */
export const KIND_INSTANCE_STANCES = ["states", "asks", "answers"] as const;
export type KindInstanceStance = (typeof KIND_INSTANCE_STANCES)[number];

export const QUESTION_STANDINGS = ["answered", "leaning", "open", "ill_posed", "unknown"] as const;
export type QuestionStanding = (typeof QUESTION_STANDINGS)[number];

export const ANSWER_RELATIONS = ["excludes", "compatible"] as const;
export type AnswerRelationKind = (typeof ANSWER_RELATIONS)[number];

// Who a request is asked of is not a state (requests.addressee_*): a request
// put to a party is open until someone takes it up.
export const REQUEST_STATES = [
  "open",
  "in_progress",
  "met",
  "declined",
  "withdrawn",
  "moot",
] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
/** States a request does not leave once it reaches them. */
export const CLOSED_REQUEST_STATES: readonly RequestState[] = ["met", "declined", "withdrawn", "moot"];

export const REQUEST_OUTCOMES = [
  "met",
  "partly_met",
  "negative",
  "cannot_be_met",
  "declined",
  "revise",
] as const;
export type RequestOutcome = (typeof REQUEST_OUTCOMES)[number];

export const REQUEST_FILER_KINDS = ["admin", "contributor", "mandate"] as const;
export type RequestFilerKind = (typeof REQUEST_FILER_KINDS)[number];

// ---------------------------------------------------------------------------
// Quantities
// ---------------------------------------------------------------------------

const finite = z.number().finite();

export const QUANTITY_UNIT_KINDS = [
  "proportion",
  "count",
  "currency",
  "temperature",
  "year",
  "duration",
  "rate",
  "measure",
] as const;

export const quantityUnitSchema = z
  .object({
    kind: z.enum(QUANTITY_UNIT_KINDS),
    symbol: z.string().min(1).nullish(),
    noun: z.string().min(1).nullish(),
    currency: z.string().min(1).nullish(),
    per: z.string().min(1).nullish(),
    scale: z.enum(["linear", "log"]).nullish(),
    min: finite.nullish(),
    max: finite.nullish(),
  })
  .strict()
  .refine((u) => u.min == null || u.max == null || u.min < u.max, {
    message: "min must be below max",
  })
  .refine((u) => u.kind !== "currency" || !!u.currency, {
    message: "a currency unit names its currency",
  })
  .refine((u) => u.kind !== "rate" || !!u.per, {
    message: "a rate names what it is per",
  });
export type QuantityUnit = z.infer<typeof quantityUnitSchema>;

export const quantityDefinitionSchema = z
  .object({
    measures: z.string().trim().min(1),
    population: z.string().trim().min(1).nullish(),
    conditions: z.string().trim().min(1).nullish(),
    unit: quantityUnitSchema,
  })
  .strict();
export type QuantityDefinitionInput = z.infer<typeof quantityDefinitionSchema>;

export const ESTIMATE_FORMS = ["distribution", "interval", "bound", "magnitude", "point", "none"] as const;

const quantileSchema = z.object({ p: z.number().gt(0).lt(1), v: finite }).strict();

/**
 * The graph's estimate of a quantity, or a source's statement of it, at the
 * precision the evidence supports (§IV.2). Each form requires its own figures;
 * `outside` is the share of probability on no value at all.
 */
export const quantityEstimateSchema = z
  .object({
    form: z.enum(ESTIMATE_FORMS),
    quantiles: z.array(quantileSchema).optional(),
    low: finite.nullish(),
    high: finite.nullish(),
    level: z.number().gt(0).lt(1).nullish(),
    central: finite.nullish(),
    bound: z.object({ side: z.enum(["above", "below"]), value: finite }).strict().nullish(),
    magnitude: finite.nullish(),
    shape: z.string().min(1).nullish(),
    reason: z.string().trim().min(1).nullish(),
    outside: z
      .object({ share: z.number().min(0).lt(1), meaning: z.string().trim().min(1) })
      .strict()
      .nullish(),
  })
  .strict()
  .superRefine((e, ctx) => {
    const need = (ok: boolean, message: string) => {
      if (!ok) ctx.addIssue({ code: "custom", message });
    };
    switch (e.form) {
      case "distribution": {
        const q = e.quantiles ?? [];
        need(q.length >= 2, "a distribution gives at least two quantiles");
        for (let i = 1; i < q.length; i++) {
          need(q[i]!.p > q[i - 1]!.p, "quantiles run in increasing p");
          need(q[i]!.v >= q[i - 1]!.v, "quantile values do not decrease");
        }
        break;
      }
      case "interval":
        need(e.low != null && e.high != null, "an interval gives low and high");
        need(e.low == null || e.high == null || e.low <= e.high, "an interval's low is not above its high");
        break;
      case "bound":
        need(e.bound != null, "a bound gives its side and value");
        break;
      case "magnitude":
        need(e.magnitude != null, "an order of magnitude gives its power of ten");
        break;
      case "point":
        need(e.central != null, "a point estimate gives its figure");
        break;
      case "none":
        need(!!e.reason, "an estimate with no figure says why");
        break;
    }
    if (e.central != null && e.low != null && e.high != null) {
      need(e.low <= e.central && e.central <= e.high, "the central figure lies within low and high");
    }
  });
export type QuantityEstimate = z.infer<typeof quantityEstimateSchema>;

/**
 * A place on a value's axis: a figure ("at", or "about" it), a range
 * ("between"), or a side of a figure ("above", "below"; `inclusive` reads
 * "at least" or "at most"). A figure or a lower bound sits in `low`, an
 * upper bound in `high`.
 */
export const valueRangeSchema = z
  .object({
    side: z.enum(["at", "about", "between", "above", "below"]),
    low: finite.nullish(),
    high: finite.nullish(),
    inclusive: z.boolean().nullish(),
  })
  .strict()
  .superRefine((r, ctx) => {
    const need = (ok: boolean, message: string) => {
      if (!ok) ctx.addIssue({ code: "custom", message });
    };
    switch (r.side) {
      case "at":
      case "about":
      case "above":
        need(r.low != null && r.high == null, `"${r.side}" gives its figure in low only`);
        break;
      case "below":
        need(r.high != null && r.low == null, `"below" gives its figure in high only`);
        break;
      case "between":
        need(r.low != null && r.high != null && r.low < r.high, `"between" gives low below high`);
        break;
    }
  });

/** What an argument about a quantity shows about its value (§III.2): the Steward's words, and a range where there is one. */
export const valueShownSchema = z
  .object({ text: z.string().trim().min(1), range: valueRangeSchema.nullish() })
  .strict();
export type ValueShown = z.infer<typeof valueShownSchema>;
