/**
 * Extension analysis pipeline (issue #72).
 *
 * Orchestrates the browser extension's page analysis: extract claims from the
 * page text, match each against the graph (the Matcher is the single decider
 * of claim identity), pull the matched claims' graph state, and let the
 * Assistant decide what markup each claim deserves (agents/page-markup.ts).
 *
 * Results are cached in-memory by url + content hash: pages are re-analyzed
 * only when their content actually changes, and concurrent requests for the
 * same page share one pipeline run. Most claims on most pages are already in
 * the graph — the cache exploits that redundancy at the page level.
 *
 * Nothing derived from a page is persisted (#356). The page the extension
 * sends is whatever the reader has open — an inbox, a patient portal, a
 * private thread as readily as an essay — and the reader has volunteered it
 * for annotation, not for the record. So this pipeline writes no sources, no
 * claim instances, no agent runs or steps: the analysis lives in the
 * in-memory cache and dies with the process, and every agent it invokes runs
 * untraced, whatever TRACE_LEVEL says. The same holds for the chat, whose
 * questions are the reader's own. What does persist is metering: one
 * llm_usage row per call with counts and cost, never content.
 *
 * That is the rule while the run log is best-effort, as on the public
 * graph. A deployment in record mode has no such exemption
 * (llm/usage-context.ts, untraced): there the pipeline's runs and the
 * chat's are logged and sealed like any other, private to the reader. The
 * pipeline still writes no sources and no instances.
 *
 * Two deliberate paths sit beside this one, each with its own narrower rule,
 * and neither relaxes it:
 *  - Sharing (services/shared-analysis-service.ts): when the reader agrees,
 *    an analysis of a page the server confirms is PUBLIC (by fetching it
 *    signed out) is kept for the page's next readers: the URL and, per
 *    claim, the anchoring phrase, verdict and claim id. Never a private or
 *    draft page, never the page's text, never who analyzed it.
 *  - Proposing (POST /claims/propose): a reader can propose a claim the
 *    graph lacks. Only the claim's wording and the reader's note are sent;
 *    review decides whether it enters the graph.
 */
import crypto from "crypto";
import { loadConfig } from "../config.js";
import { extractClaims } from "../llm/agents/extractor.js";
import { matchClaim } from "../llm/agents/matcher.js";
import { sanitizeDomains } from "../llm/agents/skill-selection.js";
import type { MatchedInstanceStance } from "../schemas/common.js";
import type { NodeKind, QuantityEstimate, QuestionStanding } from "../schemas/kinds.js";
import {
  assessPageClaims,
  type ClaimForAssessment,
  type ClaimVerdict,
  type PageClaimGraphState,
} from "../llm/agents/page-markup.js";
import { getClaimById } from "./claim-service.js";
import { getCurrentAssessment } from "./assessment-service.js";
import {
  getCurrentEstimate,
  getQuantityDefinition,
  type QuantityDefinitionView,
} from "./quantity-service.js";
import { rawQuery } from "../db/client.js";
import { judgmentsInForce, severalInForceNote } from "./judgment-version-service.js";
import { readerKey } from "../db/clearance.js";
import { getUsageContext, untraced } from "../llm/usage-context.js";

/** Verdict the client can filter on; "unknown" = claim not in the graph. */
export type AnnotationVerdict =
  | "egregious"
  | "contested"
  | "oversimplified"
  | "noteworthy"
  | "fine"
  | "unknown";

