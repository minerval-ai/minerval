import { and, count, eq, lte } from "drizzle-orm";
import { getDb, rawQuery } from "../db/client.js";
import { assessmentsInForce, markSeveralInForce, severalInForceNote, type JudgmentInForce } from "./judgment-version-service.js";
import { assessments } from "../db/schema.js";
import { loadConfig } from "../config.js";
import { getClaimById } from "./claim-service.js";
import { orderClaimInstances } from "./claim-instance-service.js";
import { getProvenanceStory } from "./provenance-story-service.js";
import { getCurrentAssessment } from "./assessment-service.js";
import {
  getArgumentsForClaim,
  getEvaluationStateForClaim,
} from "./argument-service.js";
import { withSetAside } from "./overlay-service.js";

// "Cite this claim" (#290): a conventional scholarly citation plus the
// grounded evidence record — why the graph currently holds the claim, in a
// form a reader can carry out of the graph intact. Everything here renders
// existing state; nothing is assessed or written.
//
// The load-bearing identifier is the claim id + assessment version, NOT the
// URL: the claim id is stable across re-canonicalization and the assessment
// history can resolve a pinned version later, so the citation stays
// reproducible even if the domain or wording moves underneath it.

/** The citable publisher/author name. Frozen into readers' bibliographies —
 *  change only with a deliberate rebrand decision. */
export const CITATION_AUTHOR = "Minerval";

export interface CitationInput {
  title: string;
  claimId: string;
  assessmentId: string | null;
  /** 1-based ordinal of the pinned assessment in the claim's history. */
  assessmentVersion: number | null;
  status: string | null;
  assessedAt: Date | null;
  retrievedAt: Date;
  url: string;
}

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
  /**
   * Present only where more than one assessment of the claim is in force for
   * the caller: how many. The citation names one, the most recently made;
   * the evidence record carries each under `assessments_in_force`.
   */
  judgments_in_force?: number;
  judgments_in_force_note?: string;
}

/**
 * Where a label the reader reads has set an edge or an argument aside
 * (overlay-service.ts): that label, its reason, and since when. Present only
 * in a deployment with more than one label; the public graph sets nothing
 * aside.
 */
export interface SetAsideMark {
  at: string;
  reason: string | null;
  since: string;
}

