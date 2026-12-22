/**
 * The one reading of a node that `get_claim` returns (#774), for every
 * caller: the graph's own agents (Stewards, Curator, Reviewer, Arbitrator,
 * Audit, Consistency Checker, Researcher, Grantmaker, Lookout) and MCP
 * clients. There used to be two tools named `get_claim` with different
 * payloads, so a skill shared across roles could not say what the tool
 * returned. Now there is one view, one description and one set of
 * `include` sections, and a caller asks for the sections its work needs.
 *
 * The base view is everything cheap enough to read on every call: the node
 * row, its current assessment, what examination it has had and what has
 * changed under the judgment since, the kind's record, the formalization
 * record, the requests bearing on it, and counts. Sections that grow with
 * the graph (arguments, subclaims, instances, dependents, related links,
 * findings, check records) come only when asked for.
 */
import { lastPassOutcome } from "./pass-outcome-service.js";
import { waitingMessages } from "./inbox-service.js";
import { loadConfig } from "../config.js";
import { rawQuery } from "../db/client.js";
import { getClaimById, getClaimInstances } from "./claim-service.js";
import { valuesByLabelOf, withLayer, withSetAside } from "./overlay-service.js";
import { RESOLVED_FROM_DESCRIPTION, resolveClaimId } from "./claim-alias-service.js";
import { getCurrentAssessment } from "./assessment-service.js";
import { judgmentsInForce, nodeVersions, severalInForceNote } from "./judgment-version-service.js";
import { lowerRowSql } from "./layer-service.js";
import { mirroredFacts } from "./mirrored-node-service.js";
import { arrivedOn } from "./gate-selection.js";
import { oneLabelOnly } from "./judgment-version-service.js";
import {
  getArgumentsForClaim,
  getEvaluationStateForClaim,
  getRetiredArgumentsForClaim,
  hasWrittenForm,
} from "./argument-service.js";
import { getSubclaimCount, listClaimDependents } from "./tree-service.js";
import { getTagsForSubject } from "./tag-service.js";
import {
  getClaimFormalizationRecord,
  leanChecksByArgument,
  listLeanChecksForClaim,
} from "./formalization-service.js";
import { getQuantityDetail, getThresholdOf } from "./quantity-service.js";
import { getQuestionDetail } from "./question-service.js";
import { getArtifactDetail } from "./safety-case-service.js";
import { listRequests } from "./request-service.js";
import { countClaimInstances } from "./claim-instance-service.js";
import { listUnplacedPassages } from "./argument-instance-service.js";
import { getClaimSourceMap, getSourceMapSummary } from "./source-map-service.js";
import { listRelatedClaims } from "./claim-link-service.js";
import { listFindings } from "./finding-service.js";
import {
  SINCE_ASSESSED_DESCRIPTION,
  getJudgmentInputs,
  sinceAssessed,
  summarizeJudgmentChanges,
} from "./judgment-inputs-service.js";
import {
  COVERAGE_DESCRIPTION,
  COVERAGE_ROW_DESCRIPTION,
  coverage,
  coverageRow,
  summarizeCoverage,
} from "./coverage-service.js";
import { developerDisclosure } from "../llm/model-developers.js";
import { RETIRED_DESCRIPTION, getRetirement } from "./claim-lifecycle-service.js";
import {
  STEWARD_PARKED_DESCRIPTION,
  stewardParkSelectSql,
  stewardParkedField,
  type StewardParkRow,
} from "./steward-park-reason.js";

/** The optional sections of the view, in the order the description gives them. */
export const CLAIM_VIEW_INCLUDES = [
  "arguments",
  "subclaims",
  "provenance",
  "dependents",
  "related",
  "findings",
  "proofs",
  "judgment_inputs",
] as const;
export type ClaimViewInclude = (typeof CLAIM_VIEW_INCLUDES)[number];

/** A hub claim has hundreds of dependents; one page by importance is the default. */
export const DEFAULT_DEPENDENTS_PAGE = 25;
export const MAX_DEPENDENTS_PAGE = 100;
/** Findings are a courtesy list for the node's Steward, not an archive. */
const FINDINGS_LIMIT = 10;
/**
 * Requests bearing on one node, newest first, as GET /claims/:id serves them.
 * A tool result is context the reader carries for the rest of its session,
 * so the view shows one page; `requests_total` says when there are more
 * (list_requests with claim_id pages through all, where the reader has it).
 */
const REQUESTS_LIMIT = 20;

