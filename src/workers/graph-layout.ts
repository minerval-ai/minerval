/**
 * The map's layout worker (docs/graph-view.md): lays the graph out once,
 * when it has never been, and places each node that has arrived since,
 * among its nearest placed neighbours. The work is serialized in the
 * database (graph-layout-service.ts) and a place is written once, so every
 * task may run it.
 */
import { graphLayoutTick } from "../services/graph-layout-service.js";

export function startGraphLayout(options: {
  intervalMs?: number;
  logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
}): { stop: () => void } {
  const interval = options.intervalMs ?? 10 * 60_000;
  let busy = false;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const { laidOut, placed } = await graphLayoutTick();
      if (laidOut > 0) options.logger.info(`Graph layout: laid out ${laidOut} nodes`);
      if (placed > 0) options.logger.info(`Graph layout: placed ${placed} new nodes`);
    } catch (err) {
      options.logger.error("Graph layout tick failed:", err);
    } finally {
      busy = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), interval);
  return { stop: () => clearInterval(timer) };
}