export interface EvidenceRecord {
  claim: {
    id: string;
    text: string;
    /** The node's kind (claim, quantity, question; src/schemas/kinds.ts). */
    kind: string;
    claim_type: string;
    state: string;
    importance: number;
    created_at: string;
    updated_at: string;
  };
  assessment: {
    id: string;
    version: number;
    status: string;
    confidence: number;
    claim_credence: number | null;
    summary: string;
    reasoning_trace: string;
    model: string | null;
    assessed_at: string;
  } | null;
  /**
   * Present only where more than one assessment of the claim is in force for
   * the caller (a reader who holds two labels that do not read each other):
   * every one of them, whole, most recently made first. `assessment` above
   * is the first of these. The record is read away from the graph, so it
   * carries each and not a count, and nothing chooses between them.
   */
  assessments_in_force?: JudgmentInForce[];
  judgments_in_force?: number;
  judgments_in_force_note?: string;
  arguments: {
    id: string;
    name: string | null;
    stance: string;
    content: string;
    /** The accepted Lean check that makes it machine-checked, when it is (#541). */
    lean_check_id: string | null;
    /** How far the conclusion follows if the premises hold (#540). */
    verdict: string | null;
    /** Decisive as its premises now stand (§III.2); null until evaluated. */
    decisive: boolean | null;
    evaluation: string | null;
    /**
     * The argument is set aside at a label the reader reads: it stays in the
     * record, marked, and the judgment at that label does not rest on it.
     */
    set_aside?: SetAsideMark;
    subclaims: {
      id: string;
      text: string;
      relation: string;
      status: string | null;
      /** Present only where more than one judgment of the premise is in force for the caller. */
      judgments_in_force?: number;
      judgments_in_force_note?: string;
      /** The edge to this premise is set aside at a label the reader reads. */
      set_aside?: SetAsideMark;
    }[];
  }[];
  instances: {
    id: string;
    quote: string;
    context: string | null;
    stance: string;
    source: {
      id: string;
      title: string;
      url: string | null;
      source_type: string;
    };
  }[];
  disagreement: {
    /**
     * How actively the claim is disputed or consulted (0..1), as the Steward
     * recorded it; null until judged. Dispute is not a status (#524), so it is
     * reported here beside the instance counts, not read off the verdict.
     */
    contestation: number | null;
    affirming_instances: number;
    denying_instances: number;
    /** Sources that state the proposition as an open question (#445). */
    posing_instances: number;
    /**
     * Sources that refer to the claim without asserting, denying or posing
     * it: they cite it or report the debate. Provenance, never a vote.
     */
    mentioning_instances: number;
    /**
     * Arguments whose inference is rated certain or likely but which rest on
     * a premise currently assessed as inconclusive, doubtful, contradicted or
     * unknown (#540): a good step from a shaky premise, the case a reader is
     * most likely to misread. Replaces contested_arguments, which keyed on a
     * rating the scale no longer has.
     */
    arguments_on_unsettled_premises: {
      id: string;
      name: string | null;
      premises: { id: string; text: string; status: string | null }[];
    }[];
  };
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dateParts(d: Date): [number, number, number] {
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
}

/** Escape the BibTeX/LaTeX special characters that occur in ordinary prose. */
function bibtexEscape(s: string): string {
  // One pass, so the braces of a replacement are not escaped again.
  return s.replace(/[\\{}&%$#_~^]/g, (c) => BIBTEX_ESCAPES[c] ?? `\\${c}`);
}

const BIBTEX_ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

/** One line describing the pinned assessment, shared across formats. */
function assessmentClause(input: CitationInput): string {
  if (!input.assessmentId || !input.assessedAt) return "unassessed";
  const status = input.status ? ` (${input.status})` : "";
  return `assessment v${input.assessmentVersion}${status}, assessed ${isoDate(input.assessedAt)}`;
}

export function formatTextCitation(input: CitationInput): string {
  return (
    `${CITATION_AUTHOR}. “${input.title}” ` +
    `Claim ${input.claimId}, ${assessmentClause(input)}. ` +
    `Retrieved ${isoDate(input.retrievedAt)}, from ${input.url}.`
  );
}

export function formatBibtex(input: CitationInput): string {
  const key = `minerval_claim_${input.claimId.slice(0, 8)}`;
  const year = (input.assessedAt ?? input.retrievedAt).getUTCFullYear();
  const lines = [
    `@misc{${key},`,
    `  author       = {{${CITATION_AUTHOR}}},`,
    `  title        = {${bibtexEscape(input.title)}},`,
    `  year         = {${year}},`,
    `  howpublished = {${CITATION_AUTHOR}},`,
    `  url          = {${input.url}},`,
    `  urldate      = {${isoDate(input.retrievedAt)}},`,
    `  note         = {Claim ${input.claimId}; ${bibtexEscape(assessmentClause(input))}}`,
    `}`,
  ];
  return lines.join("\n");
}

export function formatCslJson(input: CitationInput): Record<string, unknown> {
  return {
    id: `minerval-claim-${input.claimId.slice(0, 8)}`,
    type: "webpage",
    title: input.title,
    author: [{ literal: CITATION_AUTHOR }],
    "container-title": CITATION_AUTHOR,
    URL: input.url,
    ...(input.assessedAt
      ? {
          issued: { "date-parts": [dateParts(input.assessedAt)] },
          version: String(input.assessmentVersion),
        }
      : {}),
    accessed: { "date-parts": [dateParts(input.retrievedAt)] },
    note: `Claim ${input.claimId}; ${assessmentClause(input)}`,
  };
}

/** The URL a citation carries. `citationUrlBase` (once the w3id namespace is
 *  registered) makes the persistent-identifier cutover a config change. */
export function citationUrl(claimId: string): string {
  const config = loadConfig();
  const base = config.citationUrlBase.replace(/\/$/, "");
  if (base) return `${base}/${claimId}`;
  return `${config.publicWebBaseUrl.replace(/\/$/, "")}/claims/${claimId}`;
}

/**
 * Assemble the evidence record for a claim: why the graph currently holds it,
 * as a self-contained structure. The shared seam between "Cite this claim"
 * (#290) and the nanopublication export (#292) — both render this, neither
 * assesses anything. Returns null for an unknown claim.
 */
/**
 * How many of a claim's instances take each side. Only "affirms" and
 * "denies" are sides. Sources that state the proposition as an open question
 * (#445) refer to the claim without voting on it, and sources that only
 * mention it show how it is used, not who holds it: each is counted in its
 * own category and in neither camp.
 */
export function tallyInstanceStances(instances: ReadonlyArray<{ stance: string }>): {
  affirming_instances: number;
  denying_instances: number;
  posing_instances: number;
  mentioning_instances: number;
} {
  const n = (stance: string) => instances.filter((i) => i.stance === stance).length;
  return {
    affirming_instances: n("affirms"),
    denying_instances: n("denies"),
    posing_instances: n("poses"),
    mentioning_instances: n("mentions"),
  };
}

export async function assembleEvidenceRecord(
  claimId: string
): Promise<EvidenceRecord | null> {
  const claim = await getClaimById(claimId);
  if (!claim) return null;

  const db = getDb();
  const assessment = await getCurrentAssessment(claimId);

  // Version = 1-based position in the claim's assessment history, so the
  // citation names "assessment vN" and GET /claims/:id/assessments can
  // resolve it later even after further reassessment.
  let version: number | null = null;
  if (assessment) {
    const [row] = await db
      .select({ count: count() })
      .from(assessments)
      .where(
        and(
          eq(assessments.claimId, claimId),
          lte(assessments.assessedAt, assessment.assessedAt)
        )
      );
    version = row?.count ?? 1;
  }

  // Each argument, and below each edge, carries `set_aside` where a label
  // the reader reads has set it aside: the record shows it, marked, and
  // never as live structure (docs/mira.md, "At a label"). On the public
  // graph nothing is set aside and the record is as it was.
  const args = await withSetAside("arguments", await getArgumentsForClaim(claimId), (a) => a.id);
  const evalStates = await getEvaluationStateForClaim(claimId);
  const evalByArgument = new Map(evalStates.map((s) => [s.argument_id, s]));

  // Basis subclaims per argument, with each subclaim's current status — the
  // load-bearing premises the record names alongside the argument.
  const subclaimRows = await rawQuery<{
    argument_id: string;
    edge_id: string;
    id: string;
    text: string;
    relation: string;
    status: string | null;
  }>(
    `SELECT am.argument_id, cr.id AS edge_id, c.id, c.text, cr.relation_type AS relation, a.status
       FROM argument_subclaims am
       JOIN claim_relationships cr ON cr.id = am.relationship_id
       JOIN claims c ON c.id = cr.child_claim_id
       LEFT JOIN assessments_in_force a ON a.claim_id = c.id
      WHERE cr.parent_claim_id = $1
      ORDER BY am.created_at, cr.created_at`,
    [claimId]
  );
  const subclaimsByArgument = new Map<
    string,
    EvidenceRecord["arguments"][number]["subclaims"]
  >();
  for (const row of await withSetAside("claim_relationships", subclaimRows, (r) => r.edge_id)) {
    const list = subclaimsByArgument.get(row.argument_id) ?? [];
    list.push({
      id: row.id,
      text: row.text,
      relation: row.relation,
      status: row.status,
      ...(row.set_aside ? { set_aside: row.set_aside } : {}),
    });
    subclaimsByArgument.set(row.argument_id, list);
  }
  // A premise's status is one judgment's. Where the caller has two in force, the premise says so.
  await markSeveralInForce([...subclaimsByArgument.values()].flat(), (s) => s.id);
  // And the claim's own: every assessment in force for the caller, where that is more than one.
  const inForce = await assessmentsInForce(claimId).catch(() => [] as JudgmentInForce[]);

  // The instances the claim carries (detached ones are not its), in the
  // order a reader sees them on the claim page, never insertion order.
  const instanceRows = orderClaimInstances(
    await rawQuery<{
      id: string;
      verbatim_text: string;
      context: string | null;
      stance: string;
      source_id: string;
      title: string;
      url: string | null;
      source_type: string;
      display_rank: number | null;
      source_date: string | null;
      source_published_date: string | null;
    }>(
      `SELECT ci.id, ci.verbatim_text, ci.context, ci.stance,
              s.id AS source_id, s.title, s.url, s.source_type,
              ci.display_rank, ci.source_date, s.published_date AS source_published_date
         FROM claim_instances ci
         JOIN sources s ON s.id = ci.source_id
        WHERE ci.claim_id = $1 AND ci.detached_at IS NULL`,
      [claimId]
    ),
    await getProvenanceStory(claimId).catch(() => null)
  );

  const UNSETTLED = new Set(["inconclusive", "doubtful", "contradicted", "unknown"]);
  // Disagreement is read off live structure: an argument, or a premise, set
  // aside at the reader's label is not one the claim's standing turns on.
  const argumentsOnUnsettledPremises = args
    .filter((a) => {
      if (a.set_aside) return false;
      const v = evalByArgument.get(a.id)?.verdict;
      return v === "certain" || v === "likely";
    })
    .map((a) => ({
      id: a.id,
      name: a.name,
      premises: (subclaimsByArgument.get(a.id) ?? [])
        .filter((s) => !s.set_aside && s.status !== null && UNSETTLED.has(s.status))
        .map((s) => ({ id: s.id, text: s.text, status: s.status })),
    }))
    .filter((a) => a.premises.length > 0);

  const evidenceRecord: EvidenceRecord = {
    claim: {
      id: claim.id,
      text: claim.text,
      kind: claim.kind,
      claim_type: claim.claimType,
      state: claim.state,
      importance: claim.importance,
      created_at: claim.createdAt.toISOString(),
      updated_at: claim.updatedAt.toISOString(),
    },
    assessment: assessment
      ? {
          id: assessment.id,
          version: version!,
          status: assessment.status,
          confidence: assessment.confidence,
          claim_credence: assessment.claimCredence ?? null,
          summary: assessment.summary ?? assessment.reasoningTrace,
          reasoning_trace: assessment.reasoningTrace,
          model: assessment.model ?? null,
          assessed_at: assessment.assessedAt.toISOString(),
        }
      : null,
    ...(inForce.length > 1
      ? {
          assessments_in_force: inForce,
          judgments_in_force: inForce.length,
          judgments_in_force_note: severalInForceNote(inForce.length),
        }
      : {}),
    arguments: args.map((a) => ({
      id: a.id,
      name: a.name,
      stance: a.stance,
      content: a.content,
      lean_check_id: a.leanCheckId,
      verdict: evalByArgument.get(a.id)?.verdict ?? null,
      decisive: evalByArgument.get(a.id)?.decisive ?? null,
      evaluation: evalByArgument.get(a.id)?.content ?? null,
      ...(a.set_aside ? { set_aside: a.set_aside } : {}),
      subclaims: subclaimsByArgument.get(a.id) ?? [],
    })),
    instances: instanceRows.map((i) => ({
      id: i.id,
      quote: i.verbatim_text,
      context: i.context,
      stance: i.stance,
      source: {
        id: i.source_id,
        title: i.title,
        url: i.url,
        source_type: i.source_type,
      },
    })),
    disagreement: {
      contestation: claim.contestation ?? null,
      ...tallyInstanceStances(instanceRows),
      arguments_on_unsettled_premises: argumentsOnUnsettledPremises,
    },
  };

  return evidenceRecord;
}

/**
 * Assemble the full citable unit for a claim: the conventional citation in
 * every format, plus the evidence record. Returns null for an unknown claim.
 */
export async function assembleClaimCitation(
  claimId: string,
  retrievedAt: Date = new Date()
): Promise<{ citation: ClaimCitation; evidence_record: EvidenceRecord } | null> {
  const record = await assembleEvidenceRecord(claimId);
  if (!record) return null;

  const input: CitationInput = {
    title: record.claim.text,
    claimId: record.claim.id,
    assessmentId: record.assessment?.id ?? null,
    assessmentVersion: record.assessment?.version ?? null,
    status: record.assessment?.status ?? null,
    assessedAt: record.assessment ? new Date(record.assessment.assessed_at) : null,
    retrievedAt,
    url: citationUrl(record.claim.id),
  };

  const citation: ClaimCitation = {
    author: CITATION_AUTHOR,
    title: input.title,
    claim_id: input.claimId,
    assessment_id: input.assessmentId,
    assessment_version: input.assessmentVersion,
    status: input.status,
    assessed_at: input.assessedAt?.toISOString() ?? null,
    retrieved_at: retrievedAt.toISOString(),
    url: input.url,
    text: formatTextCitation(input),
    bibtex: formatBibtex(input),
    csl: formatCslJson(input),
    ...(record.judgments_in_force
      ? { judgments_in_force: record.judgments_in_force, judgments_in_force_note: record.judgments_in_force_note }
      : {}),
  };

  return { citation, evidence_record: record };
}
