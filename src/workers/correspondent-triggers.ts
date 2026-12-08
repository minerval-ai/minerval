/**
 * The Correspondents' graph_change trigger (#563): every quarter hour, queue
 * one wake on each correspondent whose scope has a material change after its
 * cursor and that has no such wake waiting (services/correspondent-service.ts,
 * graphChangeScanTick). A scan, not a judgment: it opens no ledger row and
 * decides nothing about what matters to the audience. The reconcile sweep
 * makes a woken correspondent due once its min_wake_hours have passed, and
 * the mandate's money decides whether it runs.
 *
 * Every hour it also copies readers' votes on the notes posted to Common
 * Notes onto their rows (docs/common-notes.md), where Common Notes is
 * configured and a note has been posted. A read, free, and kept on the
 * correspondent's record only.
 */
import { loadConfig } from "../config.js";
import { graphChangeScanTick } from "../services/correspondent-service.js";
import { withSystemClearance } from "../db/clearance.js";
import { rawQuery } from "../db/client.js";
import { commonNotesUnavailable, readCommonNotesVotes } from "../services/common-notes-service.js";

/** Scan ticks between two readings of Common Notes' votes: hourly at the default interval. */
const VOTES_EVERY_TICKS = 4;

async function readVotesIfPosted(): Promise<number> {
  if (commonNotesUnavailable()) return 0;
  const [any] = await rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM common_notes WHERE status = 'posted'`);
  if (!any || any.n === 0) return 0;
  return readCommonNotesVotes();
}

export function startCorrespondentTriggers(options: {
  intervalMs?: number;
  logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
}): { stop: () => void } {
  if (loadConfig().correspondentRunsEnabled === false) {
    options.logger.info("Correspondent triggers disabled (CORRESPONDENT_RUNS_ENABLED=false)");
    return { stop: () => {} };
  }
  const interval = options.intervalMs ?? 15 * 60_000;
  let busy = false;
  let ticks = 0;
  const tick = async () => {
    if (busy) return;
    busy = true;
    if (ticks++ % VOTES_EVERY_TICKS === 0) {
      await withSystemClearance("Readers' votes are copied onto every posted note, whatever its label.", () => readVotesIfPosted()).catch(
        (err) => options.logger.error("Common Notes votes error", err instanceof Error ? err.message : err)
      );
    }
    try {
      const r = await withSystemClearance(
        "The change scan checks every correspondent, whatever its label, and wakes each at its own.",
        () => graphChangeScanTick()
      );
      if (r.queued > 0) {
        options.logger.info(`Correspondent change scan: ${r.checked} checked, ${r.queued} woken`);
      }
    } catch (err) {
      options.logger.error("Correspondent change scan error", err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, interval);
  void tick();
  return { stop: () => clearInterval(timer) };
}
