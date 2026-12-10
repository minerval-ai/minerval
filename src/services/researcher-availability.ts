/**
 * Whether this deployment can carry out the Researcher's work: a `request`
 * row (scoping or taking up a request) and a `research` row (research an
 * agent commissioned). Both are Researcher runs, and the engine picks them
 * only while `researcher.enabled` is on and the operator has not paused it
 * (src/workers/engine-executor.ts).
 *
 * A commission buys a run that starts at once (constitution §VI.3), so work
 * that cannot run is not sold (#1338):
 *
 * - off: nothing commissions it. The commission is refused with the reason
 *   and nothing is placed; no request row opens, so none is offered to an
 *   inbox; rows commissioned before it went off are closed with the reason
 *   and their money returned to whoever paid (sweepResearcherWork). When it
 *   is switched on again, the requests those rows served are opened afresh.
 * - paused: the operator's brake on runs in flight. A commission is placed
 *   and waits, held as work waiting on a platform fault is, and the payer is
 *   told so.
 */
import { loadConfig } from "../config.js";
import { rawQuery } from "../db/client.js";
import { readResearcherPaused } from "./research-run-service.js";

export type ResearcherState = "on" | "paused" | "off";

/** The kinds of ledger row only the Researcher carries out. */
export const RESEARCHER_KINDS: readonly string[] = ["request", "research"];

/**
 * Why a row was closed while the Researcher was off: the ledger's
 * closed_reason, and how the sweep finds the requests to reopen.
 */
export const RESEARCHER_OFF_REASON =
  "the Researcher, which carries out this work, is switched off in this deployment (researcher.enabled)";

export async function researcherState(): Promise<ResearcherState> {
  if (!loadConfig().researcherEnabled) return "off";
  // A flag that cannot be read is read as paused, as the executor reads it.
  return (await readResearcherPaused().catch(() => true)) ? "paused" : "on";
}

/** The refusal a payer reads when the Researcher is off. */
export function researcherOffMessage(kind: string): string {
  const what = kind === "research" ? "Research" : "Work on a request";
  return (
    `${what} cannot be commissioned here: the Researcher, which carries it out, is switched off in this deployment ` +
    `(researcher.enabled, an administrator's setting). Nothing was commissioned or charged.` +
    (kind === "research"
      ? " Do the work inline, or within your own run."
      : " The request stays open for anyone who can meet it, by contributing what it asks for.")
  );
}

/** The note a payer reads when the Researcher is paused: the commission is placed and waits. */
export const RESEARCHER_PAUSED_NOTE =
  "This work is placed but not starting yet: the operator has paused the Researcher, which carries it out. " +
  "It starts when the pause is lifted. Its budget stays held meanwhile and counts against a mandate's pace " +
  "from when it was placed, as any work not yet run does; cancelling the work returns it.";

/**
 * The reconcile sweep's part (action-service.ts reconcileActions). While
 * the Researcher is off, open Researcher rows are closed with the reason,
 * which returns their commissions (action-settlement.ts), and a research
 * run waiting on one is closed and its commissioner told. While it is on,
 * a request whose row was closed that way, and that has no live row now,
 * gets its next row and is offered to the General mandate's officers as a
 * fresh request is.
 */
export async function sweepResearcherWork(): Promise<{ closed: number; reopened: number }> {
  const state = await researcherState();
  if (state === "paused") return { closed: 0, reopened: 0 };
  if (state === "off") return { closed: await closeWhileOff(), reopened: 0 };
  return { closed: 0, reopened: await reopenRequests() };
}

async function closeWhileOff(): Promise<number> {
  const { cancelActionsWhere, cancelAction } = await import("./action-settlement.js");
  let closed = await cancelActionsWhere(
    `SELECT id, exclusion_group FROM actions WHERE kind = 'request' AND status = 'open'`,
    [],
    RESEARCHER_OFF_REASON
  );
  const research = await rawQuery<{ id: string; target_ref: string | null }>(
    `SELECT id, target_ref FROM actions WHERE kind = 'research' AND status = 'open'`
  );
  for (const row of research) {
    if (!(await cancelAction(row.id, RESEARCHER_OFF_REASON).catch(() => false))) continue;
    closed += 1;
    if (row.target_ref) await closeResearchRunOff(row.target_ref).catch(() => null);
  }
  return closed;
}

/** A research run that will not run: closed, and whoever is waiting on it told why. */
async function closeResearchRunOff(runId: string): Promise<void> {
  const { closeResearchRun } = await import("./research-run-service.js");
  const error = `It did not run: ${RESEARCHER_OFF_REASON}. Its commission was returned whole.`;
  const run = await closeResearchRun(runId, { status: "refused", report: null, spentMicroUsd: 0, error });
  if (!run) return;
  const [route] = await rawQuery<{ reply_to_session: string | null; deliver_to_node: string | null }>(
    `SELECT reply_to_session, deliver_to_node FROM research_runs WHERE id = $1`,
    [runId]
  );
  const { renderResearchReport } = await import("./research-commission-service.js");
  const { deliverReply } = await import("./session-service.js");
  await deliverReply({
    sessionId: route?.reply_to_session ?? null,
    kind: "research",
    ref: runId,
    text: renderResearchReport({ ...run, spent_micro_usd: 0, report: null, error }),
    fallback: route?.deliver_to_node
      ? { nodeId: route.deliver_to_node, trigger: "research_report", sender: { kind: "researcher", ref: runId } }
      : null,
  });
}

async function reopenRequests(): Promise<number> {
  // The request's latest row closed for the switch, and nothing live since.
  const rows = await rawQuery<{ request_id: string }>(
    `SELECT r.id::text AS request_id
       FROM requests r
      WHERE r.state NOT IN ('met', 'declined', 'withdrawn', 'moot')
        AND r.asked_of_face_id IS NULL
        AND (SELECT a.closed_reason FROM actions a
              WHERE a.kind = 'request' AND a.target_ref = r.id::text
              ORDER BY a.updated_at DESC LIMIT 1) = $1
        AND NOT EXISTS (SELECT 1 FROM actions a
                         WHERE a.kind = 'request' AND a.target_ref = r.id::text
                           AND a.status IN ('open', 'running'))`,
    [RESEARCHER_OFF_REASON]
  );
  if (rows.length === 0) return 0;
  const { ensureRequestActions } = await import("./action-service.js");
  const { fundRequestNow } = await import("./maintenance-funding.js");
  let reopened = 0;
  for (const { request_id } of rows) {
    const actionId = await ensureRequestActions(request_id).catch(() => null);
    if (!actionId) continue;
    reopened += 1;
    await fundRequestNow(actionId);
  }
  return reopened;
}
