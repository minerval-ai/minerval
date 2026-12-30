import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { sources, claims, claimInstances } from "../db/schema.js";
import { NODE_KINDS, type NodeKind } from "../schemas/kinds.js";
import { sourceContentHash } from "../services/source-content.js";

const NODE_KIND_SET: ReadonlySet<string> = new Set(NODE_KINDS);

/**
 * The instance's stance from what the source proposed and what it matched
 * (§II.7, §II.5). A source that gives a figure states its quantity's value; one
 * that asks the question asks it, and one that asks a question about a claim
 * or a quantity poses it; a claim matched to a question answers it.
 */
export function instanceStanceFor(proposed: NodeKind, node: NodeKind, matcherStance: string | undefined): string {
  if (proposed === "question") return node === "question" ? "asks" : "poses";
  if (node === "quantity") return "states";
  if (node === "question") return "answers";
  return matcherStance ?? "affirms";
}
import { extractClaims, type DocumentProblem, type ExtractedClaim } from "../llm/agents/extractor.js";
import { matchClaim, type MatchDecision } from "../llm/agents/matcher.js";
import { requestCuration } from "../services/curation-service.js";
import { sanitizeDomains } from "../llm/agents/skill-selection.js";
import { generateEmbedding } from "../services/embedding-service.js";
import { updateJob, getJobById, startJobAttempt, stillHoldsJob } from "../services/job-service.js";
import { enqueueClaimPipeline, requestAudit } from "../services/queue-service.js";
import type { UrlExtractionMessage } from "../services/queue-service.js";
import { runAtSourceLabel } from "../services/label-service.js";
import {
  currentLabel,
  runAtLabel,
  runWithUsageContext,
  withProgressListener,
} from "../llm/usage-context.js";
import type { HandlerContext } from "./poller.js";
import { loadConfig } from "../config.js";
import { GENERIC_SOURCE_KINDS, type SourceKind } from "../schemas/common.js";
import { getOrCreateSource, recordSourceKind } from "../services/source-service.js";
import { rawQuery } from "../db/client.js";
import { settleMeteredCharge } from "../services/owl-ledger-service.js";
import {
  DOCUMENT_MAX_DOWNLOAD_BYTES,
  DOCUMENT_MAX_DOWNLOAD_MB,
  HttpStatusError,
  ResponseTooLargeError,
  UnsafeUrlError,
  fetchPublicUrl,
} from "../services/url-guard.js";
import { refreshSourceFactsOnce } from "../services/source-facts-service.js";
import { arxivAbstractKey, arxivFullTextAddresses } from "../services/paper-files.js";
import { addressForRun, fetchRuleApplies } from "../services/given-addresses.js";
import { parseArxivIdStrict } from "../services/identifiers.js";
import { htmlToText } from "../services/html-text.js";
import { segmentSourceOnce } from "../services/source-segment-service.js";
import { normalizeFocus, recordExtraction, type UndecidedProposal } from "../services/ingest-focus-service.js";
import { recordArgumentPassages } from "../services/argument-passage-service.js";
import { noteInstanceRecorded } from "../services/instance-review-service.js";
import { PLATFORM_FAULT_LABELS, deploymentFaultOf } from "../services/deployment-fault.js";
import { orderAssessmentsForSource } from "../services/source-follow-service.js";

/**
 * This run no longer holds its job: its poller gave up on it (no progress
 * for the lane's stall window), a later attempt took the job up, or the
 * recovery sweep abandoned the job and its ledger row submitted the source
 * again. The run stops at its next step and writes nothing more: the job,
 * its ledger row and its message belong to whoever holds them now.
 */
export class ExtractionAbandonedError extends Error {
  constructor(jobId: string) {
    super(`extraction of job ${jobId} was given up on; a later attempt holds it`);
    this.name = "ExtractionAbandonedError";
  }
}

/**
 * How often a run that is making progress stamps it on its job. The
 * recovery sweep reads the stamp (recovery-sweep.ts, INGEST_STALL_MINUTES);
 * this only keeps the writes few.
 */
const HEARTBEAT_STAMP_MS = 30_000;

/**
 * A run's hold on its job: its attempt number, a heartbeat stamped on the
 * job as the run makes progress, and the checkpoint it passes between
 * steps, which throws ExtractionAbandonedError once the hold is gone.
 */
interface JobHold {
  checkpoint: () => Promise<void>;
  heartbeat: () => void;
}

function holdJob(jobId: string, attempt: number, signal?: AbortSignal): JobHold {
  let lost = false;
  let lastStamp = Date.now();
  return {
    heartbeat: () => {
      if (lost || Date.now() - lastStamp < HEARTBEAT_STAMP_MS) return;
      lastStamp = Date.now();
      void stillHoldsJob(jobId, attempt).then(
        (held) => {
          if (!held) lost = true;
        },
        () => undefined
      );
    },
    checkpoint: async () => {
      if (lost || signal?.aborted) throw new ExtractionAbandonedError(jobId);
      lastStamp = Date.now();
      if (!(await stillHoldsJob(jobId, attempt))) {
        lost = true;
        throw new ExtractionAbandonedError(jobId);
      }
    },
  };
}