/** The tool description every surface shares (agents and MCP alike). */
export const CLAIM_VIEW_DESCRIPTION =
  "Open one node (a claim, a quantity, a question or a list) as the graph records " +
  "it. Every read returns: `claim` (its `kind`, canonical form, type, " +
  "state, importance, contestation, tags, page_url, and Steward state: " +
  "`stewarded_at` null means no Steward has worked it yet, whatever " +
  "decomposition_status says; it moves when a pass starts, and `last_pass` says what the " +
  "last finished pass concluded); `assessment`, the current verdict with its " +
  "reasoning (its `id`, which a finding cites; a status, a confidence that the status is the right reading " +
  "of the evidence, and a credence that the claim is true where one number " +
  "is honest, else null, and `marginal_yield`, how much another pass " +
  "would add; `relabeled_from`, when set, names the retired label " +
  "(contested, unsupported) a migration carried the status over from: it " +
  "has not been re-judged, so treat it as provisional, not a finding); the kind's record, since a quantity or a " +
  "question has no `assessment` (`quantity`: definition, the graph's " +
  "estimate with its work and marginal_yield (`assessed.id` is what a " +
  "finding cites, `assessed.run_id` the run that wrote it), the figures sources state, readings and cuts; " +
  "`question`: standing with its confidence and marginal_yield " +
  "(`assessment.id` is what a finding cites, `assessment.run_id` the run that wrote it), answers, presuppositions, " +
  "subquestions; " +
  "`list` on a list (§II.6): its specification, its entries in order with each entry's verdict and why it qualifies, " +
  "what was considered and left out, its fidelity with the assessment (`assessment.id` is what a finding cites, as an artifact_assessment), " +
  "and `stale`, true when an entry moved, joined or left since the list was judged; a list's fidelity is never a verdict on its entries; " +
  "`safety_case` on a safety case (§II.6): its specification (system, deployment, standard, framework), `conclusion` with the graph's own " +
  "assessment of it, its structure (`elements`: claims, steps with their building block, side claims, evidence, defeaters with where each " +
  "stands, assumptions with who accepted them, other cases it relies on with their verdicts, and models it relies on with the `regime` and " +
  "the model's judgment there, each presenting a graph node with that node's own judgment), `form` (where it fails its framework's form), " +
  "`counts_against`, `succeeds` and `succeeded_by` (earlier and later cases, each with what changed), its " +
  "fidelity, and `verdict`: whether the case establishes its conclusion to its standard, which is a statement about the case and is not the " +
  "conclusion's assessment; a defeater is the case's name for the part an ordinary claim plays in it; " +
  "`view` on a view (§II.6): its specification, `schema` (the form its content takes; `x-minerval-node` marks a place that holds a node), " +
  "`data` (the content, each node filled in with its judgment as the graph holds it now; null while `revision` is 0), `versions` (every " +
  "schema it has carried, with why each replaced the last), `nodes`, its fidelity and `stale`; " +
  "`model` on a model (§II.6), which is the one its title names: `document` " +
  "(its description, markdown with figures whose embeds name nodes, written by its Steward; absent before its first pass), " +
  "`nodes` (what it presents, each with its own judgment), `relations` to other models, and its judgment: fidelity, " +
  "`coherence`, `assessment.regimes` (adequacy in each regime it is used for), `assessment.comparison` and `headline` where " +
  "one is honest; " +
  "`artifact` on an artifact of another kind (§II.6), the one its title names: `document` (markdown whose embeds name nodes, " +
  "written by its Steward; absent before its first pass), `nodes` (what it presents, with each node's own judgment), its fidelity " +
  "and `stale`; " +
  "`threshold_of` on a claim that cuts a quantity); `coverage`, " +
  COVERAGE_DESCRIPTION +
  "; `since_assessed` (once " +
  "the node has been judged), " +
  SINCE_ASSESSED_DESCRIPTION +
  " (include `judgment_inputs` to see which nodes and sources); `preliminary_seed`, the " +
  "parent Steward's prior, only while the node is unassessed; the " +
  "formalization record (`formalization`, `formalization_pending`, " +
  "`formalization_history`, `verification`, `lean_checks`), null or empty " +
  "when there is none; `waiting_messages`, what has arrived for the node's " +
  "Steward since its last pass and has not yet been weighed (each with its " +
  "trigger, sender, date, the start of its text, and in `body` the text whole where that was cut); `requests` bearing on the node (the newest " +
  `${REQUESTS_LIMIT}, with \`requests_total\` beside them); \`subclaim_count\`, ` +
  "`instance_count`, and `source_map` (the account of what the support " +
  "rests on). Contestation (how actively the claim is disputed, 0..1) is " +
  "not a status. Add sections with `include`: `arguments` (each with its " +
  "written form and current evaluation; as `retired_arguments` any " +
  "its Steward retired, with the reason; and as " +
  "`unplaced_argument_passages` passages where sources reason about the " +
  "claim that matched none of its arguments at ingestion), `subclaims` (the direct " +
  "subclaims, one row per argument each serves, with the edge's reasoning " +
  "and their standing and credence, and `coverage`, " +
  COVERAGE_ROW_DESCRIPTION +
  ". " +
  STEWARD_PARKED_DESCRIPTION +
  "), " +
  "`provenance` (the instances with their readings and any interest " +
  "recorded for their source, and the edges among their sources), `dependents` (one page ranked by importance, with " +
  "`dependents_total`), `related` (lateral see-also links, never " +
  "dependencies, with their standing and credence), `findings` (the " +
  "newest findings already noted on the node, with `findings_note` when " +
  "there are more), " +
  "`proofs` (every Lean check record), `judgment_inputs` (what the " +
  "judgment in force was made against, input by input: each node under it " +
  "with the id of the judgment it had then and has now, nodes added under " +
  "it since, sources attached or detached since, and notices on its " +
  "sources since). " +
  RESOLVED_FROM_DESCRIPTION +
  " " +
  RETIRED_DESCRIPTION +
  " Free.";

