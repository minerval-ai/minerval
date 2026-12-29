/**
 * Intake service (#157): user suggestions that would mint NEW graph content:
 * a claim, quantity or question, an artifact (§II.6), or a source.
 *
 * The constitution's governance principle is "suggestions, not writes": no
 * user-submitted content becomes part of the graph until it has passed
 * review, and only canonical claims are admitted. Contributions against
 * existing claims already flow through the Contribution Reviewer; this module
 * gives the two surfaces that previously wrote directly — proposing a claim
 * and submitting a source — the same shape. A proposal is stored as a
 * contribution row (claim_id null, nothing in the claims table), reviewed by
 * the Contribution Reviewer, and only an accept MATERIALIZES it: the Matcher
 * decides identity first (dedup/canonicalization, including negation), then
 * either the existing claim absorbs the proposal or a new claim is created
 * live and handed to its Steward.
 *
 * The reviewer's accept/reject/escalate is the judgment; materialization is
 * deliberately mechanical (Judgment over Mechanism — the agent decides, code
 * applies).
 */
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { claims, contributions } from "../db/schema.js";
import {
  intakeContributionTypeEnum,
  PROPOSAL_TYPE_FOR_KIND,
  proposedNodeKind,
  type MatchedInstanceStance,
} from "../schemas/common.js";
import { matchClaim } from "../llm/agents/matcher.js";
import { inferDomainPrior } from "../llm/agents/domain-prior.js";
import { generateEmbedding } from "./embedding-service.js";
import { createJob } from "./job-service.js";
import { currentLabel } from "../llm/usage-context.js";
import {
  enqueueClaimPipeline,
  enqueueContribution,
  enqueueSteward,
  enqueueUrlExtraction,
} from "./queue-service.js";
import { getOrCreateSource } from "./source-service.js";
import { loadConfig } from "../config.js";
import { createOrder } from "./order-service.js";
import { rawQuery } from "../db/client.js";
import {
  ARTIFACT_NOUNS,
  namedByTitle,
  proposedArtifactSchema,
  type NodeKind,
  type ProposedArtifact,
  type TextNodeKind,
} from "../schemas/kinds.js";
import { schemaOutline } from "../schemas/view-schema.js";
import { artifactIdentityText, listSpecLines } from "./artifact-service.js";
import { mintArtifact, sendProposalMaterial } from "./artifact-mint.js";
import { caseSpecLines, conclusionOf } from "./safety-case-service.js";
import { namedPerson } from "./named-person.js";

/**
 * An accepted claim proposal was PAID for (the claim_proposal owl at
 * submission), so its claim gets an express-lane assessment order funded by
 * that same charge — a paid proposal never sits behind the background queue
 * (#284). Best-effort: a failure here leaves the claim on the background
 * queue rather than failing the acceptance.
 */