/**
 * Handle a URL extraction message:
 * 1. Fetch/retrieve the source content
 * 2. Extract claims using the Extractor agent
 * 3. For each claim: match against existing claims or create new
 * 4. Create claim instances linking claims to source
 * 5. Enqueue new claims for the claim pipeline
 *
 * Extraction + matching are user-initiated agentic work, so the LLM calls in
 * here are metered against the account that submitted the source (#70): the
 * job row carries the attribution and we restore it into the usage context
 * for the duration of the run. The job row carries the label of the work
 * that submitted the source too (src/labels.ts), and the extraction runs at
 * it, so the sources and claims it records, and the claims it sends on to
 * be onboarded, keep that label.
 */
export async function handleUrlExtraction(
  message: UrlExtractionMessage,
  ctx?: Partial<HandlerContext>
): Promise<void> {
  const job = await getJobById(message.jobId);
  // The job is taken up here, not when it was queued: its start and its
  // attempt are what the ledger and a mandate's pipeline read to tell an
  // extraction that is waiting its turn from one being read
  // (docs/infrastructure.md, "The extraction lane"). A job that completed
  // already, or that the recovery sweep gave up on, is not run again: the
  // message is a second delivery, or its ledger row has submitted the
  // source anew.
  // A job that cannot be found is not taken up: runAtLabel below refuses to
  // run work whose label is unknown.
  const taken = job ? await startJobAttempt(message.jobId) : { attempt: 0 };
  if (!taken) {
    console.warn(
      `[url-extraction] job ${message.jobId} (${message.url}) is finished or was given up on; message dropped`
    );
    return;
  }
  const hold = holdJob(message.jobId, taken.attempt, ctx?.signal);
  // The meter is held here, not inside withCostMeter, so what a failed
  // extraction spent is still known when it fails: the ledger row's
  // commission pays for it and returns the rest (#1045).
  const meter = { billedMicroUsd: 0 };
  // Likewise how long the document it was reading is, for the reason a
  // document too long to read gives.
  const reading: Reading = { chars: null };
  let billedMicroUsd: number;
  try {
    await runAtLabel(job?.sensitivityLabel, `job ${message.jobId}`, () =>
      runWithUsageContext(
        {
          userId: job?.userId ?? null,
          apiKeyId: job?.apiKeyId ?? null,
          // A grant-funded ingestion meters against the grant's budget job so
          // the spend draws down the escrow, not the submitter's balance.
          jobId: message.meterJobId ?? message.jobId,
          actionId: job?.actionId ?? null,
        },
        () =>
          withProgressListener(hold.heartbeat, () =>
            runWithUsageContext({ meter }, () => processUrlExtraction(message, hold, reading))
          )
      )
    );
    billedMicroUsd = meter.billedMicroUsd;
  } catch (err) {
    if (err instanceof ExtractionAbandonedError) {
      // Not a failure of the source, nor this run's to record: whoever
      // holds the job now finishes it, and its ledger row with it.
      console.warn(`[url-extraction] ${message.url}: ${err.message}`);
      return;
    }
    const group = message.ingestGroup ?? `ingest:${message.url}`;
    // A deployment fault (a model provider out of credits, or its key
    // rejected) says nothing about the source: the ledger row is not
    // cancelled. Other failures still are, a page that cannot be fetched
    // among them, since retrying those forever buys nothing. It goes back to open and
    // waits (action-service.ts, releaseAction), and the engine executor
    // submits the source again when the wait ends, for as long as the fault
    // lasts. The mandate that planned the ingest places nothing new, and
    // its review is not woken for it (mandate-event-service.ts). On
    // 2026-11-12 a planned ingest was cancelled for a provider's 402, and
    // again when its mandate re-added it by hand (#971).
    const fault = deploymentFaultOf(err);
    if (fault) {
      const held = await holdIngestAction(group, err);
      // The job is recorded by the fault's public class, in one write with
      // whether the platform retries it: the job's error is read by whoever
      // submitted the source and in a mandate's briefing, and a provider's
      // own text names accounts and request ids.
      await updateJob(message.jobId, {
        status: "failed",
        error:
          `The extraction did not finish because of ${PLATFORM_FAULT_LABELS[fault]}. Nothing about the ` +
          `source failed` +
          (held ? `, and the platform submits it again on its own.` : `.`),
        result: { platform_fault: fault, ...(held ? { retried_by_platform: true } : {}) },
      }).catch(() => null);
      if (held) {
        // The ledger owns the retry, so the message is done: thrown, the
        // queue would redeliver it and run a second extraction beside the
        // ledger's.
        console.warn(
          `[url-extraction] ${message.url}: stopped by a platform fault (${fault}); its ledger row waits and is retried`
        );
        return;
      }
      // No ledger row behind it (a source submitted directly): the queue's
      // own redelivery is the retry.
      throw err;
    }
    // A failed extraction must still terminate the ledger ingest action —
    // left 'running' it would strand its funders' allocations, and a
    // reconcile reopen would re-submit (and re-charge) the same URL.
    // Cancelling retires the group; the plan cursor skips cancelled items.
    // The row says why, what the attempt spent is paid from its commission,
    // and the rest goes back to its payers (#1045).
    await cancelIngestAction(group, ingestFailureReason(err, message.url, reading.chars), meter.billedMicroUsd, message.meterJobId);
    throw err;
  }
  // Escrow-funded ingestions were never cap-charged; nothing to settle.
  if (!message.meterJobId) {
    await settleSourceIngestCharge(message.sourceId, billedMicroUsd);
  }
  // If this extraction executes a ledger ingest action (the engine
  // executor left it 'running'), close it now with the real metered cost:
  // funders' pro-rata shares follow actual spend, never the estimate.
  await completeIngestAction(
    message.ingestGroup ?? `ingest:${message.url}`,
    billedMicroUsd,
    message.meterJobId
  );
}