export interface PageAnnotation {
  /** Exact text from the page, used by the extension to anchor markup. */
  verbatim_text: string;
  context: string | null;
  source_location: string | null;
  verdict: AnnotationVerdict;
  /** One-line reader-facing explanation (hover card). */
  why: string;
  /** The Assistant's confidence in the verdict; null where no verdict was judged (a claim the graph doesn't hold). */
  confidence: number | null;
  /** Whether the page affirms, denies, or merely poses the canonical claim. */
  stance: MatchedInstanceStance;
  /**
   * The neutral statement of the claim as the pipeline would canonicalize it
   * (the Matcher's proposed form, else the Extractor's). Present for claims
   * the graph doesn't hold, so the reader can propose it as a well-formed
   * claim rather than as the page's phrasing; null for matched claims.
   */
  proposed_canonical_form: string | null;
  /** Matched canonical claim, or null when the claim is new/unknown. */
  claim: {
    id: string;
    canonical_form: string;
    status: string;
    /** Null while the node has no assessment: not yet assessed is not 0. */
    status_confidence: number | null;
    subclaim_count: number;
    url: string;
    /** Present only where more than one judgment of the node is in force for the asker: what is given is the most recently made (judgment-version-service.ts). */
    judgments_in_force?: number;
    judgments_in_force_note?: string;
  } | null;
}

export interface PageAnalysis {
  url: string;
  content_hash: string;
  annotations: PageAnnotation[];
  stats: {
    extracted: number;
    matched: number;
  };
  analyzed_at: string;
}

export function pageCacheKey(url: string, content: string): string {
  return crypto
    .createHash("sha256")
    .update(url)
    .update("\n")
    .update(content)
    .digest("hex");
}

/**
 * Small TTL cache with FIFO eviction. Page analyses are a few KB each, so a
 * few hundred entries is a negligible footprint for a large repeat-view win.
 */