/**
 * What the description adds on a deployment with more than one label, and
 * nowhere else: how a read says which layer a row is at.
 */
export const CLAIM_VIEW_LAYERS_DESCRIPTION =
  " On this graph each argument, subclaim edge, instance, link, tag, cut, reading and answer carries `label`, the " +
  "label it is recorded at. An edge or argument a label you read has set aside carries `set_aside` (the label, " +
  "its reason, since when) and is not one the judgment at that label rests on. Where a label you read holds " +
  "its own importance or contestation for the node, `importance` and `contestation` are the ones in effect " +
  "for you and `importance_by_label` lists each.";

export const CLAIM_VIEW_INCLUDE_DESCRIPTION =
  "Sections to add to the base view; none by default. Ask for the ones " +
  "your work needs: each costs context.";

export interface ClaimViewOptions {
  include?: readonly string[];
  dependentsLimit?: number;
  dependentsOffset?: number;
}

function claimPageUrl(claimId: string): string {
  return `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/claims/${claimId}`;
}

export function formatClaimViewAssessment(
  a: {
    id: string;
    status: string;
    confidence: number;
    alternativeStatus?: string | null;
    claimCredence: number | null;
    summary: string | null;
    reasoningTrace: string;
    assessedAt: Date;
    marginalYield?: number | null;
    model?: string | null;
    runId?: string | null;
    relabeledFrom?: string | null;
  } | null
) {
  if (!a) return null;
  return {
    // The verdict's own id: what a finding cites (note_finding refs) so it
    // still points at what it rested on after a reassessment (#890).
    id: a.id,
    status: a.status,
    // Verdict confidence: how sure the Steward is of the status, not P(true).
    confidence: a.confidence,
    // The other reading (§IV.2); null where none was named.
    alternative_status: a.alternativeStatus ?? null,
    // Credence that the claim is true; null where one number would be false
    // precision (constitution §IV.2).
    claim_credence: a.claimCredence ?? null,
    // Reader-facing body first; fall back to the trace for pre-split rows.
    summary: a.summary ?? a.reasoningTrace,
    reasoning_trace: a.reasoningTrace,
    // The Steward's exit judgment: how much another, stronger pass would
    // improve this assessment (0..1), so a re-pass sees the whole prior
    // judgment (#760). null when not stated.
    marginal_yield: a.marginalYield ?? null,
    assessed_at: a.assessedAt.toISOString(),
    // The assessor behind the verdict (#294); null for legacy rows.
    model: a.model ?? null,
    // The run that wrote this verdict (GET /runs/:id); null when written
    // outside a traced run or before runs were linked.
    run_id: a.runId ?? null,
    // The retired label (contested, unsupported) a migration carried this
    // status over from (0066, #524); not yet re-judged, so the status is
    // provisional, not a finding (#848). null otherwise.
    relabeled_from: a.relabeledFrom ?? null,
  };
}

/**
 * Add the developer disclosure (#534) to a formatted assessment when the
 * claim names the developer of the model that assessed it. Absent otherwise,
 * as GET /claims/:id serves it.
 */
function withDeveloperDisclosure(
  formatted: ReturnType<typeof formatClaimViewAssessment>,
  model: string | null | undefined,
  claimText: string,
  tagNames: readonly string[]
) {
  if (!formatted) return formatted;
  const disclosure = developerDisclosure(model, claimText, tagNames);
  return disclosure ? { ...formatted, developer_disclosure: disclosure } : formatted;
}

function iso(d: Date | string | null | undefined): string | null {
  if (d == null) return null;
  return d instanceof Date ? d.toISOString() : d;
}

/**
 * The view of one node, or null when no node has that id. A malformed id
 * throws the database's own error (22P02), which callers translate.
 */
