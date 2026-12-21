/**
 * Eval sessions (docs/eval-sessions.md, #1183): Claude Code sessions,
 * commissioned like research, that design and run evals of Minerval.
 *
 * A session is commissioned work. Whoever commissions it, a person from their
 * owls or an agent from its own budget, writes the brief and pays the
 * budget in full; the session works to that budget, told up front and as it
 * goes, and what it does not spend goes back when it settles. It owns
 * nothing and reports back: a report, a branch with its code changes (which
 * a person merges), and its whole transcript.
 *
 * It runs on the ledger as an `eval_session` row (group `eval:<session id>`),
 * which the eval session worker (src/workers/eval-session-executor.ts)
 * takes, launching the session's container and relaying its model calls
 * through its gateway. This module is the record: commissioning, the
 * session's states, and how its outcome reads where it is delivered.
 */
import { rawQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import { currentLabel } from "../llm/usage-context.js";
import { providerForModel } from "../llm/providers/routing.js";
import { placeCommission, type CommissionPayer } from "./commission-service.js";
import { microUsdToOwls } from "./owl.js";
import { filesOf, reportFiles, reportSections, reportWithoutFileText } from "./session-report-text.js";
import { sessionLauncher, type ContainerSettings, type SessionLauncher } from "./session-launcher.js";

/** Where and how an eval session's container is started (session-launcher.ts), from the eval_sessions.* settings. */
export function evalContainerSettings(): ContainerSettings {
  const c = loadConfig();
  return {
    kind: "eval",
    noun: "Eval sessions",
    envPrefix: "EVAL",
    names: {
      egress: "EVAL_SESSION_EGRESS",
      gatewayUrl: "EVAL_GATEWAY_URL",
      ecsCluster: "EVAL_SESSION_ECS_CLUSTER",
      ecsTaskDefinition: "EVAL_SESSION_ECS_TASK_DEFINITION",
      ecsPublicIp: "EVAL_SESSION_ECS_PUBLIC_IP",
      dockerNetwork: "EVAL_SESSION_DOCKER_NETWORK",
    },
    doc: "docs/eval-sessions.md",
    launcher: c.evalSessionLauncher,
    ecs: {
      cluster: c.evalSessionEcsCluster,
      taskDefinition: c.evalSessionEcsTaskDefinition,
      subnets: c.evalSessionEcsSubnets,
      securityGroups: c.evalSessionEcsSecurityGroups,
      publicIp: c.evalSessionEcsPublicIp,
    },
    docker: { network: c.evalSessionDockerNetwork, memory: c.evalSessionDockerMemory, cpus: c.evalSessionDockerCpus },
  };
}

/** The launcher eval sessions are started with. */
export function evalLauncher(): SessionLauncher {
  return sessionLauncher(evalContainerSettings);
}

export const EVAL_GROUP = (sessionId: string) => `eval:${sessionId}`;

/** Where a session is in its life. */
export type EvalSessionStatus =
  | "queued"
  | "starting"
  | "running"
  | "completed"
  | "budget"
  | "failed"
  | "cancelling"
  | "cancelled"
  | "orphaned";

/** The states a session no longer leaves. */
export const EVAL_SESSION_CLOSED: readonly EvalSessionStatus[] = ["completed", "budget", "failed", "cancelled", "orphaned"];

export interface EvalSessionRow {
  id: string;
  action_id: string | null;
  run_id: string | null;
  job_id: string | null;
  requested_by: string;
  requested_by_user: string | null;
  requester_run_id: string | null;
  grant_id: string | null;
  claim_ids: string[];
  brief: string;
  commit_ref: string;
  model: string;
  data: EvalSessionData;
  run_logs: boolean;
  status: EvalSessionStatus;
  ceiling_micro_usd: number;
  spent_micro_usd: number;
  hosting_micro_usd: number;
  calls: number;
  launcher: string | null;
  task_ref: string | null;
  report: Record<string, unknown> | null;
  branch: string | null;
  head_sha: string | null;
  diff_stat: string | null;
  transcript_bytes: number | null;
  source_ids: string[];
  deliver_to_node: string | null;
  heartbeat_at: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  sensitivity_label: string;
}

/** Every column but the transcript, which is read on its own. */
const COLUMNS = `id, action_id, run_id, job_id, requested_by, requested_by_user, requester_run_id, grant_id,
  claim_ids, brief, commit_ref, model, data, run_logs, status, ceiling_micro_usd::float8 AS ceiling_micro_usd,
  spent_micro_usd::float8 AS spent_micro_usd, hosting_micro_usd::float8 AS hosting_micro_usd, calls,
  launcher, task_ref, report, branch, head_sha, diff_stat, transcript_bytes, source_ids, deliver_to_node,
  heartbeat_at, created_at, started_at, finished_at, error, sensitivity_label`;

/**
 * What a session's copy of Minerval starts from (services/eval-data.ts):
 * "graph", the deployment's own graph at the session's label with personal
 * data left out, or "fixtures", the committed corpus clusters.
 */
export const EVAL_SESSION_DATA = ["graph", "fixtures"] as const;
export type EvalSessionData = (typeof EVAL_SESSION_DATA)[number];

/** The shortest brief worth launching a container for: a question, its context, what a good answer is. */
export const MIN_BRIEF_CHARS = 80;

export type EvalCommissionResult =
  | { ok: true; sessionId: string; actionId: string }
  | { ok: false; message: string };

/**
 * Commission a session: validate, record it, open its ledger row and place
 * the budget on it. Nothing is launched here; the worker takes the row.
 */
export async function commissionEvalSession(input: {
  payer: CommissionPayer;
  brief: string;
  budgetMicroUsd: number;
  /** A Claude model; the deployment's EVAL_SESSION_MODEL when absent. */
  model?: string | null;
  /** The commit the checkout starts from; the repository's default branch when absent. */
  commitRef?: string | null;
  /** Claims about Minerval the session bears on: its report is submitted as a source on each. */
  claimIds?: string[];
  /** What the copy starts from; "graph" when absent. */
  data?: EvalSessionData | null;
  /** Whether the run log's steps are copied too (with "graph"). */
  runLogs?: boolean | null;
  /** 'person', or the role of the agent paying. */
  requestedBy: string;
  requestedByUser?: string | null;
  requesterRunId?: string | null;
  grantId?: string | null;
  /** For an agent's commission: the node whose inbox gets the report. */
  deliverToNode?: string | null;
}): Promise<EvalCommissionResult> {
  const config = loadConfig();
  if (!config.evalSessionsEnabled) {
    return {
      ok: false,
      message:
        "Eval sessions are not switched on in this deployment (EVAL_SESSIONS_ENABLED), so nothing would run one. " +
        "Nothing was commissioned.",
    };
  }
  const brief = input.brief.trim();
  if (brief.length < MIN_BRIEF_CHARS) {
    return {
      ok: false,
      message:
        `A brief is the session's whole task: what to measure about Minerval and why, the context, and what ` +
        `a good answer looks like (at least ${MIN_BRIEF_CHARS} characters).`,
    };
  }
  const budget = Math.round(input.budgetMicroUsd);
  if (!(budget > 0)) return { ok: false, message: "An eval session needs a budget above zero." };
  const model = (input.model ?? "").trim() || config.evalSessionModel;
  let provider: string;
  try {
    provider = providerForModel(model);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (provider !== "anthropic") {
    return {
      ok: false,
      message: `A session is a Claude Code session, so it runs on a Claude model; "${model}" is served by ${provider}. The copy of Minerval it runs can use the deployment's other providers.`,
    };
  }
  const commitRef = (input.commitRef ?? "").trim() || "HEAD";
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(commitRef)) {
    return { ok: false, message: "commit must be a commit sha, a branch or a tag." };
  }
  const data = input.data ?? "graph";
  if (!EVAL_SESSION_DATA.includes(data)) {
    return { ok: false, message: `data must be "graph" (the deployment's own, at the session's label) or "fixtures" (the corpus clusters).` };
  }
  const runLogs = input.runLogs === true;
  if (runLogs && data !== "graph") return { ok: false, message: `run_logs copies the deployment's run log, so it goes with data "graph".` };
  const claimIds = [...new Set((input.claimIds ?? []).map((c) => c.trim()).filter(Boolean))];
  if (claimIds.length > 0) {
    const found = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = ANY($1::uuid[])`, [claimIds]).catch(
      () => [] as { id: string }[]
    );
    const missing = claimIds.filter((c) => !found.some((f) => f.id === c));
    if (missing.length > 0) return { ok: false, message: `No claim ${missing.join(", ")} exists here.` };
  }

  const [session] = await rawQuery<{ id: string }>(
    `INSERT INTO eval_sessions (requested_by, requested_by_user, requester_run_id, grant_id, claim_ids, brief,
                                commit_ref, model, ceiling_micro_usd, deliver_to_node, sensitivity_label, data, run_logs)
     VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      input.requestedBy,
      input.requestedByUser ?? null,
      input.requesterRunId ?? null,
      input.grantId ?? null,
      claimIds,
      brief,
      commitRef,
      model,
      budget,
      input.deliverToNode ?? null,
      currentLabel(),
      data,
      runLogs,
    ]
  );
  const sessionId = session!.id;
  const [action] = await rawQuery<{ id: string }>(
    `INSERT INTO actions (kind, exclusion_group, variant, claim_id, target_ref, label, cost_est_micro_usd, sensitivity_label)
     VALUES ('eval_session', $1, 'standard', NULL, $2, $3, $4, $5)
     RETURNING id`,
    [EVAL_GROUP(sessionId), sessionId, `Eval session: ${brief.slice(0, 100)}`, budget, currentLabel()]
  );
  const placed = await placeCommission({
    group: EVAL_GROUP(sessionId),
    actionId: action!.id,
    claimId: null,
    payer: input.payer,
    budget,
    commissionedBy: input.requestedBy,
    brief,
    reason: null,
  });
  if (!placed.ok) {
    const { cancelAction } = await import("./action-settlement.js");
    await cancelAction(action!.id, "the commission was refused, so the eval session did not start");
    await rawQuery(
      `UPDATE eval_sessions SET status = 'cancelled', error = $2, finished_at = now() WHERE id = $1`,
      [sessionId, placed.message]
    ).catch(() => null);
    return { ok: false, message: placed.message };
  }
  await rawQuery(`UPDATE eval_sessions SET action_id = $2 WHERE id = $1`, [sessionId, action!.id]);
  return { ok: true, sessionId, actionId: action!.id };
}

