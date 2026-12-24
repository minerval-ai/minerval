// Mirrors the Minerval API (src/schemas/*). Kept hand-written for now; will be
// replaced by a client generated from the Fastify OpenAPI spec.

// The evidential ladder (constitution §IV.2, #524). How actively a claim is
// disputed is not a status: it is ClaimCore.contestation, shown beside it.
export type AssessmentStatus =
  | "verified" | "supported" | "inconclusive"
  | "doubtful" | "contradicted" | "unknown";

export type ClaimType =
  | "empirical_verifiable" | "empirical_derived" | "definitional"
  | "evaluative" | "causal" | "normative" | "mathematical";

// The two things a Lean checker can confirm about a published formal
// statement. "proof" establishes it; "disproof" refutes it.
export type CheckKind = "proof" | "disproof";

export type ClaimState =
  | "active" | "merged" | "deprecated" | "archived";

export type Stance = "for" | "against" | "neutral";

export type RelationType =
  | "requires" | "supports" | "contradicts"
  | "specifies" | "defines" | "assumes"
  // Across kinds (constitution §II.1, §II.5): a claim about which side of a figure
  // a quantity lies cuts that quantity (rare: most such statements are
  // estimates on the quantity itself); an answer answers a question; a
  // subquestion is part of a question.
  | "cuts" | "answers" | "part_of";

// Steward rating of a named argument's inference (issues #173, #540).
// How far does the conclusion follow IF the premises hold (#540)? A rating of
// the step, never of the conclusion: whether the premises hold is read from
// their own assessments.
export type ArgumentVerdict = "certain" | "likely" | "slight" | "none";

// What kind of document a source is. Mirrors the backend's one list,
// SOURCE_KIND_DESCRIPTIONS (src/schemas/common.ts).
export type SourceKind =
  | "dataset" | "official_statistics" | "transcript" | "treaty" | "court_record" | "legislation"
  | "journal_article" | "preprint" | "conference_paper" | "book" | "book_chapter" | "thesis"
  | "report" | "standard" | "news_article" | "opinion" | "press_release" | "blog_post"
  | "social_media_post" | "reference_work" | "broadcast" | "webpage" | "released_page" | "published_page" | "unknown";

/** A label that has set an edge or an argument aside for its own readers, with its reason. */
export interface SetAside {
  at: string;
  reason: string | null;
}

/** One label's importance or contestation for a node, where labels the reader reads hold their own. */
export interface ValueByLabel {
  label: string;
  value: number | null;
  in_effect: boolean;
}

export interface TreeNode {
  id: string;
  // Inside a deployment with more than one label: the label the edge into
  // this node is recorded at, and its argument's; and where a label the
  // reader reads has set either aside, which label and why.
  label?: string;
  argument_label?: string;
  set_aside?: SetAside;
  argument_set_aside?: SetAside;
  // Only where more than one judgment of the node, or evaluation of the
  // argument it sits under, is in force for the reader: how many.
  judgments_in_force?: number;
  argument_evaluations_in_force?: number;
  text: string;
  claim_type: ClaimType;
  state: ClaimState;
  depth: number;
  relation_type: RelationType | null;
  reasoning: string | null;
  confidence: number | null;
  assessment_status: AssessmentStatus | null;
  assessment_confidence: number | null;
  // Credence that this node's claim is true (#238); null where the Steward
  // stated none (the omission is information, constitution §IV.2). Optional so
  // a frontend deploy ahead of the API degrades to no figure.
  assessment_credence?: number | null;
  // Steward-seeded prior credence (#285): the parent claim's Steward's
  // preliminary probability that this claim is true, recorded when the
  // subclaim was minted. The API serves it only while the node has NO current
  // assessment — the node still reads as unassessed; a confident seed merely
  // tints it in scan surfaces (hatched, preliminary-styled, never a verdict).
  seed_credence?: number | null;
  // What examination the node has had (#543), in the short form a row
  // carries: whether a judgment of it is in force, whatever its kind, and
  // what that judgment was made on beyond public evidence. Optional while
  // API deploys race the frontend.
  coverage?: CoverageRow;
  argument_id: string | null;
  argument_name: string | null;
  argument_stance: Stance | null;
  // The argument's written form (issue #129): brief prose with inline
  // [[claim:<uuid>]] references stating how the grouped subclaims combine to
  // bear on the claim. Optional while API deploys race the frontend.
  argument_content?: string | null;
  // The steward's evaluation of the argument (issue #173): whether the
  // inference goes through granting its premises, and (in the prose) which
  // premises bear the weight, with the same inline [[claim:<uuid>]] links as
  // the written form. Null until the steward has evaluated the argument;
  // optional while API deploys race the frontend.
  argument_verdict?: ArgumentVerdict | string | null;
  // The Steward's decisive mark (§III.2, #540): the argument settles its
  // conclusion as its premises now stand. Optional while API deploys race
  // the frontend.
  argument_decisive?: boolean | null;
  argument_evaluation?: string | null;
  // The checker record behind a machine-checked argument (mathematics): the
  // argument's evidence is a lean_checks row the checker accepted. Threaded
  // onto each of the argument's edges like the other argument_* fields.
  argument_lean_check?: LeanCheckSummary | null;
  // Kinds (constitution §II.1, §II.5). A quantity node carries its estimate and
  // unit for the map's chip, a question its standing; an argument about a
  // quantity carries what it shows about the value in place of a for/against
  // stance.
  node_kind?: NodeKind;
  // An artifact (constitution §II.6): which one, its fidelity, and a safety
  // case's verdict, which is not a status. Present only on an artifact.
  artifact_subtype?: ArtifactSubtype | null;
  fidelity?: ListFidelity | string | null;
  case_verdict?: CaseVerdict | null;
  /** A model's headline, where its Steward gave one. */
  model_headline?: ModelHeadline | null;
  estimate?: QuantityEstimate | null;
  unit?: QuantityUnit | null;
  standing?: QuestionStanding | null;
  argument_shows?: ValueShown | null;
  // Mathematics, for the map and the tree (docs/mathematics.md §8.3): the
  // amount of a live bounty on this claim, whether a machine-checked proof or
  // disproof of its published statement exists, and whether a published
  // formal statement exists at all. Optional so a tree served by an API that
  // predates the fields degrades to unmarked nodes.
  bounty_micro_usd?: number | null;
  checked?: CheckKind | null;
  formal?: boolean;
  children: TreeNode[];
  // A repeated occurrence of a shared subclaim: its children are rendered at
  // the node's first occurrence in the response, not duplicated here.
  subtree_collapsed?: boolean;
  // The API's node cap dropped some of this node's children.
  children_truncated?: boolean;
}

export interface Assessment {
  id: string;
  status: AssessmentStatus;
  // Verdict confidence: how sure the Steward is that `status` is the right
  // reading of the evidence. NOT the probability that the claim is true — a
  // claim can be confidently inconclusive. Kept for the record and the API,
  // not shown to readers, who took it for a credence.
  confidence: number;
  // The other reading (§IV.2): the status the evidence could otherwise be read
  // as, where the Steward named one; null where none was named. In the API
  // for callers; not shown on the page. Optional while deploys race.
  alternative_status?: AssessmentStatus | null;
  // Credence: the Steward's probability that the claim, as stated, is true.
  // Null where one number would be false precision (normative/evaluative
  // claims, entangled composites) — constitution §III.2. Optional while API
  // deploys race the frontend.
  claim_credence?: number | null;
  // Reader-facing body shown front-and-centre. The API falls back to
  // reasoning_trace for assessments written before the summary/reasoning split,
  // so this is always populated.
  summary: string;
  reasoning_trace: string;
  // DEPRECATED (#160): nothing in the pipeline ever computes this — the column
  // defaults to {} and reassessment carries the empty value forward. Do not
  // render it; the decomposition compass derives the real breakdown from the
  // tree. Kept in the type because the API still returns the field.
  subclaim_summary: Record<string, number>;
  assessed_at: string;
  // Raw API id of the model that produced the assessment (#294), e.g.
  // "claude-opus-5-6". Null/absent for assessments written before the model
  // was recorded — render the date alone, no dangling separator. Optional
  // while API deploys race the frontend.
  model?: string | null;
  // The agent run that wrote this verdict (/runs/:id); null when unlinked.
  run_id?: string | null;
  // The retired label ("contested", "unsupported") a migration carried this
  // status over from (#524, #848). Set only until the node is re-judged: the
  // status is provisional, not a finding. Null/absent otherwise.
  relabeled_from?: string | null;
  // Funding disclosure (§VI.3): present when this assessment was paid work —
  // a user's assessment order or a named grant. Stamped mechanically by the
  // API; absent for ordinary system work.
  // Developer disclosure (#534): present when the claim names the developer
  // of the model that assessed it (computed by the API from the recorded
  // model and the claim's words; `matched` is what named it). Absent otherwise.
  developer_disclosure?: {
    developer: string;
    model: string;
    matched: string[];
  } | null;
  // The funding disclosure (§VI.3). A mandate is named by its neutral title
  // and linked to its page, where its funder and their declared stake are.
  funding?: {
    type: "grant" | "user_order" | "job";
    label: string;
    mandate?: { id: string; title: string };
    /** A stake the owner of the private graph that paid declared (§VIII.5). */
    stake?: string;
  } | null;
}