export async function getClaimView(
  requestedId: string,
  opts: ClaimViewOptions = {}
): Promise<Record<string, unknown> | null> {
  // A merged id resolves to its survivor (#884, constitution §II.9): the view
  // below is the survivor's, and `resolved_from` says which id was asked.
  const resolution = await resolveClaimId(requestedId);
  if (!resolution) return null;
  const claimId = resolution.id;
  const claim = await getClaimById(claimId);
  if (!claim) return null;
  const include = new Set(opts.include ?? []);
  const kind = claim.kind ?? "claim";

  const [
    assessment,
    tags,
    formalizationRecord,
    quantity,
    thresholdOf,
    question,
    artifact,
    requests,
    subclaimCount,
    instanceCount,
    sourceMap,
    kindJudgment,
    waiting,
    changes,
    covered,
    labelled,
    mirrored,
    arrived,
    lastPass,
  ] = await Promise.all([
    getCurrentAssessment(claimId),
    // Navigation, never the payload: a tag read failure is an empty list.
    getTagsForSubject("claim", claimId).catch(() => []),
    // The formalization record (#435): the published statement, any draft or
    // reviewed version awaiting publication, every version's status, and the
    // newest checks. One cheap query for a claim with no statement.
    getClaimFormalizationRecord(claimId),
    // The kinds' records (constitution §II.1, §II.5), as GET /claims/:id serves them.
    kind === "quantity" ? getQuantityDetail(claimId) : null,
    kind === "claim" ? getThresholdOf(claimId) : null,
    kind === "question" ? getQuestionDetail(claimId) : null,
    kind === "artifact" ? getArtifactDetail(claimId) : null,
    // Requests degrade to none rather than failing the read, as tags do.
    listRequests({ claimId, limit: REQUESTS_LIMIT }).catch(() => ({ items: [], total: 0 })),
    getSubclaimCount(claimId),
    // Detached instances never count.
    countClaimInstances(claimId),
    // The Steward's source map (#286): a claim-level summary, null until
    // written. A failure loses the map, never the read.
    getSourceMapSummary(claimId).catch(() => null),
    // A quantity's or question's own judgment fields beside its record: the
    // estimate's yield, and a question's confidence and yield (#755, #760).
    kindJudgmentFields(claimId, kind),
    // What is waiting for the node's Steward (inbox-service.ts). Shown so
    // readers and funders can see what the assessment has not yet weighed;
    // a read failure loses the list, never the read.
    waitingMessages(claimId).catch(() => []),
    // What has changed under the judgment in force (#566), whichever kind
    // keeps it. A read failure loses the field, never the read: absent is
    // "not said", which a reader cannot mistake for "unchanged".
    summarizeJudgmentChanges([claimId]).catch(() => null),
    // What examination the node has had (#543). A read failure loses the
    // field, never the read: absent is "not said", never "examined".
    summarizeCoverage([claimId]).catch(() => null),
    // Where the deployment has more than one label: the node's own, and
    // the versions of its judgment the reader may read (null elsewhere).
    nodeVersions(claimId, kind),
    // Where the deployment mirrors the public graph and this node is one
    // of the public graph's: that it is, and as of when (null elsewhere).
    mirroredFacts(claimId),
    // Where the node came through a gate from a label the reader's does not
    // read (gate-selection.ts, #1363): from where, what was held back, and
    // that label's judgments, never in force here. Nothing is asked on a
    // graph with one label, and a failed read loses the field, never the view.
    oneLabelOnly() ? null : arrivedOn(claimId).catch(() => null),
    // What the last finished pass concluded (#1027), beside stewarded_at.
    // A failed read loses the line, never the view.
    lastPassOutcome(claimId).catch(() => null),
  ]);
  const since = sinceAssessed(changes?.get(claimId));
  const examination = coverage(covered?.get(claimId.toLowerCase()));
  // A node no longer active says when, by whom and why it was retired, and
  // which nodes carry on what it stated (#962). A failure loses the field,
  // never the read; `claim.state` still says the node is not active.
  const retired = claim.state !== "active" ? await getRetirement(claimId).catch(() => null) : null;

  // Steward-seeded prior (#285): the hint the parent claim's Steward left
  // when it minted this node. Served only while the node has no current
  // assessment: once its own Steward has judged, the seed is history and
  // must not sit beside the verdict as a second opinion.
  const preliminarySeed =
    !assessment && (claim.seedCredence != null || claim.seedNote != null)
      ? {
          credence: claim.seedCredence,
          note: claim.seedNote,
          seeded_by_claim_id: claim.seedSourceClaimId,
        }
      : null;

  const payload: Record<string, unknown> = {
    // First, so a reader meets it before the verdict it qualifies.
    ...(resolution.resolvedFrom ? { resolved_from: resolution.resolvedFrom } : {}),
    ...(retired ? { retired } : {}),
    claim: {
      id: claim.id,
      kind,
      canonical_form: claim.text,
      claim_type: claim.claimType,
      state: claim.state,
      decomposition_status: claim.decompositionStatus,
      importance: claim.importance,
      // How actively the claim is disputed or consulted (0..1), kept apart
      // from the status (#524). null = not yet judged.
      contestation: claim.contestation ?? null,
      // Where a label the reader reads holds its own importance or
      // contestation for the node: each label's value, the one in effect
      // for the reader marked (it is the one given above), and the node's
      // own last.
      ...valuesByLabelOf(claim),
      domains: claim.domains ?? [],
      tags: tags.map((t) => ({ slug: t.slug, name: t.name, ...(t.label ? { label: t.label } : {}) })),
      // Whether a Steward has actually worked this node (#415).
      // decomposition_status flips to "complete" at onboarding, when the
      // node is handed to its Steward, so on its own it cannot tell "never
      // structured" from "structured and judged to need no children".
      // stewarded_at is null, and steward_state 'pending' or 'deferred',
      // until a Steward run has started; 'done' once one has finished.
      steward_state: claim.stewardState ?? null,
      stewarded_at: iso(claim.stewardedAt),
      // stewarded_at moves when a pass starts, and says nothing of how it
      // ended (#1027): this is what the last finished pass concluded (a new
      // assessment, a logged decision that the one in force stands, a pause,
      // or no conclusion). Null when no pass has reported one.
      last_pass: lastPass,
      // Why the canonical form runs in the direction it does (#360), so a
      // Steward improving the wording keeps the polarity every stance is
      // read against. Null for claims minted before the note existed.
      canonical_direction_note: claim.canonicalDirectionNote ?? null,
      created_at: iso(claim.createdAt),
      updated_at: iso(claim.updatedAt),
      page_url: claimPageUrl(claim.id),
      // Who may read the node, on a deployment with more than one label.
      ...(labelled ? { label: labelled.label } : {}),
    },
    // The versions of the node's judgment, one for each label that has one
    // and that the reader may read (judgment-version-service.ts). The
    // judgment served just below is the first of them.
    ...(labelled ? { versions: labelled.versions } : {}),
    // Where a label the asker reads examined the node and left the judgment
    // it reads standing (left-standing-service.ts), and the labels the
    // asker reads at which it has been neither judged nor examined.
    ...(labelled && labelled.left_standing.length > 0 ? { left_standing: labelled.left_standing } : {}),
    ...(labelled && labelled.not_examined_at.length > 0 ? { not_examined_at: labelled.not_examined_at } : {}),
    // Where more than one of them is in force for the asker, the judgment below is only the most recently made.
    ...(labelled && labelled.in_force > 1
      ? { judgments_in_force: labelled.in_force, judgments_in_force_note: severalInForceNote(labelled.in_force) }
      : {}),
    // That the node is the public graph's, read through the mirror, and as
    // of when (mirrored-node-service.ts). Absent for a node of this
    // deployment's own.
    ...(mirrored ? { mirrored } : {}),
    ...(arrived ? { came_through_a_gate: arrived } : {}),
    assessment: withDeveloperDisclosure(
      formatClaimViewAssessment(assessment),
      assessment?.model,
      claim.text,
      tags.map((t) => t.name)
    ),
    // Beside the verdict, and present where there is none: a null
    // assessment alone does not say whether a quantity or a question has
    // been judged, and `coverage` says it for every kind.
    ...(examination ? { coverage: examination } : {}),
    // Beside the verdict it qualifies; for a quantity or a question, whose
    // judgment sits in the kind's record below, it describes that one.
    ...(since ? { since_assessed: since } : {}),
    ...(preliminarySeed ? { preliminary_seed: preliminarySeed } : {}),
    quantity: quantity ? { ...quantity, ...kindJudgment } : quantity,
    threshold_of: thresholdOf,
    question: question ? { ...question, ...kindJudgment } : question,
    ...(artifact?.list ? { list: { ...artifact.list, ...kindJudgment } } : {}),
    ...(artifact?.timeline ? { timeline: { ...artifact.timeline, ...kindJudgment } } : {}),
    ...(artifact?.safety_case ? { safety_case: { ...artifact.safety_case, ...kindJudgment } } : {}),
    ...(artifact?.view ? { view: { ...artifact.view, ...kindJudgment } } : {}),
    ...(artifact?.model ? { model: { ...artifact.model, ...kindJudgment } } : {}),
    ...(artifact?.artifact ? { artifact: { ...artifact.artifact, ...kindJudgment } } : {}),
    ...formalizationRecord,
    waiting_messages: waiting,
    requests: requests.items.map((r) => ({
      ...r,
      // The Steward of the one node a request bears on keeps it.
      kept_by_this_node:
        r.keeper?.kind === "steward" &&
        r.bears_on?.length === 1 &&
        r.bears_on[0]!.id === claimId,
    })),
    requests_total: requests.total,
    subclaim_count: subclaimCount,
    // The instances themselves come with include: ["provenance"].
    instance_count: instanceCount,
    source_map: sourceMap,
  };

  const sections: Promise<void>[] = [];

  if (include.has("arguments")) {
    sections.push(
      (async () => {
        const [args, retired, evaluations, checks] = await Promise.all([
          getArgumentsForClaim(claimId),
          getRetiredArgumentsForClaim(claimId),
          getEvaluationStateForClaim(claimId),
          // The checker record behind a machine-checked argument (§2.3).
          leanChecksByArgument(claimId).catch(() => new Map()),
        ]);
        const evaluationByArgument = new Map(evaluations.map((e) => [e.argument_id, e]));
        const listed = args.map((a) => {
          const e = evaluationByArgument.get(a.id);
          return {
            id: a.id,
            name: a.name,
            stance: a.stance,
            ...(a.shows ? { shows: a.shows } : {}),
            content: a.content,
            // False while content is still the creation-time label: the
            // Steward owes this argument a write_argument call (#129, #747).
            has_written_form: hasWrittenForm(a),
            // The Steward's current judgment of the inference (#173); null
            // when never evaluated. `stale` means it was derived under an
            // assessment that is no longer current.
            evaluation:
              e && e.verdict != null
                ? { verdict: e.verdict, decisive: e.decisive, content: e.content, stale: e.stale }
                : null,
            lean_check: checks.get(a.id) ?? null,
          };
        });
        // Which layer each argument is at, and which of them a label the
        // reader reads has set aside (overlay-service.ts).
        payload.arguments = await withSetAside("arguments", await withLayer("arguments", listed, (a) => a.id), (a) => a.id);
        // Passages where sources reason about the claim that matched none
        // of its arguments at ingestion (#541), waiting for the Steward to
        // place or dismiss them.
        const unplaced = await listUnplacedPassages(claimId);
        if (unplaced.total > 0) {
          payload.unplaced_argument_passages = unplaced.items.map((p) => ({
            instance_id: p.id,
            source: { id: p.source_id, url: p.source_url, title: p.source_title },
            verbatim_text: p.verbatim_text,
            context: p.context,
            stance: p.stance,
            direction: p.direction,
          }));
          payload.unplaced_argument_passages_total = unplaced.total;
        }
        // Retired arguments (#741) are history: listed apart, by name and
        // reason, so a Steward does not rebuild one it or a predecessor
        // retired.
        if (retired.length > 0) {
          payload.retired_arguments = retired.map((a) => ({
            id: a.id,
            name: a.name,
            stance: a.stance,
            retired_at: iso(a.retiredAt),
            reason: a.retiredReason,
          }));
        }
      })()
    );
  }

  if (include.has("subclaims")) {
    sections.push(
      (async () => {
        const listed = await listDirectSubclaims(claimId);
        // Which layer each edge is at, and which a label the reader reads
        // has set aside: such an edge stays listed, marked, and is not
        // one the judgment at that label rests on.
        const subclaims = await withSetAside(
          "claim_relationships",
          await withLayer("claim_relationships", listed, (sc) => sc.edge_id),
          (sc) => sc.edge_id
        );
        payload.subclaims = subclaims;
        // Derived from the rows, never a stored counter (#417): an edge
        // shared by two arguments is two rows but one child (#437).
        payload.subclaims_assessed = new Set(
          subclaims.filter((sc) => sc.assessment_status != null).map((sc) => sc.edge_id)
        ).size;
      })()
    );
  }

  if (include.has("provenance")) {
    sections.push(
      (async () => {
        // The instances, each with the reading recorded from opening its
        // source against the claim (#286), the edges from instances to the
        // documents they draw on, and the relations among those documents.
        const [instances, full] = await Promise.all([
          getClaimInstances(claimId),
          getClaimSourceMap(claimId).catch(() => null),
        ]);
        payload.instances = await withLayer(
          "claim_instances",
          instances.map((inst) => ({
            ...inst,
            reading: full?.readings[inst.id] ?? null,
          })),
          (inst) => inst.id
        );
        payload.provenance_edges = full?.edges ?? [];
        payload.source_relationships = full?.source_relationships ?? [];
      })()
    );
  }

  if (include.has("dependents")) {
    sections.push(
      (async () => {
        // Paginated: a hub claim has hundreds. `dependents` stays an array;
        // `dependents_total` says how many there are in all.
        const limit = Math.min(
          MAX_DEPENDENTS_PAGE,
          Math.max(1, Math.floor(opts.dependentsLimit ?? DEFAULT_DEPENDENTS_PAGE))
        );
        const offset = Math.max(0, Math.floor(opts.dependentsOffset ?? 0));
        const { dependents, total } = await listClaimDependents(claimId, { limit, offset });
        payload.dependents = dependents;
        payload.dependents_total = total;
      })()
    );
  }

  if (include.has("related")) {
    sections.push(
      (async () => {
        // Lateral links (#436): claims a reader of this one would want beside
        // it, with the reason. Not dependencies; they never enter the assessment.
        payload.related = (await withLayer("claim_links", await listRelatedClaims(claimId), (r) => r.link_id)).map((r) => ({
          id: r.id,
          ...(r.label ? { label: r.label } : {}),
          text: r.text,
          link_kind: r.kind,
          reasoning: r.reasoning,
          assessment_status: r.assessment_status,
          assessment_confidence: r.assessment_confidence,
          // §III.3: rival explanations' credences must be jointly tenable.
          assessment_credence: r.assessment_credence,
        }));
      })()
    );
  }

  if (include.has("findings")) {
    sections.push(
      (async () => {
        // Findings already noted on this node (#394), one line each. The check
        // that prevents a repeat lives in note_finding itself; this list is
        // passive. `stale` marks a note whose cited assessment is no longer
        // current, so a reader knows the graph has moved since.
        const [findings, [findingTotal]] = await Promise.all([
          listFindings({ claimId, limit: FINDINGS_LIMIT }).catch(() => []),
          rawQuery<{ n: number }>(
            `SELECT count(*)::int AS n FROM agent_findings WHERE claim_id = $1 AND status = 'published'`,
            [claimId]
          ).catch(() => [undefined]),
        ]);
        // Say when the list is cut, and which tool reads the rest (#762).
        if ((findingTotal?.n ?? 0) > findings.length) {
          payload.findings_total = findingTotal!.n;
          payload.findings_note =
            `The ${findings.length} most recent of ${findingTotal!.n} findings on this node; ` +
            `search_findings with this claim_id reads the rest.`;
        }
        payload.findings = findings.map((f) => ({
          id: f.id,
          noted_at: iso(f.first_noted_at as Date | string | null),
          agent: f.agent,
          importance: Number(f.importance),
          sighting_count: Number(f.sighting_count),
          headline: f.headline,
          cites: (Array.isArray(f.refs) ? f.refs : []).map((r) => `${r.kind} ${r.id}`),
          ...(f.stale ? { stale: "cites an assessment that is no longer current" } : {}),
        }));
      })()
    );
  }

  if (include.has("proofs")) {
    sections.push(
      (async () => {
        // Every check the platform ran on any version of the statement:
        // verdict, mode, kind, gate, pin and hash, never the source.
        payload.proofs = await listLeanChecksForClaim(claimId);
      })()
    );
  }

  if (include.has("judgment_inputs")) {
    sections.push(
      (async () => {
        // The whole record behind since_assessed (#566): which premises and
        // sources, by id. The same view GET /claims/:id/judgment-inputs serves.
        payload.judgment_inputs = await getJudgmentInputs(claimId);
      })()
    );
  }

  await Promise.all(sections);
  return payload;
}