export class AnalysisCache<T> {
  private entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private ttlMs: number,
    private maxEntries: number
  ) {}

  get(key: string, now = Date.now()): T | null {
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= now) {
      this.entries.delete(key);
      return null;
    }
    return hit.value;
  }

  set(key: string, value: T, now = Date.now()): void {
    // Sweep expired entries on every write, so a page's text does not linger
    // in memory past its TTL merely because nobody asked for it again (#356).
    for (const [k, e] of this.entries) {
      if (e.expiresAt <= now) this.entries.delete(k);
    }
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
// Failures are cached briefly so pollers see "failed" instead of 404, but a
// fresh POST retries quickly rather than replaying a stale error.
const FAILURE_TTL_MS = 2 * 60 * 1000;

// An analysis names the nodes its asker could read, so each of the three
// below is kept per reader (slotOf): a second reader of the same page, with
// another clearance, gets a run of their own.
const cache = new AnalysisCache<PageAnalysis>(CACHE_TTL_MS, CACHE_MAX_ENTRIES);
/** Where a page's analysis is kept for the reader asking now. */
const slotOf = (contentHash: string): string => `${readerKey()}:${contentHash}`;
// Concurrent requests for the same page share one pipeline run instead of
// each paying for extraction + matching.
const inFlight = new Map<string, Promise<PageAnalysis>>();
const failedRuns = new AnalysisCache<string>(FAILURE_TTL_MS, 100);
/**
 * Who asked for each slot's analysis: the accounts that may poll it. Readers
 * at one clearance share a run, so a second reader of the same page pays
 * nothing, but the poll by hash (GET /extension/analysis/:hash) answers only
 * an account that sent the page itself. The page is the reader's own; that
 * someone analyzed it is theirs too.
 */
const askers = new AnalysisCache<Set<string>>(CACHE_TTL_MS, CACHE_MAX_ENTRIES);
/** The account asking now: its user, else its key, else nobody. */
function askerKey(): string | null {
  const { userId, apiKeyId } = getUsageContext();
  return userId ? `u:${userId}` : apiKeyId ? `k:${apiKeyId}` : null;
}
function recordAsker(slot: string): void {
  const who = askerKey();
  if (!who) return;
  const set = askers.get(slot) ?? new Set<string>();
  set.add(who);
  askers.set(slot, set);
}

/** Test hook. */
export function resetAnalysisCache(): void {
  cache.clear();
  inFlight.clear();
  failedRuns.clear();
  askers.clear();
}

/** Link to the claim's page on the public site (same knob as the MCP server, #73). */
export function claimPageUrl(claimId: string): string {
  const base = loadConfig().publicWebBaseUrl.replace(/\/$/, "");
  return `${base}/claims/${claimId}`;
}

/** Run `fn` over items with at most `limit` concurrent executions. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]!, i);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

/**
 * Assemble the final annotation list from the pipeline's intermediate stages.
 * Exported for tests; pure.
 */
export function buildAnnotations(input: {
  claims: Array<{
    verbatim_text: string;
    context: string | null;
    source_location: string | null;
    stance: MatchedInstanceStance;
    /** The Matcher ran out of budget without a verdict (#419). */
    undecided?: boolean;
    /** How the pipeline would word the claim if it were new. */
    proposedCanonicalForm?: string | null;
    matched: {
      claimId: string;
      canonicalForm: string;
      status: string;
      statusConfidence: number | null;
      subclaimCount: number;
      claimUrl: string;
      judgmentsInForce?: number;
    } | null;
  }>;
  /** Verdicts keyed by claim index; missing/matched-less indices degrade. */
  verdicts: Map<number, ClaimVerdict>;
}): PageAnnotation[] {
  return input.claims.map((c, i) => {
    if (!c.matched) {
      // New/unknown to the graph: nothing to judge against. The extension
      // marks these as new and offers to propose them through intake;
      // minting them from here would persist page-derived text without the
      // reader asking (see the module comment, #356).
      return {
        verbatim_text: c.verbatim_text,
        context: c.context,
        source_location: c.source_location,
        verdict: "unknown" as const,
        why: c.undecided
          ? "Minerval could not decide whether this claim is in the graph."
          : "This claim isn't in the Minerval graph yet.",
        confidence: null,
        stance: c.stance,
        proposed_canonical_form: c.proposedCanonicalForm ?? null,
        claim: null,
      };
    }
    const v = input.verdicts.get(i);
    return {
      verbatim_text: c.verbatim_text,
      context: c.context,
      source_location: c.source_location,
      // If the assessor dropped the claim, fail safe to no markup.
      verdict: (v?.verdict ?? "fine") as AnnotationVerdict,
      why: v?.why ?? "",
      confidence: v?.confidence ?? null,
      stance: c.stance,
      proposed_canonical_form: null,
      claim: {
        id: c.matched.claimId,
        canonical_form: c.matched.canonicalForm,
        status: c.matched.status,
        status_confidence: c.matched.statusConfidence,
        subclaim_count: c.matched.subclaimCount,
        url: c.matched.claimUrl,
        ...(c.matched.judgmentsInForce ? severalOnAnnotation(c.matched.judgmentsInForce) : {}),
      },
    };
  });
}

export interface MatchedClaim {
  claimId: string;
  /** claim, quantity or question: only a claim carries a status (#680). */
  kind: NodeKind;
  canonicalForm: string;
  /** A claim's status; "unknown" when it has no verdict, and for the other kinds. */
  status: string;
  /** Whether the node has a current assessment, estimate or standing at all. */
  assessed: boolean;
  /** A claim's confidence in its status; null when it has no assessment, and for the other kinds. */
  statusConfidence: number | null;
  /**
   * The reader-facing summary of the current assessment, estimate or
   * standing (§IV.5), not the internal trace. An older record with no summary
   * falls back to the trace's opening.
   */
  summary: string | null;
  /** A quantity's definition and current estimate; null for other kinds or none recorded. */
  definition: QuantityDefinitionView | null;
  estimate: QuantityEstimate | null;
  /** A question's current standing; null for other kinds or none recorded. */
  standing: QuestionStanding | null;
  subclaimCount: number;
  claimUrl: string;
  /**
   * Set only where more than one judgment of the node is in force for the
   * asker (two labels that do not read each other): how many. The status,
   * estimate or standing above is then the most recently made of them, and
   * every annotation and the assessor are told so.
   */
  judgmentsInForce?: number;
}

/** What an annotation's claim carries where more than one judgment of it is in force for the asker. */
export function severalOnAnnotation(n: number): { judgments_in_force: number; judgments_in_force_note: string } {
  return { judgments_in_force: n, judgments_in_force_note: severalInForceNote(n) };
}

/** The trace's opening, for a record written before summaries existed. */
const TRACE_FALLBACK_CHARS = 600;

function readerSummary(
  summary: string | null | undefined,
  trace: string | null | undefined
): string | null {
  return summary?.trim() || trace?.slice(0, TRACE_FALLBACK_CHARS) || null;
}

/**
 * A claim's current graph state as an annotation carries it, or null if the
 * claim does not exist. Read live: the shared page cache serves stored
 * analyses through this so their statuses are today's.
 *
 * A quantity's assessment is its estimate and a question's is its standing
 * (constitution §IV.2); neither has a row in `assessments`, so each is read
 * from its own table. Without them the assessor saw a quantity as
 * "unknown" and could never compare a page's figure with the graph's
 * estimate (#680).
 */
export async function loadMatchedClaim(claimId: string): Promise<MatchedClaim | null> {
  const [claim, assessment, subclaimCount] = await Promise.all([
    getClaimById(claimId),
    getCurrentAssessment(claimId),
    getSubclaimCount(claimId),
  ]);
  if (!claim) return null;
  const kind = (claim.kind ?? "claim") as NodeKind;
  const matched: MatchedClaim = {
    claimId,
    kind,
    canonicalForm: claim.text,
    status: assessment?.status ?? "unknown",
    assessed: !!assessment,
    statusConfidence: assessment?.confidence ?? null,
    summary: readerSummary(assessment?.summary, assessment?.reasoningTrace),
    definition: null,
    estimate: null,
    standing: null,
    subclaimCount,
    claimUrl: claimPageUrl(claimId),
  };
  if (kind === "quantity") {
    const [definition, current] = await Promise.all([
      getQuantityDefinition(claimId),
      getCurrentEstimate(claimId),
    ]);
    matched.definition = definition;
    matched.estimate = current?.estimate ?? null;
    matched.assessed = !!current;
    matched.summary = readerSummary(current?.assessed.summary, current?.assessed.work);
  } else if (kind === "question") {
    const [row] = await rawQuery<{
      standing: QuestionStanding;
      summary: string | null;
      reasoning_trace: string;
    }>(
      `SELECT standing, summary, reasoning_trace
         FROM question_assessments_in_force WHERE claim_id = $1`,
      [claimId]
    );
    matched.standing = row?.standing ?? null;
    matched.assessed = !!row;
    matched.summary = readerSummary(row?.summary, row?.reasoning_trace);
  }
  const several = (await judgmentsInForce([claimId]).catch(() => new Map<string, number>())).get(claimId.toLowerCase());
  if (several) matched.judgmentsInForce = several;
  return matched;
}

/**
 * A matched node's state as a verdict on a page's wording is judged from it:
 * what the markup call is given, and what get_page_claims returns to a
 * conversation about the marks (mcp/server.ts).
 */
export function graphStateOf(matched: MatchedClaim): PageClaimGraphState {
  return {
    kind: matched.kind,
    status: matched.status,
    confidence: matched.statusConfidence,
    summary: matched.summary,
    ...(matched.kind === "quantity" ? { definition: matched.definition, estimate: matched.estimate } : {}),
    ...(matched.kind === "question" ? { standing: matched.standing } : {}),
    ...(matched.judgmentsInForce ? { several_judgments: severalInForceNote(matched.judgmentsInForce) } : {}),
    subclaim_count: matched.subclaimCount,
  };
}

/**
 * The most ids one get_page_claims call takes: what the extension lists for
 * one page when it opens a chat (extension/popup.tsx, chatContext). A caller
 * waits on the read, and each id is a handful of queries; a longer list is
 * read in more calls. Stated in the tool's description and schema.
 */
export const PAGE_CLAIMS_MAX_IDS = 50;

async function getSubclaimCount(claimId: string): Promise<number> {
  const rows = await rawQuery<{ count: string }>(
    `SELECT COUNT(*) AS count FROM claim_relationships WHERE parent_claim_id = $1`,
    [claimId]
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Async analyze protocol (#93). A page analysis can run for minutes — longer
 * than any sane load-balancer timeout — so POST /extension/analyze no longer
 * blocks for the whole pipeline. startAnalysis() launches (or joins) the run,
 * waits a short grace window so small/cached pages still return in one round
 * trip, and otherwise reports "running"; the client polls getAnalysisByHash().
 */
export type AnalysisState =
  | { state: "ready"; analysis: PageAnalysis; cached: boolean }
  | { state: "running"; content_hash: string }
  | { state: "failed"; content_hash: string; error: string }
  | { state: "unknown" };

/** How long a POST waits before handing the client off to polling. */
const ANALYZE_GRACE_MS = 20_000;

/** Await `p` for at most `ms`, reporting how (or whether) it settled. */
async function settleWithin<T>(
  p: Promise<T>,
  ms: number
): Promise<
  { done: true; ok: true; value: T } | { done: true; ok: false; error: unknown } | { done: false }
> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p.then(
        (value) => ({ done: true as const, ok: true as const, value }),
        (error) => ({ done: true as const, ok: false as const, error })
      ),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Launch the pipeline detached from the request: the run outlives the HTTP
 * response (the caller may already hold a 202), landing in the result cache
 * or the failure cache. The ambient usage context at launch time carries
 * user/key attribution through the whole run (AsyncLocalStorage).
 */
function launchRun(
  input: { url: string; title?: string; content: string },
  key: string
): Promise<PageAnalysis> {
  // Page text is transient: no agent run in this pipeline leaves a trace
  // (in record mode each is logged, privately; see the module comment).
  const slot = slotOf(key);
  const run = untraced(() => analyzePageUncached(input, key))
    .then((analysis) => {
      cache.set(slot, analysis);
      return analysis;
    })
    .catch((err) => {
      failedRuns.set(slot, errorMessage(err));
      throw err;
    })
    .finally(() => inFlight.delete(slot));
  inFlight.set(slot, run);
  // A detached run's rejection is reported via the failure cache; without
  // this no-op handler it would also crash the process as unhandled.
  run.catch(() => {});
  return run;
}

/**
 * The analysis for a content hash once its run settles: the cached result,
 * the in-flight run's, or null if the run failed or is unknown. Lets a caller
 * act on a finished analysis after its own request has been answered 202.
 */
export async function whenAnalysisSettles(key: string): Promise<PageAnalysis | null> {
  const hit = cache.get(slotOf(key));
  if (hit) return hit;
  const run = inFlight.get(slotOf(key));
  if (!run) return null;
  return run.catch(() => null);
}

export async function startAnalysis(
  input: { url: string; title?: string; content: string },
  opts: { graceMs?: number } = {}
): Promise<Exclude<AnalysisState, { state: "unknown" }>> {
  const key = pageCacheKey(input.url, input.content);
  recordAsker(slotOf(key));

  const hit = cache.get(slotOf(key));
  if (hit) return { state: "ready", analysis: hit, cached: true };

  const existing = inFlight.get(slotOf(key));
  const run = existing ?? launchRun(input, key);

  const settled = await settleWithin(run, opts.graceMs ?? ANALYZE_GRACE_MS);
  if (!settled.done) return { state: "running", content_hash: key };
  if (!settled.ok) {
    return { state: "failed", content_hash: key, error: errorMessage(settled.error) };
  }
  return { state: "ready", analysis: settled.value, cached: existing !== undefined };
}

/** Poll a previously started run by its content hash. */
export function getAnalysisByHash(contentHash: string): AnalysisState {
  const slot = slotOf(contentHash);
  const who = askerKey();
  if (!who || !askers.get(slot)?.has(who)) return { state: "unknown" };
  const hit = cache.get(slot);
  if (hit) return { state: "ready", analysis: hit, cached: true };
  if (inFlight.has(slot)) {
    return { state: "running", content_hash: contentHash };
  }
  const failure = failedRuns.get(slot);
  if (failure !== null) {
    return { state: "failed", content_hash: contentHash, error: failure };
  }
  return { state: "unknown" };
}

async function analyzePageUncached(
  input: { url: string; title?: string; content: string },
  contentHash: string
): Promise<PageAnalysis> {
  const config = loadConfig();

  const extracted = await extractClaims({
    content: input.content,
    sourceType: "webpage",
    additionalContext: input.title
      ? `Page title: ${input.title} (URL: ${input.url})`
      : `URL: ${input.url}`,
    maxClaims: config.extensionMaxClaims,
    // Every recorded claim is matched below from the same run budget (the
    // extension_analysis cap), so the Extractor is told what a match costs.
    matchMicroUsd: Math.round(config.matcherBudgetUsd * 1_000_000),
  });

  // Every claim the Extractor recorded is matched: whether something is a
  // claim is its judgment, and the budget it was shown is what bounds the
  // matching, not a confidence floor.

  // Matching dominates analyze wall-clock: one multi-turn Matcher loop per
  // claim on the cheap tier (OPENROUTER_MODELS.flash). 8 roughly halved
  // page-analysis latency vs 4 when measured on Haiku (#92); the figure has
  // not been re-tuned for the models that have held the tier since.
  const matchStages = await mapWithConcurrency(extracted, 8, async (c) => {
    const decision = await matchClaim({
      extractedText: c.verbatim_text,
      proposedCanonical: c.proposed_canonical_form,
      // The inputs ingestion gives it (#721): the kind proposed, so a figure
      // is matched to its quantity, and the passage, for the stance.
      kind: c.kind ?? "claim",
      context: c.context,
      // The Extractor's domain prior selects the Matcher's skills (#469).
      domains: sanitizeDomains(c.domains),
    });

    const base = {
      verbatim_text: c.verbatim_text,
      context: c.context,
      source_location: c.source_location,
      stance: decision.instance_stance,
      matchConfidence: decision.confidence,
      // The Matcher reached no verdict (#419): distinct from "not in the
      // graph" so the annotation can say so.
      undecided: decision.outcome === "undecided",
      proposedCanonicalForm:
        decision.new_canonical_form?.trim() || c.proposed_canonical_form || null,
    };

    if (!decision.is_match || !decision.matched_claim_id) {
      return { ...base, matched: null };
    }

    // The matcher can hallucinate an id; treat a missing claim as no match.
    return { ...base, matched: await loadMatchedClaim(decision.matched_claim_id) };
  });

  // Only matched claims are given a verdict: for unknown claims there is no
  // graph state to judge against.
  const forAssessment: ClaimForAssessment[] = [];
  matchStages.forEach((s, i) => {
    if (!s.matched) return;
    forAssessment.push({
      index: i,
      on_page_text: s.verbatim_text,
      canonical_form: s.matched.canonicalForm,
      stance: s.stance,
      match_confidence: s.matchConfidence,
      graph: graphStateOf(s.matched),
    });
  });

  const verdictList =
    forAssessment.length > 0
      ? await assessPageClaims({
          pageUrl: input.url,
          pageTitle: input.title ?? null,
          claims: forAssessment,
          model: config.assistantMarkupModel,
        })
      : [];
  const verdicts = new Map(verdictList.map((v) => [v.index, v]));

  return {
    url: input.url,
    content_hash: contentHash,
    annotations: buildAnnotations({ claims: matchStages, verdicts }),
    stats: {
      extracted: extracted.length,
      matched: matchStages.filter((s) => s.matched).length,
    },
    analyzed_at: new Date().toISOString(),
  };
}