export async function getEvalSession(id: string): Promise<EvalSessionRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await rawQuery<EvalSessionRow>(`SELECT ${COLUMNS} FROM eval_sessions WHERE id = $1`, [id]);
  return row ?? null;
}

/** Sessions, newest first; one person's when `userId` is given. */
export async function listEvalSessions(opts: { userId?: string | null; status?: string | null; limit?: number } = {}): Promise<EvalSessionRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.userId) {
    params.push(opts.userId);
    where.push(`requested_by_user = $${params.length}`);
  }
  if (opts.status) {
    params.push(opts.status);
    where.push(`status = $${params.length}`);
  }
  params.push(Math.min(Math.max(opts.limit ?? 50, 1), 200));
  return rawQuery<EvalSessionRow>(
    `SELECT ${COLUMNS} FROM eval_sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC LIMIT $${params.length}`,
    params
  );
}

/** The session's transcript, gzipped JSONL, or null when none came back. */
export async function getEvalTranscript(id: string): Promise<Buffer | null> {
  const [row] = await rawQuery<{ transcript_gz: Buffer | null }>(
    `SELECT transcript_gz FROM eval_sessions WHERE id = $1`,
    [id]
  );
  return row?.transcript_gz ?? null;
}

/**
 * Stop a session. One still queued is cancelled with its ledger row, and
 * its whole budget goes back; one running is marked `cancelling`, which the
 * worker sees within a minute, stopping the container and settling what was
 * spent.
 */