/**
 * The judgment fields a quantity's estimate or a question's standing carries
 * beside the kind's record (#755): the Steward's marginal_yield on both, and
 * on a question its confidence in the standing. Empty for a claim, whose
 * assessment carries them, and on a failed read.
 */
async function kindJudgmentFields(
  claimId: string,
  kind: string
): Promise<Record<string, number | null>> {
  if (kind === "quantity") {
    const [row] = await rawQuery<{ marginal_yield: number | null }>(
      `SELECT marginal_yield FROM quantity_estimates_in_force WHERE claim_id = $1`,
      [claimId]
    ).catch(() => []);
    return { marginal_yield: row?.marginal_yield ?? null };
  }
  if (kind === "question" || kind === "artifact") {
    const [row] = await rawQuery<{ confidence: number | null; marginal_yield: number | null }>(
      `SELECT confidence, marginal_yield FROM ${kind === "question" ? "question" : "artifact"}_assessments_in_force WHERE claim_id = $1`,
      [claimId]
    ).catch(() => []);
    return { confidence: row?.confidence ?? null, marginal_yield: row?.marginal_yield ?? null };
  }
  return {};
}

/**
 * The node's direct subclaims, one row per argument an edge is grouped
 * under (#437), so a Steward sees which line of reasoning each serves; an
 * ungrouped edge appears once with a null argument. Each child carries its
 * own standing by kind.
 */
