/**
 * When a heartbeat changes, the next run moves with it: the new interval
 * counted from the last run (from now, for one that has not run), so an
 * agent told to run every 8 hours does not wait out the old interval
 * (2026-12-11: a correspondent moved from 84 hours to 8 kept its next run
 * three days out). A heartbeat of 0 wakes only on events.
 */
export function nextDueAfterHeartbeat(heartbeatHours: number, lastRunAt: Date | string | null, now = new Date()): Date | "infinity" {
  if (!(heartbeatHours > 0)) return "infinity";
  const from = lastRunAt ? new Date(lastRunAt) : now;
  return new Date(from.getTime() + heartbeatHours * 3_600_000);
}
