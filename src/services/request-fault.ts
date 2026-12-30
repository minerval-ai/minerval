/**
 * A request fault: every Steward pass is refused because the request the
 * platform sends is itself invalid (#1822).
 *
 * An HTTP 400 is read as the work's own fault (llm/errors.ts), which is right
 * for one node and wrong when every node meets it. From 16 to 18 December
 * 2026 each Steward request named two tools twice, the provider refused all
 * of them, and the nodes were tried three times each and parked one by one.
 *
 * One refusal cannot tell the two apart, so this reads the run log. It is a
 * fault of the platform when REQUEST_FAULT_NODES different nodes have met the
 * same refusal since the last Steward pass a provider served. One node,
 * however often it fails, is never enough, and one served call ends the
 * streak: nothing is remembered between failures, so nothing has to be
 * switched off when the fault is over.
 *
 * Refusals about what a node holds (its size, a content filter, a file that
 * cannot be read) are left out whatever their number: several large nodes in
 * a row are refused in the same words.
 *
 * The run log is the evidence, so with TRACE_LEVEL=off no request fault is
 * found and a refused node parks as before.
 */
import { rawQuery } from "../db/client.js";
import { LlmBudgetExceededError, LlmRefusalError, errorProvider, isTransientApiError } from "../llm/errors.js";

/** How many different nodes must meet one refusal, with no pass served between them. */
export const REQUEST_FAULT_NODES = 3;

const INVALID_REQUEST_STATUS = new Set([400, 404, 422]);

const ABOUT_THE_CONTENT =
  /too long|too large|too many (?:input )?tokens|context[ _](?:window|length|limit)|maximum context|content[ _-]?(?:filter|policy|management)|usage polic|flagged|safety|could not process|invalid (?:image|pdf)|image (?:exceeds|dimensions)/i;

/**
 * The refusal with what varies between two nodes' requests taken out: ids
 * and numbers. The status it opens with is kept. Used to compare refusals,
 * never shown.
 */
export function refusalSignature(text: string): string {
  const [, status = "", rest = ""] = /^\s*(\d{3}\b)?([\s\S]*)$/.exec(text.slice(0, 1500)) ?? [];
  return (
    status +
    rest
      .toLowerCase()
      .replace(/"?request_id"?\s*[:=]\s*"?[\w-]+"?/g, "")
      .replace(/\b(?:req|msg|toolu|gen)[_-][\w-]+/g, "#")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "#")
      .replace(/\d+/g, "#")
      .replace(/\s+/g, " ")
      .trim()
  ).slice(0, 300);
}

/** Whether a model provider refused the request as invalid, for a reason that is not about the node's content. */
export function isInvalidRequestError(err: unknown): boolean {
  if (err instanceof LlmRefusalError || err instanceof LlmBudgetExceededError) return false;
  // Only a provider's answer counts: the client's seam stamps those.
  if (!errorProvider(err) || isTransientApiError(err)) return false;
  const status = (err as { status?: unknown }).status;
  if (typeof status !== "number" || !INVALID_REQUEST_STATUS.has(status)) return false;
  return !ABOUT_THE_CONTENT.test(err instanceof Error ? err.message : String(err));
}

/** SQL: run `r` had a model call served. */
const SERVED = `EXISTS (SELECT 1 FROM llm_usage u WHERE u.run_id = r.id)`;

/** Whether a Steward pass that started after `since` was served. */
export async function stewardServedSince(since: Date): Promise<boolean> {
  const [row] = await rawQuery<{ id: string }>(
    `SELECT r.id FROM agent_runs r
      WHERE r.agent = 'steward' AND r.started_at > $1 AND ${SERVED} LIMIT 1`,
    [since]
  );
  return !!row;
}

/**
 * When the streak this failure belongs to began, if the failure is a request
 * fault; null when it is the node's own. `claimId` is the node whose pass
 * just failed. Its own run may not have been written to the log yet, so it is
 * counted from here and the other nodes from the log.
 *
 * What ends a streak is a pass that STARTED after the failures and was
 * served. A long pass begun before the fault can go on being served through
 * it, and says nothing about the requests made since.
 */
export async function requestFaultSince(err: unknown, claimId: string): Promise<Date | null> {
  if (!isInvalidRequestError(err)) return null;
  const signature = refusalSignature((err as Error).message);
  const failures = await rawQuery<{ claim_id: string; error: string; started_at: Date }>(
    `SELECT r.claim_id, r.error, MIN(r.started_at) AS started_at
       FROM agent_runs r
      WHERE r.agent = 'steward' AND r.outcome = 'error' AND r.error IS NOT NULL
        AND r.claim_id IS NOT NULL AND r.claim_id <> $1
        AND r.started_at > COALESCE(
              (SELECT r.started_at FROM agent_runs r
                WHERE r.agent = 'steward' AND ${SERVED}
                ORDER BY r.started_at DESC LIMIT 1), '-infinity')
      GROUP BY r.claim_id, r.error`,
    [claimId]
  );
  const same = failures.filter((f) => refusalSignature(f.error) === signature);
  if (new Set(same.map((f) => f.claim_id)).size + 1 < REQUEST_FAULT_NODES) return null;
  return new Date(Math.min(...same.map((f) => new Date(f.started_at).getTime())));
}