export interface ClaimCore {
  id: string;
  // A claim about a proposition, a claim about a quantity's value, or a
  // question (constitution §II.1, §II.5). Absent means "claim": every node an API
  // served before kinds existed was a proposition.
  kind?: NodeKind;
  text: string;
  claim_type: ClaimType;
  state: ClaimState;
  decomposition_status: string;
  // How load-bearing the claim is (0..1), set by the Steward. Orders the work
  // queue: important claims are assessed and decomposed first under a budget.
  importance: number;
  // How actively the claim is disputed or consulted (0..1), set by the Steward
  // beside importance; null until judged. Not a status: the claim page shows
  // it next to the verdict (disputeMeta in lib/ontology.ts). Optional while
  // API deployments predating #524 omit it.
  contestation?: number | null;
  // Steward work-queue lifecycle: pending → running → done | error. A claim that
  // has never reached "done" (and has no assessment) is an unprocessed stub, not
  // an irreducible atom.
  steward_state?: string;
  // What the last finished Steward pass concluded (#1027): a new assessment,
  // a logged decision that the one in force stands, a pause, or no
  // conclusion. stewarded_at moves when a pass starts and says nothing of
  // how it ended. Null when no pass has reported one.
  last_pass?: { kind: string; summary: string; ended_at: string } | null;
  // The domain tags that select skills and tools (docs/mathematics.md §2.1):
  // a theorem is `mathematical` in type and carries "mathematics" here. Empty
  // when the API omits the column.
  domains?: string[];
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RetiredArgumentItem {
  id: string;
  name: string | null;
  stance: Stance;
  retired_at: string | null;
  reason: string | null;
  // The argument it was merged into, when the Curator merged it (§II.9).
  merged_into: string | null;
}

export interface ArgumentItem {
  id: string;
  name?: string | null;
  stance: Stance;
  content: string;
  created_by: string;
  created_at: string;
  // Steward evaluation of the inference (issue #173); null until judged.
  verdict?: ArgumentVerdict | string | null;
  decisive?: boolean | null;
  evaluation?: string | null;
  // What an argument about a quantity shows about its value (§III.2).
  shows?: ValueShown | null;
  // The checker record when this argument is a machine-checked proof or
  // disproof (docs/mathematics.md §2.3); null or absent otherwise.
  lean_check?: LeanCheckSummary | null;
}

// --- source provenance (#286) ---------------------------------------------
// What the Steward concluded from opening one instance's source against the
// claim. `support` is whether the source's OWN evidence bears the assertion
// it makes, never whether the claim is true. `quote_check` is mechanical:
// whether the recorded passage is present in the stored text of the source.
export type InstanceSupport =
  | "supports"
  | "overstates"
  | "understates"
  | "asserts_without_evidence"
  | "evidence_not_shown"
  | "contradicts_own_evidence"
  | "unclear";
export type QuoteCheck = "verbatim" | "normalized_match" | "elided_match" | "not_found" | "no_stored_content";

// A stake recorded for a source (§IV.1): who has it and what it is. A fact
// about the source, never a finding against it: what the source says is
// evidence, and each claim's Steward weighs it knowing the stake. `claim_id`
// is null when the record holds for the source as a whole.
export interface SourceInterest {
  party: string;
  stake: string;
  claim_id: string | null;
  recorded_at: string;
}

export interface InstanceReading {
  support: InstanceSupport;
  deployment: string | null;
  note: string | null;
  quote_check: QuoteCheck;
  worth_reading: boolean;
  worth_reading_reason: string | null;
  source_read: boolean;
  read_at: string;
}

// The Steward's account of what the claim's support rests on. Shown to
// readers only when `material`; kept for the audit trail otherwise.
export interface SourceMapSummary {
  summary: string;
  material: boolean;
  sources_considered: number;
  sources_read: number;
  edges_recorded: number;
  mapped_by: string;
  mapped_at: string;
}

export type ProvenanceRelation =
  | "repeats"
  | "derives_from"
  | "reanalyzes"
  | "republishes"
  | "cites_as_evidence"
  | "responds_to";
export type ProvenanceFidelity =
  | "faithful"
  | "strengthened"
  | "weakened"
  | "distorted"
  | "misattributed"
  | "unclear";

// One source's assertion of the claim (an instance) drawing on a document.
export interface ProvenanceEdge {
  id: string;
  from_instance_id: string;
  to_source: { id: string; title: string; url: string | null };
  to_instance_id: string | null;
  relation_type: ProvenanceRelation;
  fidelity: ProvenanceFidelity;
  evidence: string;
  reasoning: string;
  confidence: number;
  target_read: boolean;
  created_by: string;
}

// A relation between two documents that holds whatever claim is traced.
export interface SourceRelationship {
  id: string;
  parent_source: { id: string; title: string; url: string | null };
  child_source: { id: string; title: string; url: string | null };
  relation_type: "shares_authorship" | "republishes" | "version_of";
  reasoning: string;
  confidence: number;
}

/**
 * How a source stands to the claim (src/schemas/common.ts INSTANCE_STANCES):
 * it asserts it, asserts its negation, states it as an open question, or only
 * refers to it (cites it, reports the debate). Posing and mentioning take no
 * side; a mention is shown apart from the voices that take a position.
 */
export type InstanceStance = "affirms" | "denies" | "poses" | "mentions" | "qualifies" | "gives_probability";

export interface Instance {
  id: string;
  source_id: string;
  verbatim_text: string;
  context: string | null;
  // The Extractor's confidence that the passage states a genuine, well-formed
  // claim (see src/workers/url-extraction.ts). NOT the Matcher's match
  // confidence, which is currently not persisted on the instance.
  confidence: number;
  source_title: string;
  source_url: string | null;
  source_type?: SourceKind;
  // Which side the source takes on the canonical claim; absent when the API
  // predates the field.
  stance?: InstanceStance;
  speaker?: string | null;
  publication?: string | null;
  source_date?: string | null;
  link?: string | null;
  // The source document's own record (what its page shows): authors,
  // publisher, publication date and DOI. Absent from an API that predates
  // them; null or empty where the source has none.
  source_authors?: string[];
  source_publisher?: string | null;
  source_published_date?: string | null;
  source_doi?: string | null;
  // The Steward's reading of this source (#286); null or absent until one
  // has been recorded.
  reading?: InstanceReading | null;
  // The interest recorded for this instance's source on this claim: the
  // claim's own record where there is one, else the source-wide one. Null or
  // absent when none is recorded.
  source_interest?: SourceInterest | null;
  // The Steward's chosen position (1 first); null follows the default order.
  // The API already serves instances in reading order, so the page renders
  // them as they come and never re-sorts by when they were recorded.
  display_rank?: number | null;
  // Who recorded it, and whether the claim's Steward has reviewed it
  // (§VII.4). Absent from an API that predates them.
  recorded_by?: string;
  reviewed?: boolean;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  // Whether the page marks it as not yet reviewed: unreviewed, on a claim
  // that is assessed. A claim not yet assessed marks none.
  marked_unreviewed?: boolean;
}

export interface TrajectoryPoint {
  status: AssessmentStatus;
  confidence: number;
  assessed_at: string;
  is_current: boolean;
  trigger: string | null;
}

// A claim that depends on THIS claim — a reverse decomposition edge. `relation_type`
// describes how the dependent uses this claim (e.g. it `requires` it as a premise).
// This is the data that fills the right margin on a claim page.
// A lateral link (#436): a claim that is neither premise nor conclusion of
// this one, but that a reader would want beside it, with the reason.
export type ClaimLinkKind = "related" | "rival_explanation" | "counterpart_position";

export interface RelatedClaim {
  link_id: string;
  kind: ClaimLinkKind;
  reasoning: string;
  created_by: string;
  created_at: string;
  id: string;
  text: string;
  claim_type: ClaimType;
  assessment_status: AssessmentStatus | null;
  // Only where more than one judgment of the node is in force for the reader: how many.
  judgments_in_force?: number;
  assessment_confidence: number | null;
  assessment_credence: number | null;
}

export interface DependentClaim {
  id: string;
  // Only where more than one judgment of the node is in force for the reader: how many.
  judgments_in_force?: number;
  text: string;
  claim_type: ClaimType;
  relation_type: RelationType;
  // Why the dependent leans on this claim: the edge's reasoning text (#199).
  // Optional so a frontend deploy ahead of the API degrades to no note.
  reasoning?: string | null;
  assessment_status: AssessmentStatus | null;
  assessment_confidence: number | null;
  // Credence for the dependent claim (#238); same optionality as above.
  assessment_credence?: number | null;
  // Mathematics marks for the map's dependents band; see TreeNode.
  bounty_micro_usd?: number | null;
  checked?: CheckKind | null;
  formal?: boolean;
  // Kinds: a dependent that cuts this quantity says where (relation "cuts").
  node_kind?: NodeKind;
  // An artifact (constitution §II.6): which one, its fidelity, and a safety
  // case's verdict, which is not a status. Present only on an artifact.
  artifact_subtype?: ArtifactSubtype | null;
  fidelity?: ListFidelity | string | null;
  case_verdict?: CaseVerdict | null;
  /** A model's headline, where its Steward gave one. */
  model_headline?: ModelHeadline | null;
  cut?: { direction: "above" | "below"; value: number } | null;
}

// --- contribution record (#171) ---------------------------------------------

// One exchange in a claim's public contribution record: what a contributor
// submitted, the reviewer's decision and reasoning, and any appeal and
// arbitration that followed. The constitution's Burden of Engagement makes
// the exchange part of the claim's public record; it renders as history,
// separate from the assessment prose (which never absorbs contributor
// dialogue).
export interface ContributionExchange {
  contribution: {
    id: string;
    contributor: { id: string; display_name: string };
    contribution_type: string;
    content: string;
    evidence_urls: string[];
    submitted_at: string;
    review_status: string;
  };
  review: {
    id: string;
    decision: string; // accept | reject | escalate
    reasoning: string;
    confidence: number | null;
    policy_citations: string[];
    reviewed_at: string;
    reviewed_by: string;
  } | null;
  appeal: {
    id: string;
    appellant: { id: string; display_name: string };
    appeal_reasoning: string;
    submitted_at: string;
    status: string; // pending | resolved | pending_human
  } | null;
  arbitration: {
    id: string;
    outcome: string; // uphold_original | overturn | modify | mark_contested | human_review
    decision: string;
    reasoning: string;
    consensus_achieved: boolean | null;
    human_review_recommended: boolean;
    arbitrated_at: string;
    arbitrated_by: string;
  } | null;
}

// The Steward-seeded prior on an unassessed claim (#285): the prior credence
// and brief preliminary note the PARENT claim's Steward recorded when it
// minted this claim as a subclaim. Served by the API only while the claim has
// no current assessment; `seeded_by` names the authoring claim so the UI can
// apply the "preliminary, pending this claim's own assessment" label
// mechanically. Never a substitute for an Assessment.
export interface ClaimSeed {
  credence: number | null;
  note: string | null;
  seeded_by: { id: string; text: string } | null;
}

// The claim a read was addressed to when it has been merged into another
// (#884): the API answers with the survivor's record and says so here.
// `stance_relation` is `opposed` when the absorbed claim was the survivor's
// negation, so the survivor's verdict reads the other way round for it.
export interface ResolvedFrom {
  id: string;
  canonical_form: string;
  stance_relation: "same" | "opposed" | null;
  merged_at: string | null;
}

/**
 * What has changed under a node's judgment in force since it was written
 * (#566): counts of the premises judged again, added or removed, the sources
 * added or removed, and the notices (corrections, retractions) on its
 * sources. `recorded: false` means the judgment predates the record, so
 * nothing is known either way and the counts are absent; `note` says so.
 */
export interface SinceAssessed {
  recorded: boolean;
  changed: boolean | null;
  note?: string;
  premises_rejudged?: number;
  // Of those, the ones whose verdict is not the one the judgment was made
  // against. Absent from an API that predates it.
  premises_moved?: number;
  premises_added?: number;
  premises_removed?: number;
  sources_added?: number;
  sources_removed?: number;
  source_events?: number;
}

/**
 * The whole record behind `since_assessed` (GET /claims/:id/judgment-inputs),
 * as much of it as the claim page reads: which premises changed and how.
 * `verdict_then` and `verdict_now` are a claim's status or a question's
 * standing, null for a quantity or for no judgment.
 */
export interface JudgmentInputs {
  recorded: boolean;
  premises: Array<{
    node_id: string;
    relation: string;
    state: "unchanged" | "rejudged" | "removed";
    moved?: boolean;
    text?: string | null;
    verdict_then?: string | null;
    verdict_now?: string | null;
  }>;
  premises_added: Array<{
    node_id: string;
    relation: string;
    text?: string | null;
    verdict_now?: string | null;
  }>;
}

/**
 * What examination a node has had (#543), read from the record and never set
 * by hand, as a read of one node serves it. `examined` is whether a judgment
 * of the node is in force; false is not a finding either way, and `note`
 * then says so. `on` lists what that judgment was made on:
 * `public_evidence`, and `evidence_not_shown` when a source it was made
 * against had been read as reporting a result from evidence it has not
 * published. The list may gain values, so it is typed as strings.
 */
export interface Coverage {
  examined: boolean;
  on: string[];
  note?: string;
}

/**
 * The same on a node of a tree, in the API's short form: `on` lists only
 * what the judgment was made on beyond public evidence, and is absent when
 * there is nothing beyond it.
 */
export interface CoverageRow {
  examined: boolean;
  on?: string[];
}

/**
 * One current version of a node's judgment, where a deployment holds
 * material at more than one label (docs/architecture.md, "A judgment at
 * each label"): the label it was made at, the judgment itself in the fields
 * its kind has, whether it is in force for this reader, and what it was
 * made beside. The public graph serves none.
 */
/** A label's record that it examined a node and left the judgment it reads standing. Not a judgment. */
export interface LeftStanding {
  label: string;
  examined_at: string;
  run_id: string | null;
  reasoning: string;
  judgments: Array<{ label: string; replaced: boolean }>;
  /** One of them has been replaced, or a label it reads has a judgment made since. */
  open_again: boolean;
}

export interface NodeVersion {
  id: string;
  label: string;
  in_force: boolean;
  assessed_at: string;
  made_beside: Array<{ label: string; replaced: boolean }>;
  versions_since: string[];
  made_against_earlier: boolean;
  // What this judgment was made on, said to the reader, and what has changed beneath it since.
  coverage?: Coverage | null;
  since_assessed?: SinceAssessed | null;
  model?: string | null;
  run_id?: string | null;
  // A claim's assessment.
  status?: AssessmentStatus;
  confidence?: number | null;
  alternative_status?: AssessmentStatus | null;
  claim_credence?: number | null;
  summary?: string | null;
  reasoning_trace?: string | null;
  // A quantity's estimate.
  estimate?: unknown;
  work?: string | null;
  // A question's assessment.
  standing?: string;
  favored_answer_ids?: string[];
  incomplete?: string | null;
}

export interface ClaimDetail {
  // Present when the id asked for was merged into this claim (#884).
  resolved_from?: ResolvedFrom | null;
  claim: ClaimCore;
  // Only where the deployment holds material at more than one label: the
  // versions of the node's judgment this reader may read, those in force
  // first. Absent on the public graph.
  versions?: NodeVersion[];
  // Where a label the reader reads examined the node and left another
  // label's judgment standing, and the labels the reader reads at which the
  // node has been neither judged nor examined. Absent where there are none.
  left_standing?: LeftStanding[];
  not_examined_at?: string[];
  // Only where the node is the public graph's, read through a mirror.
  mirrored?: { public_graph_as_of: string | null; public_page_url: string | null } | null;
  assessment: Assessment | null;
  // Beside the judgment and present where there is none; absent when the API
  // predates the field.
  coverage?: Coverage | null;
  // Beside the judgment, whichever kind keeps it; absent when the node has
  // none in force or the API predates the field.
  since_assessed?: SinceAssessed | null;
  // Which premises moved, read only when `since_assessed` says something
  // did (lib/since-assessed.ts); absent otherwise.
  judgment_inputs?: JudgmentInputs | null;
  subclaim_count: number;
  // A pass on the node under way where the reader is; absent when the API
  // predates the field.
  assessment_under_way?: AssessmentUnderWay | null;
  // Steward-seeded prior (#285); absent when the claim is assessed, unseeded,
  // or the API predates the field.
  seed?: ClaimSeed | null;
  tree?: TreeNode;
  arguments?: ArgumentItem[];
  // Arguments its Steward retired or the Curator merged away (#741, #541),
  // each with its reason; their pages keep the record.
  retired_arguments?: RetiredArgumentItem[];
  instances?: Instance[];
  // Source provenance (#286): the Steward's account of what the support
  // rests on, the dependencies recorded between instances and the documents
  // they draw on, and the relations among those documents. Absent or empty
  // when the API predates the fields or nothing has been recorded.
  source_map?: SourceMapSummary | null;
  provenance_edges?: ProvenanceEdge[];
  source_relationships?: SourceRelationship[];
  dependents?: DependentClaim[];
  // Lateral links (#436); absent when the API predates the field.
  related?: RelatedClaim[];
  trajectory?: {
    current: TrajectoryPoint | null;
    history: TrajectoryPoint[];
    total_assessments: number;
    status_transitions: number;
  };
  // The public contribution record (#171); absent when the API predates the
  // /claims/:id/record endpoint or the fetch fails.
  record?: ContributionExchange[];
  // Views stated to the graph directly on this node (constitution §II.7),
  // newest first, earlier statements of a speaker included; absent when the
  // API predates them or the fetch fails.
  stated_views?: StatedView[];
  // Topic tags (#272) with the provenance of each; empty when the API omits
  // them or none has been attached yet.
  tags?: ClaimTag[];
  // Notable findings noted on this claim (#394); empty when the API omits
  // the route or nothing has been noted.
  findings?: Finding[];
  // --- mathematics (docs/mathematics.md §11.1) ------------------------------
  // The published formal statement, the derived machine-checked badge, the
  // bounty pinned to the statement, the house solver's attempts, and the
  // prize claims filed. The API loader defaults each to null or empty when
  // the route omits it, so every section renders nothing before the API
  // serves the field.
  formalization: FormalizationSummary | null;
  verification: VerificationSummary | null;
  bounty: BountySummary | null;
  attempts: AttemptSummary[];
  prize_claims: PrizeClaimSummary[];
  // Research runs (#298); absent or empty until the API serves them.
  research_runs?: ResearchRunSummary[];
  /** The claim's provenance read from its origins down (#507); absent until the API serves it. */
  provenance_story?: ProvenanceStory | null;
  // --- kinds (constitution §II.1, §II.5) -----------------------------------------
  /** A quantity's definition, the graph's estimate, the estimates sources state, and the readings that bear on it. */
  quantity?: QuantityDetail | null;
  /** A claim about which side of a figure a quantity lies: the quantity, and where. Its credence must agree with that estimate. */
  threshold_of?: ThresholdOf | null;
  /** A question's standing, presuppositions, subquestions, answers and instances. */
  question?: QuestionDetail | null;
  /** A list's specification, entries, what it left out, its fidelity and whether it is stale (constitution §II.6). */
  list?: ListDetail | null;
  /** A timeline's specification, dated entries, what it left out, its fidelity and whether it is stale (constitution §II.6, #1357). */
  timeline?: TimelineDetail | null;
  /**
   * A safety case's specification, conclusion, structure, form, fidelity and verdict (constitution §II.6).
   * An artifact carries this or `list`, never both.
   */
  safety_case?: SafetyCaseDetail | null;
  /** A view's specification, schema, content and judgment (constitution §II.6, #1807). */
  view?: ViewArtifactDetail | null;
  /** A model's description, the nodes it presents, its relations and its judgment (constitution §II.6, #488). */
  model?: ModelDetail | null;
  /** An artifact of another kind's document and fidelity (constitution §II.6, #1324). */
  artifact?: OtherArtifactDetail | null;
  /** Requests that bear on this node (Part VII, Requests). */
  requests?: RequestItem[];
  /** What has arrived for the node's Steward since its last pass and has not yet been weighed. */
  waiting_messages?: WaitingMessage[];
}

/** One message waiting in a node's inbox for its Steward's next pass. */
export interface WaitingMessage {
  trigger: string;
  /** Who sent it, in a reader's terms. */
  from: string;
  sender_node_id: string | null;
  /** The contribution it hands over, when a Reviewer or Arbitrator sent it. */
  contribution_id?: string | null;
  sent_at: string;
  paid: boolean;
  summary: string;
  /** The message whole, where summary is the head of a longer one; absent from an older API. */
  body?: string | null;
}

// ---------------------------------------------------------------------------
// Node kinds: quantities and questions (constitution §II.1, §II.4, §II.7, §II.5, §IV.2)
// ---------------------------------------------------------------------------

export type NodeKind = "claim" | "quantity" | "question" | "artifact";

/** Which artifact a node of kind "artifact" is (constitution §II.6). "other" is an artifact of another kind. */
export type ArtifactSubtype = "list" | "timeline" | "safety_case" | "view" | "model" | "other";

// ---------------------------------------------------------------------------
// Artifacts: lists (constitution §II.6)
// ---------------------------------------------------------------------------

// A list's judgment is its fidelity to what it draws on under its
// specification, never a verdict on its entries. Stale is not one of these:
// it is read from what moved under the judgment since (`stale` below).
export type ListFidelity = "faithful" | "incomplete" | "misleading" | "ill_specified";

export interface ListSpec {
  subtype: "list";
  /** The specification in words: what the list is for and what it covers. */
  statement?: string;
  /** What the list is for: the question a reader brings to it. Null until written out from the words. */
  purpose: string | null;
  /** What qualifies an entry. Null until written out from the words. */
  inclusion: string | null;
  exclusion?: string | null;
  /** The stated basis of the order. */
  ordering?: string | null;
  /** What an entry is, in words. */
  entry_description?: string | null;
  /** The fields each entry carries, shown as columns. */
  entry_fields?: string[];
}

/** An entry of a list: a node of the graph (its card in the list's `nodes`), or a thing named. */
export interface ListEntry {
  id: string;
  node_id: string | null;
  name: string | null;
  /** Markdown with a saved page's embeds. */
  body: string | null;
  fields: Record<string, string | number | boolean | null>;
  /** Why it qualifies, against the criteria, in the Steward's words. */
  note: string;
  /** It, or a node it is or embeds, changed after the list was last judged, or it joined since. */
  changed_since?: boolean;
}

export interface ListLeftOut {
  /** The node left out; null where what was left out is named. */
  id: string | null;
  name?: string | null;
  text: string | null;
  kind: NodeKind | null;
  reason: string;
}

export interface ListAssessment {
  id?: string;
  fidelity: ListFidelity;
  summary: string | null;
  reasoning_trace: string;
  gaps?: string | null;
  confidence?: number | null;
  model?: string | null;
  run_id?: string | null;
  assessed_at: string;
}

export interface ListDetail {
  spec: ListSpec | null;
  fidelity: ListFidelity | null;
  assessment: ListAssessment | null;
  entries: ListEntry[];
  /** Every node the list draws on, with the graph's judgment of each. */
  nodes: PresentedNode[];
  left_out: ListLeftOut[];
  /** True when an entry moved, joined or left since the judgment; null when there is nothing to compare. */
  stale: boolean | null;
  changed_entries: number;
}

// ---------------------------------------------------------------------------
// Artifacts: timelines (constitution §II.6, #1357)
// ---------------------------------------------------------------------------

// A timeline is a list whose entries are dated and read in the order of their
// dates. It is judged for fidelity as a list is.

export interface TimelineSpec {
  subtype: "timeline";
  /** The specification in words. */
  statement?: string;
  /** What it is the timeline of. Null until written out from the words. */
  purpose: string | null;
  /** The period it covers, in words. */
  span: string | null;
  /** What counts as an event worth placing. Null until written out from the words. */
  inclusion: string | null;
  exclusion?: string | null;
  /** What an entry is, in words. */
  entry_description?: string | null;
}

/**
 * An entry of a timeline: a list's entry with its date. A date is written to
 * the precision known: "1918", "1918-03" or "1918-03-04"; a year before the
 * common era is negative ("-0490").
 */
export interface TimelineEntry extends ListEntry {
  starts_on: string;
  /** Where the entry is a period, when it ended. */
  ends_on: string | null;
  /** What qualifies the date: "about", "early in the year", "disputed". */
  date_note: string | null;
}

export interface TimelineDetail extends Omit<ListDetail, "spec" | "entries"> {
  spec: TimelineSpec | null;
  /** In the order of their dates; where two dates agree as far as both go, in the Steward's order. */
  entries: TimelineEntry[];
}

// ---------------------------------------------------------------------------
// Artifacts: safety cases (constitution §II.6, #1211)
// ---------------------------------------------------------------------------

// A safety case argues one conclusion about one system in one deployment, to
// a stated standard. It carries two judgments that are never merged: its
// fidelity, as every artifact has, and its verdict, which says whether the
// case establishes its conclusion to its standard. Neither is the graph's
// assessment of the conclusion, which stays the conclusion's own.
// These mirror src/services/safety-case-service.ts and src/services/case-form.ts.

export type CaseVerdict = "established" | "not_established";
export type CaseFramework = "assurance_2_cae" | "none";
export type CaseElementType = "claim" | "step" | "side_claim" | "evidence" | "defeater" | "assumption" | "case" | "model";
export type DefeaterStanding = "open" | "answered" | "sustained";

export interface CaseSpec {
  subtype: "safety_case";
  /** The specification in words: what the case argues, of what, to what standard. */
  statement?: string;
  /** The parts below are null until they are written out from the words. */
  system: string | null;
  deployment: string | null;
  conclusion_claim_id: string | null;
  /** The standard the conclusion has to meet, and whose standard it is. */
  standard: string | null;
  standard_of: string | null;
  framework: CaseFramework | string | null;
  not_covered: string | null;
}

/** A graph node as a case presents it, with the graph's own judgment of it, unchanged. */
export interface CaseNodeRef {
  id: string;
  kind: NodeKind | string;
  text: string;
  page_url?: string;
  /** Null where the graph has not judged the node. A quantity's estimate comes without its unit. */
  judgment: {
    status?: string | null;
    credence?: number | null;
    standing?: string | null;
    estimate?: unknown;
    fidelity?: string | null;
    /** Another safety case: whether it establishes its conclusion to its standard. */
    verdict?: CaseVerdict | string | null;
    /** A model: its headline, and its judgment in the regime the element names where it has one in those words. */
    headline?: string | null;
    regime?: { regime: string; adequacy: string; basis: string } | null;
  } | null;
  /** Another safety case: the conclusion it argues for. */
  conclusion?: { id: string; text: string } | null;
  judgments_in_force?: number;
}

/** One element of a case's structure. */
export interface CaseElement {
  id: string;
  type: CaseElementType | string;
  /** The element it hangs under. Null for the case's top claim alone. */
  parent: string | null;
  /** A step's building block. */
  block?: string | null;
  /** A step: the inference in words. Any other element: what the case needs of the node. */
  statement: string;
  /** The graph node the element presents. Absent on a step. */
  node?: CaseNodeRef | null;
  argument_id?: string | null;
  /** A defeater: where it stands in the case, and why. Not the graph's assessment of the claim. */
  standing?: DefeaterStanding | string | null;
  standing_reason?: string | null;
  /** A residual doubt, or an assumption: who accepted it, and why. */
  accepted_by?: string | null;
  acceptance?: string | null;
  /** A model element: the regime the case relies on the model in. */
  regime?: string | null;
  /** Where the element departs from the framework, in the Steward's words. */
  departure?: string | null;
  /** Whether the developer's published case raises this element. Null where none is being read in. */
  raised_in_published?: boolean | null;
  position: number;
  /** The node's verdict moved after the case was last judged, or the node joined the case since. */
  changed_since: boolean;
  label?: string;
}

export interface CaseFormFailure {
  /** The element the failure is at, or null for one about the case as a whole. */
  element: string | null;
  rule: string;
  message: string;
  /** The Steward's stated departure at this element. The failure is still a failure of form. */
  departure: string | null;
}

export interface CaseCountsAgainst {
  element: string | null;
  kind: "open_defeater" | "sustained_defeater_not_accepted" | "assumption_not_accepted" | "relied_case_not_established" | "form" | string;
  message: string;
}

export interface CaseAssessment {
  id: string;
  fidelity: ListFidelity;
  verdict: CaseVerdict | null;
  /** What the verdict rests on, the residual doubts among it. */
  verdict_basis: string | null;
  would_change: string | null;
  summary: string | null;
  reasoning_trace: string;
  gaps: string | null;
  confidence: number | null;
  model: string | null;
  run_id: string | null;
  assessed_at: string;
}

/** One safety case succeeding another, for a later model or deployment. */
export interface CaseSuccession {
  case_id: string;
  text: string;
  page_url?: string;
  /** What changed. */
  note: string;
  label?: string;
}

export interface SafetyCaseDetail {
  spec: CaseSpec | null;
  /** The conclusion as the graph holds it, with the graph's own assessment of it: not the case's verdict. */
  conclusion: CaseNodeRef | null;
  fidelity: ListFidelity | null;
  /** Whether the case establishes its conclusion to its standard. Null until it is judged. */
  verdict: CaseVerdict | null;
  assessment: CaseAssessment | null;
  elements: CaseElement[];
  /** The form under the case's framework, as it stands now. */
  form: { framework: CaseFramework | string; well_formed: boolean; failures: CaseFormFailure[] };
  /** What counts against the case under its own burden, as far as its structure shows it. */
  counts_against: CaseCountsAgainst[];
  /** Sustained defeaters accepted as residual doubts, by element id. */
  residual_doubts: string[];
  /** Assumptions someone has accepted, by element id. */
  accepted_assumptions?: string[];
  /** The earlier cases this one succeeds, and the later cases that succeed it, each with what changed. */
  succeeds?: CaseSuccession[];
  succeeded_by?: CaseSuccession[];
  /** Elements the developer's published case never raises, by element id. Empty where none is being read in. */
  not_raised_in_published: string[];
  /** True when a node the case draws on moved, joined or left since the judgment; null when there is nothing to compare. */
  stale: boolean | null;
  changed_nodes: number;
}

// What a quantity's value is measured in. `kind` drives formatting and the
// default scale; `scale` is the Steward's choice when it has made one.
export type QuantityUnitKind =
  | "proportion"   // 0..1, shown as a percentage
  | "count"        // people, deaths, stars: compact words ("17 million")
  | "currency"     // money, with `currency`
  | "temperature"  // signed, with `symbol` ("°C")
  | "year"         // a calendar year: a date on a time axis
  | "duration"     // a length of time, with `symbol` ("years")
  | "rate"         // events per `per`; rare ones read as "1 in N"
  | "measure";     // anything else with a `symbol`, possibly signed

export interface QuantityUnit {
  kind: QuantityUnitKind;
  symbol?: string | null;
  // The counted thing, for counts and rates: "deaths", "stars", "impacts".
  noun?: string | null;
  currency?: string | null;
  // For rates: "per year".
  per?: string | null;
  scale?: "linear" | "log" | null;
  // The value's natural bounds, when it has them (0 for counts, 0 and 1 for
  // proportions); axes never run past them.
  min?: number | null;
  max?: number | null;
}

export interface QuantityDefinition {
  measures: string;
  population?: string | null;
  conditions?: string | null;
  unit: QuantityUnit;
}

/** A point of the distribution: P(value <= v) = p. */
export interface Quantile { p: number; v: number }

// The precision the evidence supports (§IV.2): a distribution, an interval, a
// bound, an order of magnitude, a single figure, or no figure with a reason.
export type EstimateForm = "distribution" | "interval" | "bound" | "magnitude" | "point" | "none";

export interface QuantityEstimate {
  form: EstimateForm;
  quantiles?: Quantile[];
  low?: number | null;
  high?: number | null;
  // The interval's coverage (0.9 for a 90% interval); absent for a range a
  // source states without one.
  level?: number | null;
  central?: number | null;
  bound?: { side: "above" | "below"; value: number } | null;
  // A power of ten, for an order-of-magnitude estimate.
  magnitude?: number | null;
  shape?: string | null;
  reason?: string | null;
  // The share of probability that lies outside every value (§IV.2), and what
  // it stands for: "the event does not happen", "the quantity proves
  // undefined".
  outside?: { share: number; meaning: string } | null;
}

/**
 * A place on a value's axis: a figure ("at", or "about" it), a range
 * ("between"), or a side of a figure ("above", "below"; `inclusive` reads
 * "at least" or "at most"). A figure or a lower bound sits in `low`, an
 * upper bound in `high`.
 */
export interface ValueRange {
  side: "at" | "about" | "between" | "above" | "below";
  low?: number | null;
  high?: number | null;
  inclusive?: boolean | null;
}

// What an argument about a quantity shows about its value (§III.2). Most argue
// for a value or a range; some argue that the value is higher or lower than
// something; some argue that the quantity is ill defined or cannot be known,
// and have no place on the axis. The words are the Steward's.
export interface ValueShown {
  text: string;
  range?: ValueRange | null;
}

/** A source's statement of a quantity's value: an instance of the quantity (§II.7). */
export interface EstimateInstance {
  id: string;
  argument_id: string | null;
  source_title: string;
  source_url?: string | null;
  source_type?: string | null;
  source_date?: string | null;
  // The figure as the source states it, and in its words where a sentence
  // states it (a figure read from a table has none).
  stated: QuantityEstimate;
  verbatim_text: string | null;
  // Who recorded it, and whether the quantity's Steward has reviewed it (§VII.4).
  recorded_by?: string;
  reviewed?: boolean;
  // Whether the page marks it as not yet reviewed (on an assessed quantity).
  marked_unreviewed?: boolean;
}

// A reading of an instrument (a survey, a test, a register, a model) taken
// to indicate the quantity: evidence about it, recorded in its provenance with
// what was actually measured (§II.4). How far it speaks to the quantity is the
// Steward's judgment, and a claim when disputed or load-bearing.
export interface QuantityReading {
  id: string;
  source_title: string;
  source_url?: string | null;
  measured: string;
  figure: string;
  bearing: string;
  claim?: { id: string; text: string; status: AssessmentStatus | null } | null;
}

/** A claim about which side of a figure the quantity lies, where one has a node of its own. */
export interface QuantityCut {
  id: string;
  text: string;
  direction: "above" | "below";
  value: number;
  status: AssessmentStatus | null;
  credence: number | null;
}

/** Who estimated a quantity, when, and why: the record behind its estimate. */
export interface QuantityAssessed {
  // The estimate's own id: what a finding cites as a quantity_estimate ref.
  // Optional while API deploys race the frontend.
  id?: string;
  summary: string | null;
  work: string;
  model?: string | null;
  assessed_at: string;
}

export interface QuantityDetail {
  definition: QuantityDefinition;
  estimate: QuantityEstimate | null;
  // Null until the quantity has been estimated. A quantity has no verdict, so
  // the claim detail's top-level `assessment` is null for it.
  assessed?: QuantityAssessed | null;
  estimates: EstimateInstance[];
  readings: QuantityReading[];
  cuts: QuantityCut[];
}

export interface ThresholdOf {
  quantity_id: string;
  quantity_text: string;
  definition: QuantityDefinition;
  estimate: QuantityEstimate | null;
  direction: "above" | "below";
  value: number;
}

// How well answered a question is (§IV.2). Like a claim's status, it describes
// the evidence, not the debate: "open" means examined and level, "unknown"
// that too little is known to say.
export type QuestionStanding = "answered" | "leaning" | "open" | "ill_posed" | "unknown";

/** A candidate answer: a claim or a quantity (§II.5). */
export interface QuestionAnswer {
  id: string;
  // Only where more than one judgment of the node is in force for the reader: how many.
  judgments_in_force?: number;
  text: string;
  kind: NodeKind;
  status: AssessmentStatus | null;
  credence?: number | null;
  estimate?: QuantityEstimate | null;
  unit?: QuantityUnit | null;
  // Whether the question's assessment favors this answer.
  favored?: boolean;
  // Why the answer is in the set: its quality, its prominence, or both (§III.2).
  basis?: "quality" | "prominence" | "both" | null;
}

/** How two answers bear on each other, recorded pair by pair (§II.5). */
export interface AnswerRelation {
  a: string;
  b: string;
  relation: "excludes" | "compatible";
}

export interface QuestionNodeRef {
  id: string;
  // Only where more than one judgment of the node is in force for the reader: how many.
  judgments_in_force?: number;
  text: string;
  status?: AssessmentStatus | null;
  standing?: QuestionStanding | null;
}

/** Where a source asks the question or answers it (§II.7, §II.5). */
export interface QuestionInstance {
  id: string;
  role: "asks" | "answers";
  // The source's words, where a sentence (or a title) states the question
  // or the answer; null where the answer is the argument of a whole work.
  verbatim_text: string | null;
  source_title: string;
  source_url?: string | null;
  source_type?: string | null;
  // For a source that answers: the answer node its answer matches.
  answer_id?: string | null;
  // Who recorded it, and whether the question's Steward has reviewed it (§VII.4).
  recorded_by?: string;
  reviewed?: boolean;
  // Whether the page marks it as not yet reviewed (on an assessed question).
  marked_unreviewed?: boolean;
}

/** A question's current assessment: its standing, the Steward's account, and the answers it favors. */
export interface QuestionAssessment {
  // The row's own id: what a finding cites as a question_assessment ref.
  // Optional while API deploys race the frontend.
  id?: string;
  standing: QuestionStanding;
  summary: string | null;
  reasoning_trace: string;
  model?: string | null;
  assessed_at: string;
  favored_ids: string[];
}

export interface QuestionDetail {
  standing: QuestionStanding | null;
  // Null until the question has been assessed; the claim detail's top-level
  // `assessment` is null for a question.
  assessment?: QuestionAssessment | null;
  presuppositions: QuestionNodeRef[];
  subquestions: QuestionNodeRef[];
  answers: QuestionAnswer[];
  relations: AnswerRelation[];
  // Claims elsewhere that depend on how this question is answered.
  depended_on_by?: QuestionNodeRef[];
  instances: QuestionInstance[];
  // The Steward's note when it judges the set of answers incomplete.
  incomplete?: string | null;
}

// A request's life (Part VII, Requests): "in progress" means someone has
// taken it up. Who it is asked of is not a state (RequestItem.address);
// "addressed" comes only from a graph older than that, and reads as open.
export type RequestState =
  | "open" | "addressed" | "in_progress" | "met" | "declined" | "withdrawn" | "moot";

// What came back from work on a request. Each is a complete outcome,
// paid for alike (Researcher role).
export type RequestOutcome =
  | "met" | "partly_met" | "negative" | "cannot_be_met" | "declined" | "revise";

export interface RequestWork {
  by: string;
  outcome: RequestOutcome | null;
  summary: string;
  at: string;
  funded_by?: string | null;
  /** Set when the run was funded below what the work was quoted at: "funded at $2.00 of a $5.00 quote". */
  funding?: string | null;
  /** The agent run that did the work. */
  run_id?: string | null;
}

/** Something someone could do that would improve what the graph knows (Part VII, Requests). */
/** Who a request is asked of (src/services/request-addressee.ts). */
export interface RequestAddress {
  name: string;
  kind: "account" | "organization" | "party" | "outside";
  on_minerval: boolean;
  account_id?: string;
  /** orcid:, ror:, domain: or doi: */
  identifier?: string;
  /** Addressed by a domain that an organization here has since verified. */
  linked_by_domain?: boolean;
  /** Accounts that said they sent it to a party not on Minerval. */
  sent: { by: string; account_id: string; channel: string; at: string }[];
  in_words: string;
}

/** What each filter of the requests index would leave, under the others (GET /requests?facets=true). */
export interface RequestFacets {
  states: { state: RequestState; count: number }[];
  tags: { slug: string; name: string; count: number }[];
  /** mine: asked of the reader or an organization they are a member of; null where nobody is signed in. */
  asked: { anyone: number; named: number; mine?: number | null };
  waiting: number;
}

/** One account or mandate the request matcher judged well placed to supply a request, with its reason. */
export interface RequestMatch {
  kind: "account" | "mandate";
  id: string;
  name: string;
  reason: string;
}

export interface RequestItem {
  id: string;
  // What it asks for in a line, written by whoever filed it. Null on a
  // request filed without one, absent from an older API: lists then show
  // the opening of the ask (lib/requests.ts, requestTitle).
  title?: string | null;
  // What it asks for, in full.
  ask: string;
  // Who the request matcher judged well placed to supply it; null until a
  // matching run has read it, absent from an older API.
  matches?: RequestMatch[] | null;
  // On the list for a reader or a mandate (for=): asked of them, matched
  // with them, and their own matches with the reasons.
  for_reader?: { asked: boolean; matched: boolean; matches: RequestMatch[] };
  // What the judgments it bears on would become under its possible outcomes.
  why: string;
  satisfied_by: string;
  // Who could do it and what it would take, where known.
  who_could?: string | null;
  // Null when open to anyone.
  addressed_to: string | null;
  // Each node with its importance, 0..1, where the API serves it.
  bears_on: { id: string; text: string; kind: NodeKind; importance?: number | null }[];
  // The importance of the most important node it bears on (null when it
  // bears on none), and the topics of the nodes it bears on.
  importance?: number | null;
  tags?: { slug: string; name: string }[];
  // Sources it bears on: a document's full text, a corrected table.
  bears_on_sources?: { id: string; title: string; url?: string | null }[];
  // What it bears on that the graph does not yet hold, in words.
  bears_on_text?: string | null;
  filed_by: { kind: "admin" | "contributor" | "mandate"; label: string };
  // The keeper decides when it is met: the Steward of the one node it bears
  // on, or the Curator for any other.
  keeper: { kind: "steward" | "curator"; label: string };
  state: RequestState;
  state_note?: string | null;
  filed_at: string;
  // What doing it should cost, in USD; null until stated or quoted by a
  // scoping pass. Absent from an API older than the request ledger.
  budget_usd?: number | null;
  // Its standing on the action ledger: the row open to funding now (a
  // scoping pass, or the full work at its budget), its cost and backing.
  ledger?: {
    action_id: string;
    variant: "scope" | "full";
    status: "open" | "running";
    cost_usd: number;
    backing_usd: number;
  } | null;
  work?: RequestWork[];
  // Accounts that have said, on the request's record, that they are taking
  // it up, each with what followed as the record shows it (docs/outward-acts.md).
  taken_up?: {
    by: string;
    account_id: string;
    at: string;
    followed: string;
    in_words: string;
    published_page_id: string | null;
    node_id: string | null;
  }[];
  // Who it is asked of, where it is asked of one party and not by a
  // published mandate: on Minerval or not, the identifier it was addressed
  // by, and the accounts that said they sent it to a party that is not here.
  // Absent on a request open to anyone, and from an older API.
  address?: RequestAddress;
  // Where the request was addressed to a mandate another graph published
  // here: the mandate, its publisher, and where the request stands with it.
  addressed_to_mandate?: {
    face_id: string;
    name: string;
    publisher: { account_id: string; name: string };
    withdrawn: boolean;
    stands: string;
    in_words: string;
  };
}

/**
 * How much work the pass that wrote a claim's assessment in force was,
 * counted from its run's own tool calls (the API's `assessment_work`).
 */
export interface AssessmentWork {
  /** Null where the run had no budget set. */
  spent_owls: number | null;
  budget_owls: number | null;
  /** The pass spent its whole budget. */
  spent_all: boolean;
  documents_opened: number;
  searches: number;
  petitions: number;
}

export interface SearchResultItem {
  id: string;
  // A claim's credence and the work behind its assessment in force; absent
  // from an API older than the fields, null where there is none to give.
  assessment_credence?: number | null;
  assessment_work?: AssessmentWork | null;
  // Only where more than one judgment of the node is in force for the reader: how many.
  judgments_in_force?: number;
  // A claim, a quantity or a question (constitution §II.1, §II.5); absent from an
  // API older than kinds, which listed claims only.
  kind?: NodeKind;
  text: string;
  claim_type: ClaimType;
  state: ClaimState;
  similarity_score?: number; // search results only; absent in the browse feed
  importance?: number;
  assessment_status: AssessmentStatus | null;
  assessment_confidence: number | null;
  // Mathematics (docs/mathematics.md §8.3): the amount of a live bounty on the
  // claim, and whether a machine-checked proof or disproof exists. Null when
  // there is none or the API omits the fields.
  prize_micro_usd: number | null;
  checked: CheckKind | null;
  // Topic tags (#272); empty when the API omits them.
  tags?: TagRef[];
  // The label the node is filed at; absent from an API older than the field.
  label?: string;
  // What stands where a claim's status would: a question's standing, a
  // quantity's estimate and unit. Present only on that kind.
  // An artifact's fidelity (constitution §II.6): a list's to its criteria, a safety case's to what it draws on.
  fidelity?: ListFidelity | null;
  // Which artifact the row is. Present only on an artifact.
  artifact_subtype?: ArtifactSubtype | null;
  // A model's headline, where its Steward gave one.
  model_headline?: ModelHeadline | null;
  // A safety case: whether the case establishes its conclusion to its standard. Not the conclusion's status.
  case_verdict?: "established" | "not_established" | null;
  standing?: QuestionStanding | null;
  estimate?: QuantityEstimate | null;
  unit?: QuantityUnit | null;
}

export type AssessedFilter = "all" | "assessed" | "unassessed";

// --- topic tags (#272) -------------------------------------------------------

// A tag names what a claim is ABOUT: the open topical vocabulary the tagger
// grows over the graph. Never a verdict, and distinct from claim_type (the
// proposition kind) and domains (the skill selector).
export interface TagRef {
  id: string;
  slug: string;
  name: string;
}

// A tag as it sits on one claim, with the provenance of the tagging.
export interface ClaimTag extends TagRef {
  description: string;
  // tagger | steward | curator | operator | cluster_seed
  source: string;
  confidence: number | null;
}

// A notable finding (#394): what an administrator found that people who hold
// the question would be better for knowing, in the graph's voice, published
// as written. `stale` means a cited assessment, question standing, quantity
// estimate or artifact judgment is no longer the node's current one; the page
// says so beside the note.
export interface FindingRef {
  kind:
    | "claim"
    | "assessment"
    | "question_assessment"
    | "quantity_estimate"
    | "artifact_assessment"
    | "argument"
    | "contribution"
    | "lean_check"
    | "proof_attempt"
    | "formalization"
    | "artifact_assessment";
  id: string;
}
export interface Finding {
  id: string;
  headline: string;
  account: string;
  claim_id: string;
  claim_text: string | null;
  refs: FindingRef[];
  importance: number;
  agent: string;
  model: string | null;
  skills: string[];
  status: "published" | "withdrawn";
  withdrawn_note: string | null;
  sighting_count: number;
  first_noted_at: string;
  last_noted_at: string;
  stale: boolean;
  /** The topics of the claim the finding is about; absent from an older API. */
  tags?: Array<{ slug: string; name: string }>;
}
// What each value of a filter would leave under the other filters in force
// (GET /findings?facets=true): the counts beside the choices on the page.
export interface FindingFacets {
  agents: Array<{ agent: string; count: number }>;
  claim_statuses: Array<{ status: string; count: number }>;
  tags: Array<{ slug: string; name: string; count: number }>;
  importance: Array<{ importance: number; count: number }>;
}
// An assessment a finding cites, as the finding's page names it.
export interface CitedAssessment {
  id: string;
  claim_id: string;
  claim_text: string;
  status: string;
  confidence: number | null;
  current: boolean;
}
export interface FindingSighting {
  id: string;
  account: string;
  refs: FindingRef[];
  importance: number | null;
  agent: string;
  model: string | null;
  noted_at: string;
}

// A tag in the vocabulary listing, with how many active claims carry it.
export interface TagSummary extends TagRef {
  description: string;
  claim_count: number;
}

// The browse/search filter levers, threaded from the URL through to the API.
export interface ClaimFilters {
  assessed?: AssessedFilter;
  minImportance?: number;
  // Only claims with a live prize (API: with_prizes).
  withPrizes?: boolean;
  // Restrict to one claim type (API: claim_type); the listing-backed
  // Mathematics territory reads through this.
  claimType?: ClaimType;
  // Only claims carrying this topic tag, by slug (API: tag).
  tag?: string;
  // Only nodes of this kind: claims, quantities or questions (API: kind).
  kind?: NodeKind;
  // Only nodes filed at this label (API: at_label).
  atLabel?: string;
}

// --- claim event history (#175) ----------------------------------------------

// One entry in a claim's unified history: assessments, contributions, the
// decisions made about them, and steward notes, merged newest-first by the
// API's GET /claims/:id/events. A flat discriminated union — decisions come in
// several forms from several parties, and new kinds should be renderable
// without restructuring.
export type ClaimEvent =
  | { kind: "created"; id: string; at: string; actor: string }
  | {
      kind: "assessment";
      id: string;
      at: string;
      actor: string;
      assessment_id: string;
      status: AssessmentStatus;
      confidence: number;
      // The other reading (§IV.2); optional while API deploys race the frontend.
      alternative_status?: AssessmentStatus | null;
      claim_credence: number | null;
      summary: string;
      trigger: string | null;
      trigger_context: string | null;
      is_current: boolean;
      prev_status: AssessmentStatus | null;
      prev_confidence: number | null;
    }
  | {
      kind: "contribution";
      id: string;
      at: string;
      actor: string;
      contribution_id: string;
      contribution_type: string;
      content: string;
      evidence_urls: string[];
      review_status: string;
    }
  | {
      kind: "review";
      id: string;
      at: string;
      actor: string;
      review_id: string;
      contribution_id: string;
      contribution_type: string | null;
      decision: string;
      reasoning: string;
      confidence: number;
      policy_citations: string[];
      suspected_bad_faith: boolean;
    }
  | {
      kind: "appeal";
      id: string;
      at: string;
      actor: string;
      appeal_id: string;
      contribution_id: string;
      reasoning: string;
      status: string;
    }
  | {
      kind: "arbitration";
      id: string;
      at: string;
      actor: string;
      arbitration_id: string;
      contribution_id: string;
      appeal_id: string | null;
      outcome: string;
      reasoning: string;
      consensus_achieved: boolean | null;
      human_review_recommended: boolean;
    }
  | {
      kind: "steward_note";
      id: string;
      at: string;
      actor: string;
      audit_id: string;
      action: string;
      reasoning: string;
    }
  | {
      // The node archived, restored, merged or deprecated (#962).
      kind: "state_change";
      id: string;
      at: string;
      actor: string;
      from_state: string;
      to_state: string;
      reason: string;
      successor_ids: string[];
      cohort: string | null;
    };

export interface ClaimEventsPage {
  events: ClaimEvent[];
  total: number;
}

// --- contributors (#71) ------------------------------------------------------

export interface LeaderboardContributor {
  id: string;
  display_name: string;
  avatar_url: string | null;
  owls_earned: number;
  reputation_score: number;
  trust_level: string;
  contributions_accepted: number;
  member_since: string;
}

export interface ContributorProfile {
  contributor: {
    id: string;
    /** "person" or "organization" (docs/organizations.md). Absent from an API older than organizations. */
    kind?: string;
    display_name: string;
    /** An organization's verified domain, where one is shown: it controls the domain, and an agent found it to be its own. */
    domain?: { domain: string; confirmed_at: string; unconfirmed_since: string | null } | null;
    avatar_url: string | null;
    /** What the account says it holds or can do that a request might need; absent from an older API. */
    capability_note?: string | null;
    member_since: string;
    reputation_score: number;
    trust_level: string;
    owls_earned: number;
    // Owls granted as prizes (docs/mathematics.md §8.7), beside and never
    // inside owls_earned. Absent from an API that predates prizes.
    owls_prized?: number;
    contribution_standing: string;
    is_verified: boolean;
    is_suspended: boolean;
    contributions_accepted: number;
    contributions_rejected: number;
    contributions_escalated: number;
    total_contributions: number;
    acceptance_rate: number | null;
  };
  recent_contributions: Array<{
    id: string;
    // Null for intake proposals (propose_claim / propose_source) still
    // awaiting review (#157).
    claim_id: string | null;
    contribution_type: string;
    review_status: string;
    submitted_at: string;
  }>;
  recent_awards: Array<{
    id: string;
    contribution_id: string | null;
    owls: number;
    created_at: string;
  }>;
}

// The public record of one contribution and its review (#174): what was
// submitted, and — once the reviewer has decided — the decision with the
// reasoning that justifies it.
export interface ContributionDetail {
  contribution: {
    id: string;
    claim_id: string | null;
    contributor_id: string;
    /** Who put it on the record for an organization, where the organization names people. */
    named_person?: string | null;
    contribution_type: string;
    content: string;
    evidence_urls: string[];
    submitted_at: string;
    review_status: string;
    merge_target_claim_id: string | null;
    proposed_canonical_form: string | null;
    // An accepted propose_claim / propose_question: the node it became or
    // landed on. Optional so an older API reads as "not yet".
    became_claim_id?: string | null;
    page_url?: string | null;
    // Where it was made through a published page on its node: the page, and
    // what the graph that published it has said became of the contribution.
    about_published_page_id?: string | null;
    through_published_page?: { published_page_id: string; publisher: string; node_id: string; state: string; in_words: string } | null;
  };
  review: {
    id: string;
    decision: string;
    reasoning: string;
    confidence: number;
    policy_citations: string[];
    reviewed_at: string;
    reviewed_by: string;
  } | null;
  // Present on a view stated to the graph directly (§II.7).
  stated_view?: ContributionStatedView;
  // Asked for with progress=true: where it has got to, for following it live.
  progress?: ContributionProgress;
}

/** What a run has been doing, as GET /contributions/:id?progress=true shows it. */
export interface RunActivity {
  id: string;
  agent: string;
  started_at: string;
  finished_at: string | null;
  outcome: string | null;
  /** The reader may not read the run: only its times. */
  withheld: boolean;
  turns: Array<{
    seq: number;
    at: string;
    said: string | null;
    calls: Array<{ tool: string; about: string | null }>;
  }>;
}

/** A Steward pass an order bought, as it goes. */
export interface PassProgress {
  order_id: string;
  /** pending | running | done | cancelled | failed */
  status: string;
  outcome: string | null;
  started_at: string | null;
  completed_at: string | null;
  run: RunActivity | null;
}

/** GET /orders/:id?progress=true */
export interface OrderProgress {
  node: ClaimCard | null;
  assessment: PassProgress;
}

export interface ContributionProgress {
  stage: "waiting_for_review" | "reviewing" | "accepted" | "rejected" | "escalated" | "human_review" | "checking";
  review: RunActivity | null;
  node: ClaimCard | null;
  assessment: PassProgress | null;
}

// "Cite this claim" (#290): the conventional citation served by
// GET /claims/:id/citation (format=json), fetched through the BFF. The
// endpoint's envelope also carries the full evidence record, which the web
// panel offers as a JSON download rather than re-rendering.
export interface ClaimCitation {
  author: string;
  title: string;
  claim_id: string;
  assessment_id: string | null;
  assessment_version: number | null;
  status: string | null;
  assessed_at: string | null;
  retrieved_at: string;
  url: string;
  text: string;
  bibtex: string;
  csl: Record<string, unknown>;
}

export interface ClaimCitationPayload {
  citation: ClaimCitation;
  evidence_record: Record<string, unknown>;
}

// --- mathematics: formal statements, checks, prizes, attempts ----------------
// Read models served beside the claim (docs/mathematics.md §11.1). Amounts are
// micro-USD integers like every money column; prize amounts render through formatOwls
// and never with owl marks.

// One check the Lean checker ran, summarised for a reading surface.
export interface LeanCheckSummary {
  id: string;
  kind: CheckKind;
  verdict: "accepted" | "rejected" | "error";
  checked_at: string;
  pin_id: string;
  submission_sha256: string | null;
  submitted_by: string | null;
}

export interface FormalizationSummary {
  id: string;
  version: number;
  status: "published" | "reviewed" | "draft" | "retired";
  pin_id: string;
  lean_toolchain: string;
  mathlib_rev: string;
  mathlib_tag: string | null;
  namespace: string;
  statement_source: string;
  pp_type: string;
  source_hash: string;
  expr_hash: string;
  // The statement introduces a definition Mathlib lacks, the Steward's own
  // (§5.4); the correspondence note says which sources it follows. Absent on
  // older payloads, which read as false.
  own_definitions?: boolean;
  correspondence: string | null;
  published_at: string | null;
  review_period_ends_at: string | null;
}

// The derived machine-checked badge (§2.3, §2.4): not a status, a fact about
// the artifacts on the page. Null when no accepted check exists.
export interface VerificationSummary {
  kind: CheckKind;
  lean_check_id: string;
  checked_at: string;
  formalization_id: string;
  pin_id: string;
}

export type BountyStatus =
  | "requested" | "confirm_pending" | "open" | "claim_pending"
  | "house_result_pending" | "rebinding" | "paid" | "resolved_internally"
  | "resolved_unpaid" | "expired" | "withdrawn";

export interface BountySummary {
  id: string;
  amount_micro_usd: number;
  status: BountyStatus;
  resolution: "proof" | "disproof" | "either";
  formalization_id: string;
  source_hash: string;
  expr_hash: string;
  pin_id: string;
  opened_at: string | null;
  expires_at: string | null;
  withdraw_effective_at: string | null;
  rules_version: string;
  submissions: number;
  attempts: Array<{
    id: string;
    finished_at: string;
    variant: "standard" | "max";
    cost_micro_usd: number;
    outcome: "proof" | "disproof" | "partial" | "reduction" | "negative" | "none";
  }>;
  awarded: { credit_name: string; paid_at: string; amount_micro_usd: number } | null;
  // The state sentence, rendered by the server in the graph's voice.
  state_sentence: string;
  terms_url: string;
}

export type PrizeClaimStatus =
  | "queued" | "checking" | "check_error" | "checked" | "in_review"
  | "in_challenge_window" | "payable" | "defect_award_pending" | "paid"
  | "rejected" | "voided" | "withdrawn" | "superseded" | "forfeited";

export interface PrizeClaimSummary {
  id: string;
  credit_name: string;
  direction: CheckKind;
  submitted_at: string;
  status: PrizeClaimStatus;
  rejected_stage: "check" | "review" | "steward" | null;
  contribution_id: string;
}

export type AttemptOutcome = "proof" | "disproof" | "partial" | "reduction" | "negative" | "none";

// A research run (#298): an investigation the Steward (or a Grantmaker)
// delegated to the researcher, disclosed on the claim page with its model
// and cost, and with its brief when the Steward launched it.
export interface ResearchRunSummary {
  id: string;
  requested_by: string;
  task: string | null;
  model: string;
  model_tier: string;
  status: string;
  spent_micro_usd: number;
  turns: number;
  started_at: string;
  finished_at: string | null;
}

export interface AttemptSummary {
  id: string;
  claim_id: string;
  variant: "standard" | "max";
  effort: string;
  status: string;
  outcome: AttemptOutcome | null;
  is_calibration: boolean;
  spent_micro_usd: number;
  turns: number;
  started_at: string;
  finished_at: string | null;
  published_at: string | null;
  report: {
    informal_argument: string;
    approaches_tried: string[];
    obstruction: string;
    what_would_help: string;
    confidence: number;
  } | null;
  notebook: Record<string, string> | null;
}

// The platform's attempt record (docs/mathematics.md §7.10), as
// GET /attempts/stats returns it: by outcome and by variant the count, the
// owls spent, and the median cost; the calibration series; and the house
// solves split into novel proofs and rediscoveries. `calibration` (the
// Grantmaker's stated probability against the realized rate, by decile) is
// null while no stated probability is stored.
export type RecordOutcome =
  | "proved"
  | "disproved"
  | "lead"
  | "no_result"
  | "refused"
  | "cancelled"
  | "error"
  | "withheld";

export interface AttemptStatsOutcome {
  outcome: RecordOutcome;
  count: number;
  owls_spent: number;
  median_cost_owls: number | null;
}

export interface AttemptStatsVariant {
  variant: string;
  count: number;
  settled: number;
  owls_spent: number;
  median_cost_owls: number | null;
}

export interface AttemptStatsProblem {
  claim_id: string;
  claim_text: string;
  attempts: number;
  passes: number;
  pass_rate: number | null;
  owls_spent: number;
  cost_per_pass_owls: number | null;
  last_finished_at: string | null;
}

export interface AttemptStatsSolve {
  attempt_id: string;
  claim_id: string;
  claim_text: string;
  outcome: "proof" | "disproof";
  variant: string;
  finished_at: string | null;
  owls_spent: number;
}

export interface AttemptStats {
  grant_id: string | null;
  generated_at: string;
  totals: {
    attempts: number;
    live: number;
    owls_spent: number;
    median_cost_owls: number | null;
  };
  by_outcome: AttemptStatsOutcome[];
  by_variant: AttemptStatsVariant[];
  calibration_series: {
    attempts: number;
    passes: number;
    pass_rate: number | null;
    owls_spent: number;
    cost_per_pass_owls: number | null;
    problems: AttemptStatsProblem[];
  };
  calibration: null | {
    deciles: Array<{
      decile: number;
      stated_low: number;
      stated_high: number;
      attempts: number;
      successes: number;
      realized_rate: number | null;
    }>;
  };
  novel_proofs: { count: number; items: AttemptStatsSolve[] };
  rediscoveries: { count: number; items: AttemptStatsSolve[] };
}

// One mandate's prize numbers on GET /prizes (docs/mathematics.md §8.1), in
// owls at cost: the escrow a bounty holds against, what is held in open
// bounties, what was paid, the prize-review reserve, and the headroom that
// remains after every hold. There is no fund.
export interface PrizeMandateNumbers {
  grant_id: string;
  title: string;
  escrow_micro_usd: number;
  held_micro_usd: number;
  paid_micro_usd: number;
  review_reserve_micro_usd: number;
  headroom_micro_usd: number;
  open_bounties: number;
}

// One row of GET /prizes: an open bounty with the claim it is pinned to.
export interface PrizeListItem {
  claim_id: string;
  text: string;
  claim_type: ClaimType;
  assessment_status: AssessmentStatus | null;
  importance?: number;
  checked: CheckKind | null;
  bounty: BountySummary;
}

// A signed-in claimant's own prize claim, as /users/me lists it (§8.7): the
// public summary plus the claim it is on, the amount, and where the winner's
// steps stand. Payee details, provider ids, and tax data never serialize.
export interface OpenPrizeClaim extends PrizeClaimSummary {
  claim_id: string;
  claim_text: string;
  amount_micro_usd: number;
  window_ends_at: string | null;
  payee_deadline_at: string | null;
  payee_status: "pending" | "submitted" | "verified" | null;
  tax_form_status: "pending" | "received" | null;
  screening_status: "pending" | "cleared" | "blocked" | null;
  paid_at: string | null;
}

// --- provenance, origins first (#507) ----------------------------------------
// GET /claims/:id/provenance: every source that states the claim or is drawn
// on by one that does, with its standing in the claim's story. Structure only;
// how much any of it matters is the Steward's to say in the source map.

export type StoryStanding = "origin" | "untraced" | "derived";
export type StoryBasis = "steward" | "primary_source_kind" | "upstream" | "none";

export interface StoryNode {
  source: { id: string; title: string; url: string | null; source_type: string; interest?: SourceInterest | null };
  instance_ids: string[];
  /** When the source said it, partial ISO-8601; absent from an API that predates it. */
  date?: string | null;
  /** Which side its instances take (affirms, denies, poses, mentions); empty for an underlying source. */
  stances?: string[];
  /** Drawn on by the claim's sources without stating the claim itself. */
  underlying: boolean;
  standing: StoryStanding;
  basis: StoryBasis;
  root: { status: "origin" | "untraced"; basis: string; created_by: string; updated_at: string } | null;
  /** Layers below the top row; null when nothing at the top reaches it. */
  depth: number | null;
  upstream: Array<{ source_id: string; relation_type: ProvenanceEdge["relation_type"]; fidelity: ProvenanceEdge["fidelity"] }>;
  copy_of: string[];
  downstream: number;
  downstream_total: number;
  copies: number;
  diverges: boolean;
}

export interface ProvenanceStory {
  claim_id: string;
  nodes: StoryNode[];
  counts: { sources: number; origins: number; untraced: number; derived: number; underlying: number };
}

// --- the source page (#507) --------------------------------------------------

export type SourceEventKind = "correction" | "retraction" | "expression_of_concern" | "update" | "removal";

/** GET /sources/:id: facts that need no judgment. */
export interface SourceFacts {
  source: {
    id: string;
    url: string | null;
    title: string;
    source_type: string;
    authors: string[];
    publisher: string | null;
    /** ISO-8601 at the precision known: "2023", "2023-05", "2023-05-14". */
    published_date: string | null;
    doi: string | null;
    archived_url: string | null;
    retrieved_at: string;
    facts_checked_at: string | null;
  };
  versions: Array<{ id: string; title: string; url: string | null; later: boolean }>;
  copies: Array<{ id: string; title: string; url: string | null }>;
  copy_of: Array<{ id: string; title: string; url: string | null }>;
  events: Array<{
    kind: SourceEventKind;
    occurred_at: string | null;
    detected_at: string;
    notice_url: string | null;
    note: string | null;
    detected_by: string;
  }>;
  /** Current interest records, the source-wide one first; absent from an API that predates them. */
  interests?: SourceInterest[];
}

export type SourceSegmentKind = "section" | "passage" | "table" | "note" | "reference";

export interface DocumentInstance {
  instance_id: string;
  claim: { id: string; text: string; status: AssessmentStatus | null };
  stance: string;
  verbatim_text: string;
  /** The claim Steward's reading of this appearance, in that claim's voice. */
  reading: { support: InstanceReading["support"]; note: string | null; source_read: boolean } | null;
  /** A quotation with cuts in it: each piece as the document has it, and what each cut left out. */
  quoted_parts?: Array<{ text: string; omitted?: true }>;
}

export interface DocumentSegment {
  id: string;
  parent_id: string | null;
  ordinal: number;
  kind: SourceSegmentKind;
  label: string | null;
  char_start: number;
  char_end: number;
  /** Leaves carry their text; a section's text is its children's. */
  text: string | null;
  instances: DocumentInstance[];
}

/** GET /sources/:id/document: the document as annotated text. */
export interface SourceDocument {
  source_id: string;
  segmented: boolean;
  total_chars: number;
  segments: DocumentSegment[];
  unanchored: DocumentInstance[];
  /** What the graph read the document for: whole (focus null), or a mandate's focus. */
  extractions?: Array<{
    focus: string | null;
    grant_id: string | null;
    grant_name: string | null;
    claims_extracted: number;
    claims_created: number;
    claims_matched: number;
    created_at: string;
  }>;
}

export interface ExaminationFinding {
  id: string;
  segment_id: string | null;
  segment_label: string | null;
  facet: string;
  statement: string;
  evidence: string;
  created_by: string;
  created_at: string;
  audit_notes: Array<{ note: string; created_by: string; created_at: string }>;
  cited_by_claims: string[];
}

/** One row of GET /sources/:id/examinations. No verdict, no status on a finding. */
export interface Examination {
  id: string;
  scope: "claim" | "document";
  // Who decided to spend on it: a Steward on its claim, whoever funded a
  // request bearing on the document (#865), or, before #602, a mandate.
  trigger: "claim" | "request" | "mechanical" | "mandate";
  claim: { id: string; text: string } | null;
  /** The request a document review was asked for in; absent from an older API. */
  request?: { id: string; ask: string; state: RequestState } | null;
  grant_id: string | null;
  source_id: string;
  brief: string;
  facets: string[];
  requested_by: string;
  created_at: string;
  runs: Array<{ id: string; status: string; model: string; spent_usd: number; finished_at: string | null }>;
  coverage: Array<{ segment_id: string; facet: string }>;
  findings: ExaminationFinding[];
}

export interface SourcePage {
  facts: SourceFacts;
  document: SourceDocument | null;
  examinations: Examination[];
  /** Lineage, prominence, and history; absent until the API serves it. */
  context?: SourceContext | null;
}

// GET /sources/:id/context (#507): the document across the whole graph.
// Figures are given as they are, inputs to a reader's judgment; nothing here
// is a verdict on the source.

export interface LineageEntry {
  source: { id: string; title: string; url: string | null; source_type: string; published_date: string | null };
  relations: Array<{ relation_type: ProvenanceEdge["relation_type"]; fidelity: ProvenanceEdge["fidelity"]; claims: number }>;
  claims: number;
  diverges: boolean;
}

export interface LineageSide {
  total: number;
  entries: LineageEntry[];
  /** The tail beyond the cards, by kind, with edge counts by fidelity. */
  rest: Array<{ source_type: string; sources: number; fidelity: Record<string, number> }>;
}

export interface SourceContext {
  lineage: { draws_on: LineageSide; drawn_on_by: LineageSide };
  prominence: {
    reach: { copies: number; direct_copies: number };
    structure: {
      claims: number;
      origin_on: number;
      origin_by_steward: number;
      underlying_on: number;
      downstream: number;
      claims_read: number;
    };
    evidence: {
      readings_by_support: Partial<Record<InstanceReading["support"], number>>;
      read_whole: number;
      claims_citing_findings: number;
      notes: Array<{ claim: { id: string; text: string }; support: InstanceReading["support"]; note: string; read_at: string }>;
    };
  };
  /**
   * What has been asked and done about the document as a whole (#865):
   * reviews of it for its own sake, examinations commissioned for a claim,
   * and the requests bearing on it. Absent from an older API.
   */
  reviews?: {
    document_reviews: Array<{
      examination_id: string;
      created_at: string;
      request: { id: string; ask: string; state: RequestState } | null;
      facets: string[];
      segments_covered: number;
      findings: number;
    }>;
    claim_examinations: number;
    segments: number;
    requests: Array<{ id: string; ask: string; state: RequestState; filed_at: string; live: boolean }>;
  };
  history: Array<{
    at: string;
    kind: "retrieved" | "facts" | "segmented" | "event" | "reading" | "examination" | "finding" | "audit_note" | "citation" | "watch";
    by: string;
    text: string;
    claim: { id: string; text: string } | null;
  }>;
}

// One version of a part of the setup agent runs ran under (GET /setup/parts):
// the constitution, a role prompt, a tool. Text only on the single-version
// read, and only when the part is public.
export interface SetupPart {
  kind: "constitution" | "role" | "tool";
  name: string;
  version: number;
  hash: string;
  public: boolean;
  first_seen_at: string;
  first_seen_commit: string | null;
  source_path: string | null;
  source_url: string | null;
}

export interface SetupPartDetail extends SetupPart {
  content: string | null;
  previous_version: number | null;
}

// ---------------------------------------------------------------------------
// The argument page (#541): GET /arguments/:id with every section, the same
// view get_argument serves to agents and MCP.
// ---------------------------------------------------------------------------

export interface ArgumentEvaluationEntry {
  verdict: string;
  decisive: boolean;
  content: string;
  /** Made under an assessment or estimate of the conclusion that is no longer current. */
  stale: boolean;
  assessment_id: string | null;
  estimate_id: string | null;
  created_at: string | null;
}

export interface ArgumentPremise {
  id: string;
  text: string;
  kind?: string;
  relation: string | null;
  /** Grouped under the argument now; false for a retired argument's premises, read from its written form. */
  grouped: boolean;
  assessment_status: string | null;
  assessment_confidence: number | null;
  assessment_credence: number | null;
  estimate?: unknown;
  page_url: string;
}

export interface ArgumentInstanceItem {
  id: string;
  source: { id: string; url: string | null; title: string | null };
  verbatim_text: string;
  context: string | null;
  /** advances | criticizes | mentions */
  stance: string;
  /** full | premise_unstated | strawman, or null */
  reading: string | null;
  stated_shows?: ValueShown | null;
  speaker: string | null;
  publication: string | null;
  source_date: string | null;
  link: string | null;
  recorded_by: string;
  recorded_at: string | null;
  // Whether the Steward of the argument's node has reviewed it (§VII.4).
  reviewed?: boolean;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  // Whether the page marks it as not yet reviewed (on an assessed node).
  marked_unreviewed?: boolean;
}

export interface ArgumentPage {
  argument: {
    id: string;
    page_url?: string;
    conclusion: { id: string; text?: string; kind?: string; page_url?: string };
    name: string | null;
    stance: string;
    shows?: ValueShown | null;
    written_form: string;
    has_written_form: boolean;
    created_at: string | null;
    retired: { at: string | null; reason: string | null } | null;
    merged_into: string | null;
  };
  evaluation: ArgumentEvaluationEntry | null;
  // Only where more than one evaluation is in force for the reader: how many, and each.
  evaluations_in_force?: number;
  evaluations?: ArgumentEvaluationEntry[];
  evaluation_history: ArgumentEvaluationEntry[];
  premises: ArgumentPremise[];
  instances: ArgumentInstanceItem[];
  instances_total: number;
}

// An agent run (GET /runs/:id): public in full, or withheld with reasons.
export interface RunSetupPart {
  kind: string;
  name: string | null;
  hash: string;
  version: number | null;
}

export interface RunSummary {
  id: string;
  agent: string;
  public: boolean;
  private_reasons: string[];
  claim_id: string | null;
  started_at: string;
  finished_at: string | null;
  outcome: string | null;
  error: string | null;
  steps_counted: number;
  steps_recorded: number;
  skills: string[] | null;
  wrote_to_graph: boolean;
  commit: string | null;
  commit_url: string | null;
  model_calls: number;
  cost_usd: number;
  setup: {
    commit: string | null;
    model: string;
    effort: string | null;
    maxTokens: number | null;
    temperature: number | null;
    parts: RunSetupPart[];
  } | null;
}

export interface WithheldRun {
  id: string;
  agent: string;
  withheld: true;
  public: false;
  private_reasons: string[];
}

export interface RunStepSummary {
  seq: number;
  kind: string;
  created_at: string;
  summary: string;
  chars: number;
  tools: string[];
}

export interface RunStep {
  seq: number;
  kind: string;
  created_at: string;
  content: unknown;
}

// The claim card (GET /claims/:claim_id/card): the graph's judgment of one
// node, whole, in a small fixed shape. Every key is always present; a value
// that does not exist yet is null. Embeds read this and nothing else.
export interface ClaimCard {
  id: string;
  kind: "claim" | "quantity" | "question" | string;
  text: string;
  /** active | merged | deprecated | archived. */
  state: string;
  /** A claim's status; null when unassessed and for the other kinds. */
  assessment_status: string | null;
  /** How sure the Steward is of the status (or a question's standing), 0..1. Not shown to readers. */
  assessment_confidence: number | null;
  /** The probability the claim is true, as its assessment states it; null where none was stated. Optional while API deploys race the frontend. */
  assessment_credence?: number | null;
  /** The work behind the assessment in force; null where its run kept no count. */
  assessment_work?: AssessmentWork | null;
  /** The other reading (§IV.2): the status the evidence could otherwise be read as; null where none was named. Optional while API deploys race the frontend. */
  assessment_alternative_status?: string | null;
  /** A question's standing; null for the other kinds and until judged. */
  standing: string | null;
  /** A quantity's current estimate and unit; null for the other kinds. */
  estimate: QuantityEstimate | null;
  unit: QuantityUnit | null;
  /** How actively the claim is disputed, 0..1; reported beside the status. */
  contestation: number | null;
  assessed_at: string | null;
  updated_at: string;
  page_url: string;
  /** Null unless the id asked for was merged into another node (#884). */
  resolved_from?: ResolvedFrom | null;
}

// --- views stated to the graph directly (constitution §II.7) --------------------

export type StatedViewRelation = "differs" | "agrees" | "not_assessed" | "not_comparable";

/** What became of the reasons a stated view gave: waiting for the node's Steward, or its answer. */
export interface StatedViewChallenge {
  state: "waiting" | "answered";
  sent_at: string;
  answered_at: string | null;
  outcome: "changed" | "no_change" | "disagree" | null;
  note: string | null;
}

/**
 * One account's statement of its own view on a node, set beside the judgment
 * in force. The statement, the stance and the stake are the speaker's; the
 * judgment and the comparison are the graph's.
 */
export interface StatedView {
  id: string;
  contribution_id: string;
  instance_id: string;
  source_id: string | null;
  node: { id: string; kind: "claim" | "quantity" | "question"; text: string; page_url: string };
  speaker: { id: string; name: string; verified: boolean };
  stated_at: string;
  current: boolean;
  stance: string;
  stance_as_stated?: string;
  probability: number | null;
  figure: QuantityEstimate | null;
  statement: string;
  stake: string | null;
  gave_reasons: boolean;
  challenge: StatedViewChallenge | null;
  record_url: string;
  detached?: { reason: string | null };
  judgment: {
    status: string | null;
    credence: number | null;
    estimate: QuantityEstimate | null;
    standing: string | null;
    assessed_at: string;
  } | null;
  comparison: {
    relation: StatedViewRelation;
    direction: string | null;
    basis: string | null;
    summary: string;
  };
  stated: "before_current_assessment" | "after_current_assessment" | null;
}

export interface StatedViewList {
  summary: {
    total: number;
    by_relation: Record<StatedViewRelation, number>;
    by_direction: Record<string, number>;
  };
  stated_views: StatedView[];
  total: number;
  limit: number;
  offset: number;
}

/** The stated view a contribution carries, on the contribution's own record. */
export interface ContributionStatedView {
  id: string;
  speaker: { id: string; name: string; verified: boolean };
  stated_at: string;
  stance: string;
  probability: number | null;
  figure: QuantityEstimate | null;
  statement: string;
  reasons: string | null;
  stake: string | null;
  source_id: string | null;
  instance_id: string | null;
  challenge: StatedViewChallenge | null;
}

/** A pass on a node under way: running, or queued as an order waits. */
export interface AssessmentUnderWay {
  state: "running" | "queued";
  since: string | null;
}

// ---------------------------------------------------------------------------
// Artifacts that keep a document: models (#488) and artifacts of other
// kinds (#1324). These mirror src/services/model-service.ts and
// src/services/artifact-document-service.ts.
// ---------------------------------------------------------------------------

/** The document a model's or another artifact's Steward writes in its passes: markdown with the embeds a saved page uses. */
export interface ArtifactDocument {
  body: string;
  revision: number;
  updated_at: string;
  history: Array<{ revision: number; at: string }>;
}

/** A node an artifact presents, with the graph's own judgment of it. */
export interface PresentedNode {
  id: string;
  text: string;
  kind: "claim" | "quantity" | "question";
  status: string | null;
  credence: number | null;
  standing: QuestionStanding | null;
  estimate: QuantityEstimate | null;
  unit: QuantityUnit | null;
  changed_since: boolean;
  judgments_in_force?: number;
}

export interface ArtifactAssessment {
  id: string;
  fidelity: ListFidelity;
  summary: string | null;
  reasoning_trace: string;
  gaps: string | null;
  confidence: number | null;
  model: string | null;
  run_id: string | null;
  assessed_at: string;
}

export type ModelCoherence = "coherent" | "strained" | "incoherent";
export type ModelAdequacy = "reliable" | "useful_approximation" | "contested" | "poor" | "untested";
export type ModelHeadline = ModelAdequacy | "superseded";
export type ModelRelationWord =
  | "rival"
  | "refines"
  | "special_case_of"
  | "variant_of"
  | "builds_on"
  | "component_of"
  | "refined_by"
  | "has_special_case"
  | "has_variant";

export interface ModelRelation {
  id: string;
  /** Read from this model's side. */
  relation: ModelRelationWord;
  other: { id: string; title: string; headline: ModelHeadline | null; fidelity: ListFidelity | null; page_url: string };
  note: string;
}

export interface ModelRegime {
  regime: string;
  adequacy: ModelAdequacy;
  basis: string;
}

export interface ModelAssessment extends ArtifactAssessment {
  coherence: ModelCoherence | null;
  coherence_basis: string | null;
  regimes: ModelRegime[];
  comparison: string | null;
  headline: ModelHeadline | null;
}

export interface ModelDetail {
  document: ArtifactDocument | null;
  relations: ModelRelation[];
  /** The nodes the description presents. */
  nodes: PresentedNode[];
  fidelity: ListFidelity | null;
  coherence: ModelCoherence | null;
  headline: ModelHeadline | null;
  assessment: ModelAssessment | null;
  stale: boolean | null;
  changed_nodes: number;
}

/** One schema a view has carried. */
export interface ViewVersion {
  version: number;
  /** Why it replaced the one before it; null on the first. */
  reason: string | null;
  created_at: string;
  superseded_at: string | null;
}

export interface ViewArtifactDetail {
  spec: { statement: string } | null;
  schema: unknown;
  schema_version: number | null;
  /** The content, each node filled in; null while `revision` is 0. */
  data: unknown;
  revision: number;
  written_at: string | null;
  versions: ViewVersion[];
  nodes: PresentedNode[];
  fidelity: ListFidelity | null;
  assessment: ArtifactAssessment | null;
  stale: boolean | null;
  changed_nodes: number;
}

/** A view a private graph released (the API's GET /released-views/:id). */
export interface ReleasedView {
  id: string;
  page_url: string;
  title: string | null;
  specification: string | null;
  publisher: string;
  note: string;
  schema_version: number | null;
  superseded: { by_version: number; current_version: number } | null;
  revision: number | null;
  written_at: string | null;
  fidelity: ListFidelity | null;
  assessed_at: string | null;
  assessment: string | null;
  gaps: string | null;
  released_at: string | null;
  data: unknown;
  release: { began_at: string; began: string | null; ended_at: string | null };
  history: Array<{
    offered_at: string;
    outcome: "released" | "replaced" | "not_released";
    in_words: string;
    released_at: string | null;
    schema_version: number | null;
    revision: number | null;
    decided: Array<{ the_gate: string; in_words: string }>;
    let_go_by: "person" | "redactor" | "setting" | null;
    acts: Array<{ act: string; by: string; in_words: string; at: string }>;
    policy_version: number | null;
    fingerprint: { format: number | string; root: string } | null;
  }>;
}

export interface OtherArtifactDetail {
  document: ArtifactDocument | null;
  nodes: PresentedNode[];
  fidelity: ListFidelity | null;
  assessment: ArtifactAssessment | null;
  stale: boolean | null;
  changed_nodes: number;
}