async function listDirectSubclaims(claimId: string) {
  const rows = await rawQuery<{
    edge_id: string;
    child_id: string;
    child_text: string;
    child_type: string;
    relation_type: string;
    reasoning: string | null;
    confidence: number;
    child_status: string | null;
    child_confidence: number | null;
    child_credence: number | null;
    argument_id: string | null;
    argument_name: string | null;
    child_kind: string;
    child_estimate: unknown | null;
    child_standing: string | null;
    lower_edge_id: string | null;
  } & StewardParkRow>(
    `SELECT cr.id AS edge_id,
            ${lowerRowSql("claim_relationships", "cr", ["parent_claim_id", "child_claim_id", "relation_type"])} AS lower_edge_id,
            cr.child_claim_id AS child_id, c.text AS child_text,
            c.claim_type AS child_type, cr.relation_type, cr.reasoning, cr.confidence,
            a.status AS child_status, a.confidence AS child_confidence,
            a.claim_credence AS child_credence,
            am.argument_id, arg.name AS argument_name,
            c.kind AS child_kind, qe.estimate AS child_estimate, qa.standing AS child_standing,
            ${stewardParkSelectSql("c", "a.id IS NULL AND qe.claim_id IS NULL AND qa.claim_id IS NULL")}
     FROM claim_relationships cr
     JOIN claims c ON c.id = cr.child_claim_id
     LEFT JOIN assessments_in_force a ON a.claim_id = cr.child_claim_id
     LEFT JOIN quantity_estimates_in_force qe ON qe.claim_id = c.id
     LEFT JOIN question_assessments_in_force qa ON qa.claim_id = c.id
     LEFT JOIN argument_subclaims am ON am.relationship_id = cr.id
     LEFT JOIN arguments arg ON arg.id = am.argument_id
     WHERE cr.parent_claim_id = $1
     ORDER BY cr.created_at, cr.id, am.created_at`,
    [claimId]
  );
  // Whether each premise has been examined at all (#543), for every kind in
  // one read. A failure loses the field, never the section.
  const covered = await summarizeCoverage(rows.map((sc) => sc.child_id)).catch(() => null);
  // Where more than one judgment of a premise is in force for the asker, its row says how many.
  const several = await judgmentsInForce(rows.map((sc) => sc.child_id)).catch(() => new Map<string, number>());
  // An edge recorded at one layer and the same edge (the same child and
  // relation) recorded at a layer below it are the same thing recorded
  // twice (layer-service.ts): the public graph's edge and this
  // deployment's own, or one label's and that of a label reading it. They
  // are listed once: the lowest layer's row, with its grouping under
  // arguments, and beside it what the higher layer wrote for its own
  // (`also_recorded_here`). The higher row is still listed where it is
  // grouped under an argument, which is a fact of its own. Two rows at
  // labels that do not read each other are neither below the other, and a
  // reader of both is given both. Only a graph with more than one layer
  // can hold such a pair.
  const above = new Map<string, { edge_id: string; reasoning: string | null }>();
  for (const sc of rows) {
    if (sc.lower_edge_id && !above.has(sc.lower_edge_id)) {
      above.set(sc.lower_edge_id, { edge_id: sc.edge_id, reasoning: sc.reasoning });
    }
  }
  const listedOnce = rows.filter((sc) => !(sc.lower_edge_id && sc.argument_id === null));
  return listedOnce.map((sc) => ({
    id: sc.child_id,
    edge_id: sc.edge_id,
    text: sc.child_text,
    type: sc.child_type,
    relation: sc.relation_type,
    // Why the edge holds, as its author wrote it.
    reasoning: sc.reasoning,
    ...(!sc.lower_edge_id && above.has(sc.edge_id) ? { also_recorded_here: above.get(sc.edge_id) } : {}),
    confidence: sc.confidence,
    assessment_status: sc.child_status,
    assessment_confidence: sc.child_confidence,
    assessment_credence: sc.child_credence,
    ...(covered ? { coverage: coverageRow(covered.get(sc.child_id.toLowerCase())) } : {}),
    ...(several.has(sc.child_id.toLowerCase())
      ? {
          judgments_in_force: several.get(sc.child_id.toLowerCase()),
          judgments_in_force_note: severalInForceNote(several.get(sc.child_id.toLowerCase())!),
        }
      : {}),
    argument_id: sc.argument_id,
    argument_name: sc.argument_name,
    ...(sc.child_kind !== "claim" ? { kind: sc.child_kind } : {}),
    ...(sc.child_kind === "quantity" ? { estimate: sc.child_estimate } : {}),
    ...(sc.child_kind === "question" ? { standing: sc.child_standing } : {}),
    // Unjudged and parked (#846): this premise will not be judged on its own.
    ...stewardParkedField(sc),
  }));
}