export async function cancelEvalSession(id: string, reason: string): Promise<{ ok: boolean; status: string; message: string }> {
  const session = await getEvalSession(id);
  if (!session) return { ok: false, status: "missing", message: `No eval session ${id}.` };
  if (EVAL_SESSION_CLOSED.includes(session.status)) {
    return { ok: false, status: session.status, message: `Eval session ${id} has already closed (${session.status}).` };
  }
  if (session.status === "queued") {
    const [took] = await rawQuery<{ id: string }>(
      `UPDATE eval_sessions SET status = 'cancelled', finished_at = now(), error = $2
        WHERE id = $1 AND status = 'queued' RETURNING id`,
      [id, reason]
    );
    if (took) {
      if (session.action_id) {
        const { cancelAction } = await import("./action-settlement.js");
        await cancelAction(session.action_id, `the eval session was cancelled: ${reason}`).catch(() => null);
      }
      return { ok: true, status: "cancelled", message: `Eval session ${id} was cancelled before it started; its budget goes back.` };
    }
  }
  await rawQuery(
    `UPDATE eval_sessions SET status = 'cancelling', error = $2 WHERE id = $1 AND status IN ('queued', 'starting', 'running')`,
    [id, reason]
  );
  return {
    ok: true,
    status: "cancelling",
    message: `Eval session ${id} will be stopped within a minute; what it spent is settled and the rest goes back.`,
  };
}

