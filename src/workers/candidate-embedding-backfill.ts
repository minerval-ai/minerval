/**
 * Candidate embedding backfill (#1330): gives every account and mandate a
 * request may be matched with the vector search_candidates reads
 * (request-matching-service.ts, "Candidate embeddings").
 *
 * A row lacks one when it is new, when what it is made from changed (a
 * note written, a mandate's terms amended, a contribution of the account's
 * accepted: the triggers of migration 0239 clear it), or when the embedder
 * was down when it last changed. Every tick embeds a bounded batch, oldest
 * first; a tick with nothing pending costs one read.
 *
 * Idempotent through the row: two API tasks ticking at once at worst embed
 * a row twice, from the same text.
 */
import { loadConfig } from "../config.js";
import { backfillCandidateEmbeddings } from "../services/request-matching-service.js";
import { withSystemClearance } from "../db/clearance.js";

/** How often it ticks. A fixed pace: what bounds the work is the batch size. */
const INTERVAL_MS = 5 * 60 * 1000;

/** One pass; exported separately so tests can drive it. */
export async function candidateEmbeddingBackfillTick(): Promise<{ pending: number; embedded: number; failed: number }> {
  const perTick = loadConfig().candidateEmbeddingBackfillPerTick;
  if (perTick <= 0) return { pending: 0, embedded: 0, failed: 0 };
  return backfillCandidateEmbeddings(perTick);
}

export function startCandidateEmbeddingBackfill(options: {
  intervalMs?: number;
  logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
}): { stop: () => void } {
  if (loadConfig().candidateEmbeddingBackfillPerTick <= 0) {
    options.logger.info("Candidate embedding backfill disabled (CANDIDATE_EMBEDDING_BACKFILL_PER_TICK=0)");
    return { stop: () => {} };
  }
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const result = await withSystemClearance(
        "The backfill gives a vector to the accounts and mandates of every label that lack one. It writes into the candidate's own row.",
        () => candidateEmbeddingBackfillTick()
      );
      if (result.pending > 0) {
        options.logger.info(
          `Candidate embedding backfill: ${result.embedded} embedded, ${result.failed} failed of ${result.pending} pending`
        );
      }
    } catch (err) {
      options.logger.error("Candidate embedding backfill error", err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? INTERVAL_MS);
  void tick();
  options.logger.info("Candidate embedding backfill started");
  return { stop: () => clearInterval(timer) };
}