/** `group`: the ledger ingest group (per URL, and per focus for a scoped ingest). */
async function completeIngestAction(
  group: string,
  billedMicroUsd: number,
  meterJobId?: string
): Promise<void> {
  try {
    // 'open' too: a reconcile sweep may have reopened a slow action while
    // this extraction was still in flight — the guarded completeAction
    // closes it exactly once either way.
    const [live] = await rawQuery<{ id: string }>(
      `SELECT id FROM actions
        WHERE exclusion_group = $1 AND status IN ('running', 'open')
        LIMIT 1`,
      [group]
    );
    if (!live) return;
    const { completeAction } = await import(
      "../services/action-service.js"
    );
    await completeAction(live.id, billedMicroUsd, {
      meteredJobId: meterJobId ?? null,
    });
  } catch (err) {
    console.error(
      "[url-extraction] ingest action completion failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Put the group's live ingest row into its wait on the platform fault that
 * stopped this extraction. False when no ledger row is behind the
 * extraction (a source someone submitted directly), so nothing here would
 * retry it.
 */
async function holdIngestAction(group: string, err: unknown): Promise<boolean> {
  try {
    const [live] = await rawQuery<{ id: string; status: string }>(
      `SELECT id, status FROM actions
        WHERE exclusion_group = $1 AND status IN ('running', 'open')
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END
        LIMIT 1`,
      [group]
    );
    if (!live) return false;
    // An 'open' row was reopened by a sweep while this ran: it is already
    // back in the queue.
    if (live.status === "running") {
      const { releaseAction } = await import("../services/action-service.js");
      await releaseAction(live.id, err);
    }
    return true;
  } catch (e) {
    console.error(
      "[url-extraction] holding the ingest action failed:",
      e instanceof Error ? e.message : e
    );
    return false;
  }
}

async function cancelIngestAction(
  group: string,
  reason: string,
  meteredMicroUsd: number,
  meterJobId?: string
): Promise<void> {
  try {
    const { cancelActionGroup } = await import("../services/action-service.js");
    // The running row is the attempt that spent; an 'open' one was reopened
    // by a sweep while it ran and closes with it.
    const [ran] = await rawQuery<{ id: string }>(
      `SELECT id FROM actions WHERE exclusion_group = $1 AND status IN ('running', 'open')
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END LIMIT 1`,
      [group]
    );
    await cancelActionGroup(group, reason, {
      ran: ran ? { actionId: ran.id, meteredMicroUsd, meteredJobId: meterJobId ?? null } : undefined,
    });
  } catch (err) {
    console.error(
      "[url-extraction] ingest action cancellation failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Settle the source_ingest cap charge behind this extraction, if there is
 * one (governed intake links the charge to the contribution; direct service
 * submissions were never charged). The submitter pays the metered cost of
 * extraction + matching, never more than the cap.
 */
async function settleSourceIngestCharge(
  sourceId: string,
  billedMicroUsd: number
): Promise<void> {
  try {
    // Every charge behind this source settles (two users can propose the
    // same URL; only one extraction runs, but each paid a cap). The first
    // charge pays the metered cost; later ones settle in full.
    const charges = await rawQuery<{
      id: string;
      user_id: string;
      amount_micro_usd: number;
      contribution_id: string;
    }>(
      `SELECT ol.id, ol.user_id, ol.amount_micro_usd, ol.contribution_id
         FROM owl_ledger ol
         JOIN contributions ct ON ct.id = ol.contribution_id
        WHERE ol.reason = 'charge' AND ol.op = 'source_ingest'
          AND ct.source_id = $1
        ORDER BY ol.created_at ASC`,
      [sourceId]
    );
    for (const [i, charge] of charges.entries()) {
      await settleMeteredCharge({
        userId: charge.user_id,
        capMicroUsd: -Number(charge.amount_micro_usd),
        meteredMicroUsd: i === 0 ? billedMicroUsd : 0,
        settleKey: charge.id,
        op: "source_ingest",
        contributionId: charge.contribution_id,
      });
    }
  } catch (err) {
    // A missed settlement favours the platform; never fail the extraction.
    console.error(
      "[url-extraction] source_ingest settlement failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/** What the extraction is reading: the length of its text, once it is known. */
interface Reading {
  chars: number | null;
}

async function processUrlExtraction(
  message: UrlExtractionMessage,
  hold: JobHold,
  reading: Reading
): Promise<void> {
  const db = getDb();

  try {
    // Get the source
    const [found] = await db
      .select()
      .from(sources)
      .where(eq(sources.id, message.sourceId))
      .limit(1);

    if (!found) {
      await updateJob(message.jobId, {
        status: "failed",
        error: `Source not found: ${message.sourceId}`,
      });
      return;
    }
    let source = found;

    // Fetch content if not already available.
    let content = source.rawContent;
    let fetchedNow = false;
    let fetchedFrom: string | null = null;
    const paperAddresses = arxivFullTextAddresses(message.url);
    if (content && paperAddresses && !(await readFromPaper(source.id, paperAddresses))) {
      // At an arXiv abstract address, text no reading recorded fetching
      // from the paper is the abstract page's: what an ingest stored there
      // before #1394, or a page handed over with the address. A source's
      // text is fixed once stored, so the paper is read as the source at
      // the address it is served from, beside this one (#1047).
      const doc = await fetchDocument(message.url);
      if (doc.from !== message.url) {
        const paper = await getOrCreateSource({ url: doc.from, title: source.title, content: doc.text });
        await rawQuery(`UPDATE grant_sources SET source_id = $2 WHERE job_id = $1 AND source_id = $3`, [
          message.jobId, paper.id, source.id,
        ]);
        source = paper;
        content = paper.rawContent ?? doc.text;
        fetchedFrom = paper.rawContent === doc.text ? doc.from : null;
        fetchedNow = fetchedFrom !== null;
      }
    } else if (!content) {
      const doc = await fetchDocument(message.url);
      content = doc.text;
      fetchedFrom = doc.from;
      const fetched = content;
      // The document's text is the same whoever fetches it, so it is stored
      // at the document's label, whatever label the job is at (src/labels.ts).
      await runAtSourceLabel(source.id, () =>
        db
          .update(sources)
          .set({ rawContent: fetched, contentHash: sourceContentHash(fetched) })
          .where(eq(sources.id, source.id))
      );
      fetchedNow = true;
    }
    // The facts a source page shows without judgment (#507): authors,
    // publisher, date, DOI, an archived copy. Once per source, and again
    // when the text arrived just now, since a lookup made before it had no
    // page to read. A failure loses the facts, never the extraction.
    await refreshSourceFactsOnce(source.id, { newText: fetchedNow });

    // The Extractor reads the document as its text, the same text the source
    // page shows, read_page returns and a quotation is checked against
    // (html-text.ts). What is stored stays the page as fetched. A page's
    // scripts, styles and embedded state can be many times the length of
    // its words: read with them, ordinary articles were refused as too long
    // and the rest cost several times over (#1821). A page with no text
    // outside its markup is handed over as it is.
    const text = htmlToText(content) || content;
    reading.chars = text.length;
    // The text leaves out the page's head, where its date often is.
    const [dated] = await rawQuery<{ published_date: string | null }>(
      `SELECT published_date FROM sources WHERE id = $1`,
      [source.id]
    );
    const about = [source.title, dated?.published_date ? `published ${dated.published_date}` : null].filter(Boolean);

    // Extract claims
    // No claim cap: how many reusable propositions a document turns on is a
    // property of the document. The extractor's own claim bar decides what
    // qualifies, and the ledger decides how much of it anyone pays to assess.
    // A scoped ingest reads the whole document for one subject and proposes
    // only the claims bearing on it (ingest-focus-service.ts).
    const focus = normalizeFocus(message.focus);
    let documentProblem: DocumentProblem | null = null;
    let documentKind: SourceKind | null = null;
    const extracted = await extractClaims({
      content: text,
      // The prompt's noun for what is being read: the source's kind where
      // one is recorded, else the prompt's own default ("document").
      ...(GENERIC_SOURCE_KINDS.has(source.sourceType)
        ? {}
        : { sourceType: source.sourceType.replace(/_/g, " ") }),
      additionalContext: about.join(", "),
      ...(focus ? { focus } : {}),
      onDocumentProblem: (p) => {
        documentProblem = p;
      },
      onDocumentKind: (k) => {
        documentKind = k;
      },
      // Where the document reasons about each claim (#541).
      recordArguments: true,
    });
    await hold.checkpoint();

    let claimsCreated = 0;
    let claimsMatched = 0;
    let claimsDecidedOnRetry = 0;
    let curationRequests = 0;
    let instancesAlreadyRecorded = 0;

    const matchFor = (claim: ExtractedClaim, proposedKind: NodeKind) =>
      // The agentic Matcher is the single decider of claim identity: it does
      // its own (multi-framing, ungated) search, so we no longer pre-fetch
      // candidates here (#25).
      matchClaim({
        extractedText: claim.verbatim_text,
        proposedCanonical: claim.proposed_canonical_form,
        kind: proposedKind,
        // The passage around the span (#721): the stance this instance
        // records is judged from context (§II.7).
        context: claim.context,
        // The Matcher receives the domains its caller knows: here, the
        // Extractor's prior for this claim.
        domains: sanitizeDomains(claim.domains),
      });

    // Where the document reasons about each claim (#541): each passage is
    // matched within the claim's arguments, and one that matches none waits
    // on the claim for its Steward. A failure here never fails the reading.
    let argumentPassagesPlaced = 0;
    let argumentPassagesUnplaced = 0;
    const placeArgumentPassages = async (
      claim: ExtractedClaim,
      claimId: string,
      nodeKind: NodeKind,
      sourceStance: string
    ): Promise<void> => {
      if (!claim.argument_passages?.length) return;
      try {
        const [node] = await rawQuery<{ text: string }>(`SELECT text FROM claims WHERE id = $1`, [claimId]);
        const counts = await recordArgumentPassages({
          claimId,
          claimText: node?.text ?? claim.proposed_canonical_form,
          claimKind: nodeKind,
          sourceId: source.id,
          sourceStance,
          passages: claim.argument_passages,
          // One note per ingestion job and node for what it places.
          jobId: message.jobId,
        });
        argumentPassagesPlaced += counts.placed;
        argumentPassagesUnplaced += counts.unplaced;
      } catch (err) {
        console.error(
          "[url-extraction] argument passages not recorded:",
          err instanceof Error ? err.message : err
        );
      }
    };

    /** Link or mint the node a decided proposal names, and record this source's instance of it. */
    const recordProposal = async (
      claim: ExtractedClaim,
      proposedKind: NodeKind,
      matchResult: MatchDecision
    ): Promise<void> => {
      let claimId: string;
      // The node's kind decides the instance's stance (§II.7, §II.5): a figure is
      // a statement of its quantity's value, and a question is asked.
      let nodeKind: NodeKind = proposedKind;

      if (matchResult.is_match && matchResult.matched_claim_id) {
        // Link to existing claim
        claimId = matchResult.matched_claim_id;
        const [matched] = await rawQuery<{ kind: NodeKind }>(`SELECT kind FROM claims WHERE id = $1`, [claimId]);
        nodeKind = matched?.kind ?? "claim";
        claimsMatched++;
      } else {
        nodeKind = matchResult.kind ?? proposedKind;
        // Create new claim. Embed the final canonical form (which the matcher
        // may have reworded) so the stored vector matches the stored text.
        const canonicalText =
          matchResult.new_canonical_form ?? claim.proposed_canonical_form;
        let embedding: number[] | undefined;
        try {
          embedding = await generateEmbedding(canonicalText);
        } catch {
          // Continue without embedding: the Matcher's keyword search still
          // reaches the node (#725).
        }

        // The extractor's importance is a provisional prior (salience in the
        // document + reach in the discourse); it seeds the Steward work-queue
        // ordering and the Steward overrides it with a considered, dependency-
        // aware judgment (#67).
        const importance = clampUnit(claim.importance);
        // Contestation prior recorded alongside (#172 phase 1): the
        // liveness half of the importance formula, stored unfused so the
        // eventual stakes/yield split has data. Read by nothing yet.
        const contestation = clampUnit(claim.contestation);

        // The Extractor's domain prior (docs/mathematics.md §3.4): the tags
        // that select which domain skills the claim's Steward carries.
        // Filtered to the closed list of domains that have a skill; the
        // Steward's set_claim_domains supersedes it.
        const domains = sanitizeDomains(claim.domains);

        const [newClaim] = await db
          .insert(claims)
          .values({
            text: canonicalText,
            kind: nodeKind,
            claimType: claim.claim_type,
            ...(importance !== undefined ? { importance } : {}),
            ...(contestation !== undefined ? { contestation } : {}),
            ...(domains.length > 0 ? { domains, domainsSource: "extractor" } : {}),
            embedding,
            pipelineEpoch: loadConfig().pipelineEpoch,
            createdBy: "extractor",
            // The Matcher's reason for the form's direction (#360): chosen
            // on the proposition's terms, not this source's, so the first
            // source to mention a claim does not set the node's polarity.
            canonicalDirectionNote: cleanNote(matchResult.direction_note),
            // The extraction runs at its job's label, so a node minted from
            // the document carries the label the document was submitted at.
            sensitivityLabel: currentLabel(),
          })
          .returning();

        claimId = newClaim!.id;
        claimsCreated++;

        // Onboard the new claim (the Steward will structure + assess it)
        await enqueueClaimPipeline({
          claimId,
          jobId: message.jobId,
        });

        // No Curator sweep for every new claim. This path used to fire one
        // (`neighborhood_sweep`) for every newly created claim (#55); the
        // first live epoch measured 122 sweeps on the frontier model, ~13
        // owls, and zero writes, because the sweep only fired on claims the
        // Matcher had just searched for and declared novel.
        //
        // What reaches the Curator from here is the Matcher's own judgment
        // on a specific pair (#738): a node it minted on balance, naming the
        // near-miss a Curator should check. The request waits on the ledger
        // like a Steward's escalation; the mandates decide whether it is
        // worth a run.
        curationRequests += await requestNearMissCuration(claimId, matchResult);
      }

      // Create instance linking claim to source. stance records whether this
      // source asserts the canonical claim or its negation, judged against
      // the canonical direction rather than assumed: a new claim's first
      // instance can be "denies" (#360). A claim merged with its negation
      // thus still shows which side each source takes. The
      // extractor's proposed canonical form rides along: on a new claim the
      // Matcher may have reworded it (claims.text is the Matcher's), on a
      // match it is the wording this source would have given the existing
      // claim — either way the authorship question becomes a query.
      // A source read again (for another focus, or whole) can propose a
      // claim an earlier reading already linked here: one instance per
      // claim and source, so the second reading adds nothing for it.
      const [already] = await rawQuery<{ id: string; stance: string }>(
        `SELECT id, stance FROM claim_instances
          WHERE claim_id = $1 AND source_id = $2 AND detached_at IS NULL
          LIMIT 1`,
        [claimId, source.id]
      );
      if (already) {
        instancesAlreadyRecorded++;
        await placeArgumentPassages(claim, claimId, nodeKind, already.stance);
        return;
      }
      const stance = instanceStanceFor(proposedKind, nodeKind, matchResult.instance_stance);
      const [instance] = await db.insert(claimInstances).values({
        claimId,
        sourceId: source.id,
        verbatimText: claim.verbatim_text,
        proposedCanonicalForm: claim.proposed_canonical_form,
        context: claim.context,
        stance,
        confidence: claim.confidence,
        // What the source states, read while the document was in hand (§II.7,
        // #744): a figure on an instance of a quantity, a probability on an
        // instance of a claim.
        ...statedFigures(claim, nodeKind, stance),
        // The extraction runs at its job's label, so the instance carries
        // the label the document was submitted at.
        sensitivityLabel: currentLabel(),
        // Not yet reviewed by the node's Steward, as for any recorder but
        // the Steward (instance-review-service.ts). On a node with no
        // judgment in force the page marks none and no note is sent: the
        // node's first assessing pass reviews it. On an assessed node its
        // Steward is told, one note per ingestion job and node.
        reviewedAt: null,
        reviewedBy: null,
      }).returning({ id: claimInstances.id });
      await noteInstanceRecorded(
        {
          nodeId: claimId,
          instanceId: instance!.id,
          kind: nodeKind === "question" ? "question" : nodeKind === "quantity" ? "quantity" : "claim",
          sourceTitle: source.title ?? null,
          sourceUrl: source.url ?? null,
          passage: claim.verbatim_text,
          stance,
          recordedBy: "extractor",
        },
        { senderRef: `job:${message.jobId}` }
      ).catch((err) =>
        console.error(
          "[url-extraction] instance note not sent:",
          err instanceof Error ? err.message : err
        )
      );
      await placeArgumentPassages(claim, claimId, nodeKind, stance);
    };

    // Proposals the Matcher reached no verdict on (#419). A claim minted from
    // a non-decision would be a duplicate the Curator has to find, so none
    // is minted; but nor is the proposal dropped (#738). Each gets a second,
    // fresh Matcher run once the rest of the document is done (most are a
    // run that spent its budget mid-search), and any still undecided are
    // kept on the source's extraction record, where they are shown and
    // where they stop the reading from counting as covering the document,
    // so the next ingest of it reads and matches them again.
    const deferred: Array<{ claim: ExtractedClaim; kind: NodeKind }> = [];
    const undecided: UndecidedProposal[] = [];

    // Each claim's Matcher run starts only while this run still holds the
    // job, so a run the lane gave up on stops here instead of matching on
    // beside its successor.
    for (const claim of extracted) {
      await hold.checkpoint();
      const proposedKind = NODE_KIND_SET.has(claim.kind ?? "") ? (claim.kind as NodeKind) : "claim";
      const matchResult = await matchFor(claim, proposedKind);
      if (matchResult.outcome === "undecided") {
        deferred.push({ claim, kind: proposedKind });
        continue;
      }
      await recordProposal(claim, proposedKind, matchResult);
    }

    for (const { claim, kind } of deferred) {
      await hold.checkpoint();
      const matchResult = await matchFor(claim, kind);
      if (matchResult.outcome === "undecided") {
        undecided.push({
          verbatim_text: claim.verbatim_text,
          proposed_canonical_form: claim.proposed_canonical_form,
          kind,
          context: claim.context,
        });
        continue;
      }
      claimsDecidedOnRetry++;
      await recordProposal(claim, kind, matchResult);
    }

    // A document the Extractor could not read (#740) is recorded as such.
    // Unreadable, partial (#1394) or the wrong page: the cached text is dropped, so the next
    // ingest fetches the document afresh rather than re-reading the same
    // paywall. Injected instructions: the text is kept as the evidence, and
    // Audit is asked to look (the constitution assigns injected instructions
    // to Audit's watch).
    const problem = documentProblem as DocumentProblem | null;
    if (problem) {
      await handleDocumentProblem(source.id, message.url, problem);
    }
    // What kind of document it was, as the Extractor that read it whole
    // says: kept on the source, replacing a kind recorded by an agent that
    // only cited it. Losing it never loses the extraction.
    const kind = documentKind as SourceKind | null;
    if (!problem && kind) {
      await recordSourceKind(source.id, kind, { read: true }).catch((err) =>
        console.error(`[url-extraction] recording the source kind failed for ${source.id}:`, err)
      );
    }

    // Divide the document by its own structure and anchor the instances
    // just recorded to their passages (#507). Never fails the extraction.
    await segmentSourceOnce(source.id);

    // What this reading was for, on the source's record: the whole document,
    // or a focus. Never fails the extraction.
    await recordExtraction({
      sourceId: source.id,
      focus,
      grantId: message.grantId ?? null,
      jobId: message.jobId,
      claimsExtracted: extracted.length,
      claimsCreated,
      claimsMatched,
      undecided,
      documentProblem: problem,
      fetchedFrom,
    }).catch((err) =>
      console.error(
        "[url-extraction] extraction record failed:",
        err instanceof Error ? err.message : err
      )
    );

    await hold.checkpoint();
    await updateJob(message.jobId, {
      status: "completed",
      result: {
        claims_extracted: extracted.length,
        claims_created: claimsCreated,
        claims_matched: claimsMatched,
        // Proposals the Matcher decided only on its second run, and those it
        // never decided, which are kept on the source's extraction record
        // (#738).
        claims_decided_on_retry: claimsDecidedOnRetry,
        claims_undecided: undecided.length,
        // Curation requests from the Matcher's curator_review (#738).
        curation_requests: curationRequests,
        // Matched to a claim this source already carries an instance of.
        instances_already_recorded: instancesAlreadyRecorded,
        // Argument passages (#541): placed on an argument, or left on the
        // claim for its Steward.
        argument_passages_placed: argumentPassagesPlaced,
        argument_passages_unplaced: argumentPassagesUnplaced,
        ...(problem ? { document_problem: problem } : {}),
        ...(focus ? { focus } : {}),
      },
    });
    // Where the submission asked for what the reading brought in to be
    // assessed, its orders are placed now (source-follow-service.ts). A
    // failure leaves the nodes unassessed, as a reading alone does.
    await orderAssessmentsForSource(message.sourceId).catch((err) =>
      console.error(
        "[url-extraction] placing the submission's assessment orders failed:",
        err instanceof Error ? err.message : err
      )
    );
  } catch (err) {
    // A platform fault is recorded by handleUrlExtraction, by its public
    // class and with whether the platform retries the ingest. A run that
    // lost its hold records nothing: the job is another run's.
    if (!deploymentFaultOf(err) && !(err instanceof ExtractionAbandonedError)) {
      await updateJob(message.jobId, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }
}

/**
 * Curation requests for a node the Matcher minted on balance (#738), only
 * when it wrote a curator_review: a suspected duplicate (the same node, or
 * its negation) of a near-miss, carrying the review and its relationship
 * notes. One per near-miss the review names by id (#955); a review that
 * names none of its alternatives is about all of them, as before. A near-miss
 * the Matcher weighed but did not name is not raised, since the officers
 * would read it as suspected when the Matcher said nothing about it. Never
 * fails the extraction. Returns how many were recorded.
 */
export async function requestNearMissCuration(
  newClaimId: string,
  decision: Pick<MatchDecision, "curator_review" | "relationship_notes" | "alternative_matches">
): Promise<number> {
  const review = cleanNote(decision.curator_review);
  if (!review || decision.alternative_matches.length === 0) return 0;
  const notes = cleanNote(decision.relationship_notes);
  const concern = notes ? `${review}\n\nThe Matcher's notes on the near-misses: ${notes}` : review;
  const named = decision.alternative_matches.filter((id) => review.toLowerCase().includes(id.toLowerCase()));
  const suspects = named.length > 0 ? named : decision.alternative_matches;
  let recorded = 0;
  for (const other of suspects) {
    try {
      const result = await requestCuration({
        anchorClaimId: newClaimId,
        otherClaimId: other,
        source: "matcher",
        defect: "duplicate",
        concern,
      });
      if (result.ok && !result.repeat) recorded++;
    } catch (err) {
      console.error(
        "[url-extraction] curation request failed:",
        err instanceof Error ? err.message : err
      );
    }
  }
  return recorded;
}

/**
 * The figures a source states, for its instance (§II.7, #744): a stated value
 * on an instance of a quantity, a stated probability on an instance of a
 * claim. The Extractor gives the probability for the proposition as it
 * proposed it, in the direction the discourse poses it; when the Matcher
 * records this source as denying the node's form, the probability the
 * source gives the node's form is its complement.
 */
export function statedFigures(
  claim: Pick<ExtractedClaim, "stated_value" | "stated_probability">,
  nodeKind: NodeKind,
  stance: string
): { statedEstimate?: unknown; statedProbability?: number } {
  const out: { statedEstimate?: unknown; statedProbability?: number } = {};
  if (nodeKind === "quantity" && claim.stated_value) out.statedEstimate = claim.stated_value;
  const p = claim.stated_probability;
  if (nodeKind === "claim" && typeof p === "number" && p >= 0 && p <= 1) {
    out.statedProbability = stance === "denies" ? 1 - p : p;
  }
  return out;
}

/**
 * What follows from the Extractor's report that the document is not what it
 * should be (#740). Never fails the extraction.
 */
async function handleDocumentProblem(
  sourceId: string,
  url: string,
  problem: DocumentProblem
): Promise<void> {
  try {
    if (problem.kind === "injected_instructions") {
      await requestAudit({
        auditType: "anomaly_investigation",
        triggeredBy: "injected_source",
        dedupeKey: `injected-source:${sourceId}`,
        context:
          `The Extractor reported text addressed to the graph's agents rather than to ` +
          `the readers of source ${sourceId} (${url}). Its note: ${problem.note}\n\n` +
          `Check what the text tried to do, whether any agent acted on it, and ` +
          `whether claims or instances from this source need attention.`,
      });
    } else {
      await runAtSourceLabel(sourceId, () =>
        rawQuery(`UPDATE sources SET raw_content = NULL, content_hash = NULL WHERE id = $1`, [sourceId])
      );
    }
  } catch (err) {
    console.error(
      "[url-extraction] document problem handling failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/** A trimmed non-empty string, else undefined (the column stays NULL). */
function cleanNote(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Coerce an extractor unit-interval score to [0, 1], or undefined (→ DB default) if absent/invalid. */
function clampUnit(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(1, Math.max(0, n));
}

export async function fetchUrlContent(url: string): Promise<string> {
  return (await fetchDocument(url)).text;
}

/** Whether a reading of the source recorded fetching its text from one of `addresses`. */
async function readFromPaper(sourceId: string, addresses: string[]): Promise<boolean> {
  const [row] = await rawQuery<{ one: number }>(
    `SELECT 1 AS one FROM source_extractions WHERE source_id = $1 AND fetched_from = ANY($2::text[]) LIMIT 1`,
    [sourceId, addresses]
  );
  return row !== undefined;
}

/** A document's text and the address it was fetched from (fetchUrlContent). */
async function fetchDocument(url: string): Promise<{ text: string; from: string }> {
  // SSRF-guarded: ingest URLs come from user proposals, grant plans, and
  // the review agent's own web research — every hop must be public
  // (src/services/url-guard.ts). A refused URL fails the job like any
  // other unfetchable source. A document is read whole, so it is fetched
  // under the document cap, not the page-sized one (#1068), and one over it
  // fails the job with a reason the mandate's agents can act on.
  try {
    const fullText = await arxivFullTextFor(url);
    if (fullText) return await fetchFirstOf(fullText);
    return { text: await fetchPublicUrl(url, { maxBytes: DOCUMENT_MAX_DOWNLOAD_BYTES }), from: url };
  } catch (err) {
    if (err instanceof ResponseTooLargeError) throw new Error(tooLargeToIngest(err.url));
    throw err;
  }
}

/**
 * The paper's own text for an arXiv abstract address, abs or DOI (#1394): the abs page
 * holds only the abstract. Where a run is held to addresses it was given,
 * the abs address must be one, and the id must be one arXiv could have
 * issued; then the PDF and HTML addresses built from it are the same
 * paper's (given-addresses.ts, identifiers.ts). Null for any other address.
 */
async function arxivFullTextFor(url: string): Promise<string[] | null> {
  const addresses = arxivFullTextAddresses(url);
  if (!addresses) return null;
  if (await fetchRuleApplies()) {
    await addressForRun(url);
    const key = arxivAbstractKey(url) ?? "";
    if (parseArxivIdStrict(key) === null) return null;
  }
  return addresses;
}

/** The first of `urls` that serves a body, and which; a refusal at every one throws the first refusal. */
async function fetchFirstOf(urls: string[]): Promise<{ text: string; from: string }> {
  let refused: HttpStatusError | null = null;
  for (const at of urls) {
    try {
      const text = await fetchPublicUrl(at, {
        maxBytes: DOCUMENT_MAX_DOWNLOAD_BYTES,
        notFromTheRun: "the full text of an arXiv paper whose abs address the ingest was given, built here from its id",
      });
      return { text, from: at };
    } catch (err) {
      if (!(err instanceof HttpStatusError)) throw err;
      refused ??= err;
    }
  }
  throw refused!;
}

/**
 * Why an ingest failed, for its ledger row and the plan item that asked for
 * it (#1045): what a Grantmaker needs to decide whether to plan another URL
 * for the same text. The row is on the public ledger, so this is the
 * platform's own words, never a provider's or the database's text; a failure
 * this does not recognize says only that it was the platform's, and the
 * job's record keeps the error for maintainers.
 */
export function ingestFailureReason(err: unknown, url: string, readableChars: number | null = null): string {
  if (err instanceof HttpStatusError) {
    const { status } = err;
    if (status === 401 || status === 403 || status === 451) {
      return (
        `the site refused to serve ${url} (HTTP ${status}): it may block automated readers, sit behind a ` +
        `paywall or need a sign-in. An archived copy, or another publication of the same text, can be ingested instead.`
      );
    }
    if (status === 404 || status === 410) {
      return `${url} is not there (HTTP ${status}). An archived copy, or the text's new address, can be ingested instead.`;
    }
    if (status === 429 || status >= 500) {
      return (
        `the site did not serve ${url} when it was fetched (HTTP ${status}: rate-limited or unavailable). ` +
        `Planning it again later may succeed.`
      );
    }
    return `the site answered the fetch of ${url} with HTTP ${status}, so there was nothing to read.`;
  }
  if (err instanceof UnsafeUrlError) {
    return `${url} is not an address the platform fetches (${err.message}).`;
  }
  const message = err instanceof Error ? err.message : String(err);
  // Already the platform's words, naming the address it was refused at.
  if (message.includes(`over ${DOCUMENT_MAX_DOWNLOAD_MB} MB and was not ingested`)) return message;
  if (/prompt is too long|maximum context length|context window/i.test(message)) {
    const size = [
      readableChars ? `its text is ${readableChars.toLocaleString("en-US")} characters` : null,
      tokenLimitOf(message),
    ].filter(Boolean);
    return (
      `the document at ${url} is too long for the Extractor to read in one pass` +
      (size.length > 0 ? ` (${size.join("; ")})` : "") +
      `. Its parts, where they are published separately, can be ingested instead. A focus does not help: ` +
      `a focused ingest reads the whole document too.`
    );
  }
  return (
    `the extraction of ${url} failed on the platform's side, not because of anything about the source; ` +
    `the error is kept on the extraction job for the platform's maintainers. Planning it again may succeed.`
  );
}

/**
 * What a model's refusal of an over-long request says of its size, in the
 * platform's words: the two numbers and nothing else of the provider's text.
 * Null when it gives none.
 */
function tokenLimitOf(message: string): string | null {
  const over = /(\d[\d,]*) tokens? > (\d[\d,]*)/.exec(message);
  const limit = over?.[2] ?? /maximum context length (?:is|of) (\d[\d,]*)/i.exec(message)?.[1];
  if (!limit) return null;
  const n = (s: string) => Number(s.replace(/,/g, "")).toLocaleString("en-US");
  return over
    ? `the reading came to ${n(over[1]!)} tokens, and the model reads at most ${n(limit)}`
    : `the model reads at most ${n(limit)} tokens`;
}

/** Why an ingest of a document over the limit failed, and what to ingest instead. */
export function tooLargeToIngest(url: string): string {
  return (
    `${url} is over ${DOCUMENT_MAX_DOWNLOAD_MB} MB and was not ingested: a fetched document is held whole ` +
    `in the memory of the server every agent runs on, which no budget bounds. Ingest the same text in a ` +
    `smaller form instead: an HTML version, or its parts published separately (chapters, appendices).`
  );
}