/** Whether `userId` may read or stop `session`: whoever commissioned it, or a mandate's funder for its mandate's. */
export async function mayHandleEvalSession(session: EvalSessionRow, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  if (session.requested_by_user === userId) return true;
  if (session.grant_id) {
    const [grant] = await rawQuery<{ funder_user_id: string }>(`SELECT funder_user_id FROM grants WHERE id = $1`, [session.grant_id]);
    if (grant?.funder_user_id === userId) return true;
  }
  return false;
}

/** A session as the API and MCP show it: money in owls, the transcript as its size. */
export function evalSessionView(s: EvalSessionRow): Record<string, unknown> {
  return {
    id: s.id,
    status: s.status,
    brief: s.brief,
    model: s.model,
    commit: s.commit_ref,
    data: s.data,
    run_logs: s.run_logs,
    claim_ids: s.claim_ids,
    requested_by: s.requested_by,
    grant_id: s.grant_id,
    budget_owls: microUsdToOwls(s.ceiling_micro_usd),
    spent_owls: microUsdToOwls(s.spent_micro_usd),
    hosting_owls: microUsdToOwls(s.hosting_micro_usd),
    model_calls: s.calls,
    run_id: s.run_id,
    // The files filed with the report are in its text (the report address), not repeated here.
    report: reportWithoutFileText(s.report),
    branch: s.branch,
    head_sha: s.head_sha,
    diff_stat: s.diff_stat,
    transcript_bytes: s.transcript_bytes,
    source_ids: s.source_ids,
    created_at: s.created_at,
    started_at: s.started_at,
    finished_at: s.finished_at,
    // When the worker serving it last stamped its row: every 30 seconds while the session is open.
    last_seen_at: s.heartbeat_at,
    error: s.error,
    label: s.sensitivity_label,
  };
}

/**
 * How a closed session's report reads: filed as a source on the claims it
 * bears on and served at its report address (`files`: the files its
 * findings rest on filed whole), and delivered to an agent's or a mandate's
 * inbox (their names only). A markdown document, outcome first, each field
 * of the report under its own heading (session-report-text.ts).
 */
export function renderEvalReport(s: EvalSessionRow, opts: { files?: boolean } = {}): string {
  const owls = (m: number) => Math.round(microUsdToOwls(m) * 100) / 100;
  const r = s.report;
  const body = r
    ? reportSections(r, [
        ["outcome", "Outcome"],
        ["findings", "Findings"],
        ["eval_design", "How it was measured"],
        ["scorecards", "Scores"],
        ["open_questions", "What remains open"],
        ["changes", "What the commits change"],
      ])
    : s.error
      ? `## Outcome\n\nIt did not report: ${s.error}`
      : "## Outcome\n\nIt did not report; its transcript is what there is.";
  const files = reportFiles(filesOf(r), opts.files ?? true, `the session's checkout${s.head_sha ? ` at ${s.head_sha.slice(0, 12)}` : ""}`);
  const about = [
    `Eval session ${s.id} ended ${s.status}, having spent ${owls(s.spent_micro_usd)} of its ` +
      `${owls(s.ceiling_micro_usd)} owls (${owls(s.hosting_micro_usd)} of it the container's hours). It was run by ` +
      `${s.model}, commissioned by ${s.requested_by === "person" ? "a person" : `the ${s.requested_by}`}.`,
    s.branch
      ? `Its code changes are on branch ${s.branch}${s.head_sha ? ` (${s.head_sha.slice(0, 12)})` : ""}, for a person to review and merge.`
      : "",
    s.source_ids.length ? `The report was submitted as source ${s.source_ids.join(", ")} on the claims it bears on.` : "",
    `The report is the session's account and is evidence to weigh, not a verified result: its transcript and its ` +
      `run (${s.run_id ?? "none"}) are the record of what it did.`,
  ].filter(Boolean);
  return [body, files, `## About this session\n\n${about.join("\n\n")}`].filter(Boolean).join("\n\n");
}