async function createProposalFundedOrder(
  contribution: { id: string; contributorId: string },
  claimId: string
): Promise<boolean> {
  try {
    const [charge] = await rawQuery<{ id: string }>(
      `SELECT id FROM owl_ledger
        WHERE contribution_id = $1 AND reason = 'charge'
        ORDER BY created_at ASC LIMIT 1`,
      [contribution.id]
    );
    const made = await createOrder({
      userId: contribution.contributorId,
      claimId,
      contributionId: contribution.id,
      chargeEntryId: charge?.id ?? null,
    });
    // An order the proposer already has open on the node (they ordered it
    // themselves meanwhile) is as good as this one.
    return made.ok || made.code === "ORDER_ALREADY_OPEN";
  } catch (err) {
    console.warn(
      `[intake] could not create funded order for contribution ${contribution.id}:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/** Whether an accepted proposal's node is assessed at once, on the proposer's order. */
function assessesOnAccept(contribution: { grantId?: string | null; assessOnAccept?: boolean }): boolean {
  return !contribution.grantId && contribution.assessOnAccept !== false;
}

export type IntakeContributionType =
  | "propose_claim"
  | "propose_question"
  | "propose_quantity"
  | "propose_artifact"
  | "propose_source";


export function isIntakeContributionType(
  type: string
): type is IntakeContributionType {
  return intakeContributionTypeEnum.options.includes(
    type as IntakeContributionType
  );
}

/**
 * Store a user's proposed claim as a pending intake contribution and enqueue
 * it for review. Writes nothing to the claims table.
 */
export async function createClaimProposal(input: {
  claimText: string;
  contributorId: string;
  /** A question or a quantity proposed directly is a propose_question or a propose_quantity (§II.5). */
  kind?: TextNodeKind;
  /**
   * Whether the node's first assessment runs as soon as review accepts it
   * (the default), paid by the proposal's charge. False proposes without
   * assessing, and nothing is charged for the pass.
   */
  assessOnAccept?: boolean;
}) {
  const db = getDb();
  const [contribution] = await db
    .insert(contributions)
    .values({
      claimId: null,
      contributorId: input.contributorId,
      namedPerson: namedPerson(),
      contributionType: PROPOSAL_TYPE_FOR_KIND[input.kind ?? "claim"],
      // A proposal is its wording alone, which rides in
      // proposed_canonical_form as a propose_edit's does; it carries no
      // argument (the case for a node is a contribution on it once it exists).
      content: "",
      proposedCanonicalForm: input.claimText,
      assessOnAccept: input.assessOnAccept ?? true,
      sensitivityLabel: currentLabel(),
    })
    .returning();

  await enqueueContribution({ contributionId: contribution!.id });
  return contribution!;
}

/**
 * Store a proposed artifact (§II.6) as a pending intake contribution and
 * enqueue it for review. Writes nothing to the claims table: an artifact is
 * a node like any other, and enters only once the Contribution Reviewer has
 * admitted it and the Matcher has found the graph does not already hold it.
 * The specification's words ride in proposed_canonical_form; its subtype,
 * any parts of its structure the proposer gave, and for a model or an
 * artifact of no kind any material for its Steward, in proposed_artifact.
 */
export async function createArtifactProposal(input: {
  specification: string;
  proposed: ProposedArtifact;
  contributorId: string;
  assessOnAccept?: boolean;
}) {
  const proposed = proposedArtifactSchema.parse(input.proposed);
  const db = getDb();
  const [contribution] = await db
    .insert(contributions)
    .values({
      claimId: null,
      contributorId: input.contributorId,
      namedPerson: namedPerson(),
      contributionType: "propose_artifact",
      content: "",
      proposedCanonicalForm: input.specification.trim(),
      proposedArtifact: proposed,
      assessOnAccept: input.assessOnAccept ?? true,
      sensitivityLabel: currentLabel(),
    })
    .returning();
  await enqueueContribution({ contributionId: contribution!.id });
  return contribution!;
}

/**
 * Store a user's submitted source as a pending intake contribution and
 * enqueue it for review. The source row itself is created immediately — it is
 * inert until extraction runs — but no extraction is enqueued.
 */
export async function createSourceProposal(input: {
  url: string;
  title?: string;
  content?: string;
  contributorId: string;
  /** The most of the nodes it brings in to assess once it is read; none where absent. */
  assessClaims?: number;
}) {
  const db = getDb();
  const source = await getOrCreateSource({
    url: input.url,
    title: input.title,
    content: input.content,
  });

  const [contribution] = await db
    .insert(contributions)
    .values({
      claimId: null,
      contributorId: input.contributorId,
      namedPerson: namedPerson(),
      contributionType: "propose_source",
      content: input.url,
      sourceId: source.id,
      evidenceUrls: [input.url],
      assessClaimsMax: input.assessClaims && input.assessClaims > 0 ? input.assessClaims : null,
      sensitivityLabel: currentLabel(),
    })
    .returning();

  await enqueueContribution({ contributionId: contribution!.id });
  return { contribution: contribution!, sourceId: source.id };
}

export interface IntakeMaterializationResult {
  action:
    | "matched_existing_claim"
    | "created_claim"
    | "matched_existing_artifact"
    | "created_artifact"
    | "enqueued_extraction"
    | "already_materialized";
  claimId?: string;
  canonicalText?: string;
  stance?: MatchedInstanceStance;
  jobId?: string;
}

/**
 * Apply an ACCEPTED intake contribution to the graph. Called from the
 * reviewer's record_review_decision tool before the review is recorded, so a
 * failure here surfaces to the reviewing agent instead of leaving an accepted
 * contribution with nothing materialized. Idempotent: a contribution that
 * already materialized (claim linked / extraction job created) is a no-op.
 */
export async function materializeAcceptedIntake(
  contributionId: string
): Promise<IntakeMaterializationResult> {
  const db = getDb();
  const [contribution] = await db
    .select()
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);

  if (!contribution) {
    throw new Error(`Contribution not found: ${contributionId}`);
  }
  if (!isIntakeContributionType(contribution.contributionType)) {
    throw new Error(
      `Contribution ${contributionId} is type '${contribution.contributionType}', not an intake type`
    );
  }

  if (proposedNodeKind(contribution.contributionType)) {
    return materializeProposedClaim(contribution);
  }
  if (contribution.contributionType === "propose_artifact") {
    return materializeProposedArtifact(contribution);
  }

  // Idempotency for propose_source: materialization runs before the review is
  // recorded, so an already-accepted contribution has already been applied.
  // (A prior extraction job for the same URL from internal seeding must NOT
  // short-circuit this — an accepted re-submission is a legitimate
  // re-process, same as the direct service path.)
  if (contribution.reviewStatus === "accepted") {
    return { action: "already_materialized" };
  }
  return materializeProposedSource(contribution);
}

async function materializeProposedClaim(contribution: {
  id: string;
  claimId: string | null;
  contributorId: string;
  /** Set when a mandate submitted it: its passes are the mandate's to fund. */
  grantId?: string | null;
  /** False when the proposer chose to propose without assessing. */
  assessOnAccept?: boolean;
  contributionType: string;
  content: string;
  proposedCanonicalForm: string | null;
}): Promise<IntakeMaterializationResult> {
  // A question proposed directly enters as a question unless the Matcher
  // finds it asks whether something is so, or for a value (§II.5); a quantity
  // proposed directly enters as a quantity unless the Matcher finds otherwise.
  //
  // Only the wording enters the graph. A mandate's proposal carries a
  // content (why the mandate wants the node); that is the mandate's public
  // record of its contribution, and is never stored as an argument or handed
  // to the Steward: proposing a node and arguing about it are separate acts,
  // and the case for or against a node comes through reviewed contributions
  // on it.
  const proposedKind: NodeKind = proposedNodeKind(contribution.contributionType) ?? "claim";
  if (contribution.claimId) {
    return { action: "already_materialized", claimId: contribution.claimId };
  }
  const claimText = contribution.proposedCanonicalForm;
  if (!claimText) {
    throw new Error(
      `propose_claim contribution ${contribution.id} has no proposed claim text`
    );
  }

  const db = getDb();

  // Only canonical claims enter: the Matcher is the single decider of claim
  // identity (any wording, or the negation), exactly as on the extraction
  // path. A duplicate proposal lands on the existing node instead of forking
  // the debate. A proposal never passed through extraction, so the domain
  // prior that selects the Matcher's skills is made here (#469).
  const domains = await inferDomainPrior({ text: claimText });
  const match = await matchClaim({
    extractedText: claimText,
    proposedCanonical: claimText,
    domains,
    kind: proposedKind,
  });

  // No verdict (#419): neither link nor mint. The call is idempotent and runs
  // before the review is recorded, so throwing surfaces to the reviewing agent
  // (which can retry) instead of materializing a possible duplicate.
  if (match.outcome === "undecided") {
    throw new Error(
      `Matcher reached no identity verdict for propose_claim contribution ` +
        `${contribution.id} (search budget exhausted); retry the accept`
    );
  }

  if (match.is_match && match.matched_claim_id) {
    await db
      .update(contributions)
      .set({ claimId: match.matched_claim_id, admittedStance: match.instance_stance })
      .where(eq(contributions.id, contribution.id));

    // The claim exists: tell its Steward the proposal landed here, in case
    // the wording says something the node's canonical form should absorb.
    await enqueueSteward({
      claimId: match.matched_claim_id,
      trigger: "contribution_accepted",
      context:
        `An accepted ${contribution.contributionType} contribution matched this node` +
        (match.instance_stance === "denies"
          ? " (the proposal asserts its negation)"
          : "") +
        `. Proposed wording: "${claimText}".`,
    });

    // The proposal was paid for: run that steward pass on the express lane.
    // A mandate's proposal paid only for its review; the mandate funds any
    // pass from its own escrow (its plan's assess item for the proposal,
    // grant-service.ts withProposalsAssessed), never the funder's balance.
    if (assessesOnAccept(contribution)) await createProposalFundedOrder(contribution, match.matched_claim_id);

    return {
      action: "matched_existing_claim",
      claimId: match.matched_claim_id,
      stance: match.instance_stance,
    };
  }

  // Novel: materialize as a live claim under the matcher's canonical wording
  // and hand it to its Steward. created_by='user' stays honest provenance —
  // after #157 it means "user-proposed, review-approved".
  const canonicalText = match.new_canonical_form ?? claimText;
  let embedding: number[] | undefined;
  try {
    embedding = await generateEmbedding(canonicalText);
  } catch {
    // Proceed without one; the embedding backfill makes it (workers/node-embedding-backfill.ts).
  }

  const { pipelineEpoch, proposedClaimImportancePrior } = loadConfig();
  const kind: NodeKind = match.kind ?? proposedKind;
  const [claim] = await db
    .insert(claims)
    .values({
      text: canonicalText,
      kind,
      createdBy: "user",
      embedding,
      importance: proposedClaimImportancePrior,
      // contestation stays NULL (not yet judged): intake sees no discourse
      // context, so unlike the Extractor it has no basis for a prior; the
      // Steward records the first real value (#172 phase 1).
      pipelineEpoch,
      // The prior that selected this run's skills, recorded as the
      // Extractor's would be; the Steward's set_claim_domains supersedes it.
      ...(domains.length > 0 ? { domains, domainsSource: "extractor" } : {}),
      // Why the form runs in the direction it does (#360), from the Matcher.
      ...(typeof match.direction_note === "string" && match.direction_note.trim()
        ? { canonicalDirectionNote: match.direction_note.trim() }
        : {}),
      // The review that approved the proposal runs at the contribution's
      // label, so the node it mints carries it (src/labels.ts).
      sensitivityLabel: currentLabel(),
    })
    .returning();

  await db
    .update(contributions)
    .set({ claimId: claim!.id, admittedStance: match.instance_stance })
    .where(eq(contributions.id, contribution.id));

  // The proposal was paid for: the new claim's first Steward pass runs on
  // the express lane, and is the node's onboarding (order-pipeline.ts runs
  // a node never onboarded as structure_and_assess). The node is not also
  // handed to the claim pipeline, which would queue a second, background
  // pass that the order then waits on or repeats. Without an order (a
  // mandate's proposal, whose passes the mandate funds; a proposal made
  // without assessing; an order that could not be made) the pipeline
  // onboards it as it onboards any node.
  const ordered = assessesOnAccept(contribution) && (await createProposalFundedOrder(contribution, claim!.id));
  let jobId: string | undefined;
  if (!ordered) {
    const job = await createJob(
      "claim_pipeline",
      { claimId: claim!.id },
      { userId: contribution.contributorId, apiKeyId: null }
    );
    jobId = job.id;
    await enqueueClaimPipeline({ claimId: claim!.id, jobId });
  }

  return {
    action: "created_claim",
    claimId: claim!.id,
    canonicalText,
    ...(jobId ? { jobId } : {}),
  };
}

/**
 * An accepted artifact proposal (§II.6), materialized as a claim proposal is:
 * the Matcher decides whether the graph already holds an artifact with the
 * same specification, searching only artifacts of the proposal's kind. A
 * match lands the proposal on that artifact and tells its Steward what was
 * proposed; otherwise the artifact is minted under the Matcher's title,
 * with the specification's words and whatever parts the proposer gave, and
 * handed to its Steward, who writes out the rest on its first pass. A
 * "new" decided on balance opens a curation request on each near-miss the
 * Matcher names, as extraction does (#738): a duplicate artifact is merged
 * like a duplicate claim (§II.9, §II.6).
 */
async function materializeProposedArtifact(contribution: {
  id: string;
  claimId: string | null;
  contributorId: string;
  grantId?: string | null;
  assessOnAccept?: boolean;
  proposedCanonicalForm: string | null;
  proposedArtifact?: unknown;
}): Promise<IntakeMaterializationResult> {
  if (contribution.claimId) {
    return { action: "already_materialized", claimId: contribution.claimId };
  }
  const statement = contribution.proposedCanonicalForm?.trim();
  if (!statement) throw new Error(`propose_artifact contribution ${contribution.id} has no specification`);
  const parsed = proposedArtifactSchema.safeParse(withoutRetiredParts(contribution.proposedArtifact));
  if (!parsed.success) {
    throw new Error(`propose_artifact contribution ${contribution.id} has no valid subtype: ${parsed.error.message}`);
  }
  const proposed = parsed.data;
  const conclusion =
    proposed.subtype === "safety_case" && proposed.parts?.conclusion_claim_id
      ? await conclusionOf(proposed.parts.conclusion_claim_id)
      : null;
  const parts = artifactPartLines(proposed, conclusion?.text ?? null);

  const match = await matchClaim({
    extractedText: statement,
    proposedCanonical: statement,
    kind: "artifact",
    artifact: { subtype: proposed.subtype, parts },
  });
  if (match.outcome === "undecided") {
    throw new Error(
      `Matcher reached no identity verdict for propose_artifact contribution ${contribution.id} ` +
        `(search budget exhausted); retry the accept`
    );
  }
  const db = getDb();

  if (match.is_match && match.matched_claim_id) {
    await db.update(contributions).set({ claimId: match.matched_claim_id }).where(eq(contributions.id, contribution.id));
    // Its Steward hears what was proposed, in case the words say something
    // its specification or its title should absorb in clearer form.
    await enqueueSteward({
      claimId: match.matched_claim_id,
      trigger: "contribution_accepted",
      context:
        `An accepted propose_artifact contribution matched this ${ARTIFACT_NOUNS[proposed.subtype]}. ` +
        `${namedByTitle(proposed.subtype) ? "Proposed as" : "Proposed specification"}: "${statement}"` +
        // A view's Steward is given the schema asked for as it was written: serving that use too may take it.
        (proposed.subtype === "view" && proposed.parts
          ? `\nThe JSON Schema it was proposed with: ${JSON.stringify(proposed.parts.json_schema)}`
          : parts.length > 0
            ? `\n${parts.join("\n")}`
            : ""),
    });
    await sendProposalMaterial({
      artifactId: match.matched_claim_id,
      proposed,
      specification: statement,
      trigger: "contribution_accepted",
      sender: { kind: "contribution_reviewer", ref: contribution.id },
      minted: false,
    });
    if (assessesOnAccept(contribution)) await createProposalFundedOrder(contribution, match.matched_claim_id);
    return { action: "matched_existing_artifact", claimId: match.matched_claim_id };
  }

  const title = firstLine(match.new_canonical_form) ?? firstLine(statement)!;
  let embedding: number[] | undefined;
  try {
    embedding = await generateEmbedding(artifactIdentityText(title, statement, proposed.subtype === "view" ? [] : parts));
  } catch {
    // Proceed without an embedding, as a proposed claim does; the backfill makes it.
  }
  const { pipelineEpoch, proposedClaimImportancePrior } = loadConfig();
  const { id } = await mintArtifact({
    title,
    statement,
    proposed,
    createdBy: "user",
    embedding,
    importance: proposedClaimImportancePrior,
    pipelineEpoch,
  });
  await db.update(contributions).set({ claimId: id }).where(eq(contributions.id, contribution.id));
  // What the proposer gave beside the specification waits in the new
  // artifact's inbox for its first pass, as a source (artifact-mint.ts).
  await sendProposalMaterial({
    artifactId: id,
    proposed,
    specification: statement,
    trigger: "contribution_accepted",
    sender: { kind: "contribution_reviewer", ref: contribution.id },
    minted: true,
  });

  // A near-miss the Matcher could not rule out goes to the Curator (#738).
  // Lazy: the worker module reaches the queue, which reaches this one.
  const { requestNearMissCuration } = await import("../workers/url-extraction.js");
  await requestNearMissCuration(id, match);

  // As for a proposed claim: the paid proposal's first pass is an order on
  // the express lane; without one, the pipeline onboards the node.
  const ordered = assessesOnAccept(contribution) && (await createProposalFundedOrder(contribution, id));
  let jobId: string | undefined;
  if (!ordered) {
    const job = await createJob("claim_pipeline", { claimId: id }, { userId: contribution.contributorId, apiKeyId: null });
    jobId = job.id;
    await enqueueClaimPipeline({ claimId: id, jobId });
  }
  return { action: "created_artifact", claimId: id, canonicalText: title, ...(jobId ? { jobId } : {}) };
}

/**
 * The parts of a proposed artifact's structure, as lines the Matcher reads
 * beside its words and its embedding is made from. A proposer's material is
 * not a part: identity is the specification (§II.6).
 */
export function artifactPartLines(proposed: ProposedArtifact, conclusionText: string | null): string[] {
  switch (proposed.subtype) {
    case "list":
    case "timeline":
      return listSpecLines(proposed.parts);
    case "safety_case":
      return caseSpecLines(proposed.parts, conclusionText);
    case "view":
      // The form asked for is evidence of the use the view serves (§II.6).
      return proposed.parts ? [`The form its content is to take: ${schemaOutline(proposed.parts.json_schema)}`] : [];
    case "model":
    case "other":
      // Identified by the title alone (§II.6): no parts.
      return [];
  }
}

/** A title is one line: the first of the words given, cut at a sentence's length. */
function firstLine(text: string | null | undefined): string | null {
  const line = text?.trim().split(/\n/)[0]?.trim();
  if (!line) return null;
  return line.length > 300 ? `${line.slice(0, 297).trimEnd()}…` : line;
}

async function materializeProposedSource(contribution: {
  id: string;
  contributorId: string;
  content: string;
  sourceId: string | null;
}): Promise<IntakeMaterializationResult> {
  if (!contribution.sourceId) {
    throw new Error(
      `propose_source contribution ${contribution.id} has no source`
    );
  }

  const job = await createJob(
    "url_extraction",
    { sourceId: contribution.sourceId, url: contribution.content },
    { userId: contribution.contributorId, apiKeyId: null }
  );
  await enqueueUrlExtraction({
    sourceId: contribution.sourceId,
    jobId: job.id,
    url: contribution.content,
  });

  return { action: "enqueued_extraction", jobId: job.id };
}

/**
 * A proposal for a model or an artifact of no kind filed while those still
 * took parts: its parts are dropped, since such an artifact is identified by
 * its title alone (§II.6), and what they said is in the proposal's record.
 */
function withoutRetiredParts(stored: unknown): unknown {
  if (!stored || typeof stored !== "object") return stored;
  const p = stored as { subtype?: unknown; parts?: unknown };
  if ((p.subtype !== "model" && p.subtype !== "other") || p.parts === undefined) return stored;
  const { parts: _parts, ...rest } = p;
  return rest;
}
