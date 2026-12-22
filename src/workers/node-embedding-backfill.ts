/**
 * Node embedding backfill: gives a vector to every claim, tag, finding and
 * request written while the embedder was down (node-embedding-service.ts).
 *
 * Every minute it takes a bounded batch; a tick with nothing pending costs
 * four small reads. Idempotent through the row, so every task may run it.
 */
import { loadConfig } from "../config.js";
import { withSystemClearance } from "../db/clearance.js";
import { backfillMissingEmbeddings, type EmbeddingBackfillResult } from "../services/node-embedding-service.js";

/** How often it ticks. A fixed pace: what bounds the work is the batch size. */
const INTERVAL_MS = 60 * 1000;

/** One pass; exported separately so tests can drive it. */
export async function nodeEmbeddingBackfillTick(): Promise<EmbeddingBackfillResult> {
  const config = loadConfig();
  const perTick = config.nodeEmbeddingBackfillPerTick;
  // With no key there is no embedder, and nothing to wait for.
  if (perTick <= 0 || !config.openaiApiKey) return { pending: 0, embedded: 0, failed: 0 };
  return backfillMissingEmbeddings(perTick);
}

export function startNodeEmbeddingBackfill(options: {
  intervalMs?: number;
  logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
}): { stop: () => void } {
  if (loadConfig().nodeEmbeddingBackfillPerTick <= 0) {
    options.logger.info("Node embedding backfill disabled (NODE_EMBEDDING_BACKFILL_PER_TICK=0)");
    return { stop: () => {} };
  }
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const result = await withSystemClearance(
        "The backfill finds nodes, tags, findings and requests at every label that lack a vector and embeds each at its own label.",
        () => nodeEmbeddingBackfillTick()
      );
      if (result.pending > 0) {
        options.logger.info(
          `Node embedding backfill: ${result.embedded} embedded, ${result.failed} failed of ${result.pending} pending`
        );
      }
    } catch (err) {
      options.logger.error("Node embedding backfill error", err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? INTERVAL_MS);
  void tick();
  options.logger.info("Node embedding backfill started");
  return { stop: () => clearInterval(timer) };
}
