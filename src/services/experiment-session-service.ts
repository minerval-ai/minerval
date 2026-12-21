/**
 * Experiment sessions (docs/experiment-sessions.md, #1351): Claude Code
 * sessions, commissioned like research, that design and run experiments on
 * models, with Inspect and its evals or with code of their own.
 *
 * A session is commissioned work, as an eval session is, and runs on the same
 * container session harness (src/workers/session-harness.ts); it is not an
 * eval session and needs nothing of Minerval's code: no checkout, no copy of
 * the deployment. Whoever commissions it, a person from their owls or an
 * agent from its own budget, writes the brief and pays the budget in full;
 * the session works to that budget, told up front and as it goes, and what
 * it does not spend goes back when it settles. Its model calls, its own and
 * those to the models under test, are relayed through the worker's gateway,
 * metered on the budget and logged on its run. No call to a model under
 * test is relayed until the session has pre-registered what it will run and
 * how it will judge the result (constitution §IV.1); amendments are
 * recorded with their reasons, in order, before the calls they cover.
 *
 * It runs on the ledger as an `experiment_session` row (group
 * `experiment:<session id>`), which the experiment session worker
 * (src/workers/experiment-session-executor.ts) takes. This module is the
 * record: commissioning, the session's states, and how its outcome reads
 * where it is delivered.
 */
import { rawQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import { currentLabel } from "../llm/usage-context.js";
import { providerForModel } from "../llm/providers/routing.js";
import { placeCommission, type CommissionPayer } from "./commission-service.js";
import { microUsdToOwls } from "./owl.js";
import { demoteHeadings, filesOf, reportFiles, reportSections, reportWithoutFileText } from "./session-report-text.js";
import { sessionLauncher, type ContainerSettings, type SessionLauncher } from "./session-launcher.js";
import { SESSION_CLOSED, type SessionStatus } from "../workers/session-harness.js";

/** Where and how an experiment session's container is started, from the experiment_sessions.* settings. */
export function experimentContainerSettings(): ContainerSettings {
  const c = loadConfig();
  return {
    kind: "experiment",
    noun: "Experiment sessions",
    envPrefix: "EXPERIMENT",
    names: {
      egress: "EXPERIMENT_SESSION_EGRESS",
      gatewayUrl: "EXPERIMENT_GATEWAY_URL",
      ecsCluster: "EXPERIMENT_SESSION_ECS_CLUSTER",
      ecsTaskDefinition: "EXPERIMENT_SESSION_ECS_TASK_DEFINITION",
      ecsPublicIp: "EXPERIMENT_SESSION_ECS_PUBLIC_IP",
      dockerNetwork: "EXPERIMENT_SESSION_DOCKER_NETWORK",
    },
    doc: "docs/experiment-sessions.md",
    launcher: c.experimentSessionLauncher,
    ecs: {
      cluster: c.experimentSessionEcsCluster,
      taskDefinition: c.experimentSessionEcsTaskDefinition,
      subnets: c.experimentSessionEcsSubnets,
      securityGroups: c.experimentSessionEcsSecurityGroups,
      publicIp: c.experimentSessionEcsPublicIp,
    },
    docker: {
      network: c.experimentSessionDockerNetwork,
      memory: c.experimentSessionDockerMemory,
      cpus: c.experimentSessionDockerCpus,
    },
  };
}

/** The launcher experiment sessions are started with. */
export function experimentLauncher(): SessionLauncher {
  return sessionLauncher(experimentContainerSettings);
}

export const EXPERIMENT_GROUP = (sessionId: string) => `experiment:${sessionId}`;

/** One pre-registration, as the gateway recorded it. */
export interface Preregistration {
  /** 1 for the first, then each amendment in order. */
  n: number;
  /** sha256 of the plan's text, hex. */
  sha256: string;
  at: string;
  plan: string;
  /** For an amendment: why the plan changed. Null for the first. */
  amends: string | null;
  /** How many calls to models under test had been relayed when it was recorded. */
  calls_before: number;
}

export interface ExperimentSessionRow {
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
  model: string;
  status: SessionStatus;
  ceiling_micro_usd: number;
  spent_micro_usd: number;
  hosting_micro_usd: number;
  calls: number;
  launcher: string | null;
  task_ref: string | null;
  preregistrations: Preregistration[];
  models_under_test: Record<string, { calls: number; served: string[] }>;
  report: Record<string, unknown> | null;
  /** The branch of EXPERIMENT_SESSION_REPO its history was pushed to, and its head. */
  branch: string | null;
  head_sha: string | null;
  /** A session from before branches: the size of the workspace tarball kept on its row. */
  workspace_bytes: number | null;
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

/** Every column but the workspace and the transcript, which are read on their own. */
const COLUMNS = `id, action_id, run_id, job_id, requested_by, requested_by_user, requester_run_id, grant_id,
  claim_ids, brief, model, status, ceiling_micro_usd::float8 AS ceiling_micro_usd,
  spent_micro_usd::float8 AS spent_micro_usd, hosting_micro_usd::float8 AS hosting_micro_usd, calls,
  launcher, task_ref, preregistrations, models_under_test, report, branch, head_sha, workspace_bytes, transcript_bytes,
  source_ids, deliver_to_node, heartbeat_at, created_at, started_at, finished_at, error, sensitivity_label`;

/** The shortest brief worth launching a container for: a question, its context, what a good answer is. */
export const MIN_BRIEF_CHARS = 80;

export type ExperimentCommissionResult =
  | { ok: true; sessionId: string; actionId: string }
  | { ok: false; message: string };

/**
 * Commission a session: validate, record it, open its ledger row and place
 * the budget on it. Nothing is launched here; the worker takes the row.
 */
export async function commissionExperimentSession(input: {
  payer: CommissionPayer;
  brief: string;
  budgetMicroUsd: number;
  /** The Claude model the session runs on; the deployment's EXPERIMENT_SESSION_MODEL when absent. */
  model?: string | null;
  /** Claims the experiment bears on: its report is submitted as a source on each. */
  claimIds?: string[];
  /** 'person', or the role of the agent paying. */
  requestedBy: string;
  requestedByUser?: string | null;
  requesterRunId?: string | null;
  grantId?: string | null;
  /** For an agent's commission: the node whose inbox gets the report. */
  deliverToNode?: string | null;
}): Promise<ExperimentCommissionResult> {
  const config = loadConfig();
  if (!config.experimentSessionsEnabled) {
    return {
      ok: false,
      message:
        "Experiment sessions are not switched on in this deployment (EXPERIMENT_SESSIONS_ENABLED), so nothing would run one. " +
        "Nothing was commissioned.",
    };
  }
  const brief = input.brief.trim();
  if (brief.length < MIN_BRIEF_CHARS) {
    return {
      ok: false,
      message:
        `A brief is the session's whole task: what to find out about which models and why, the context, and what ` +
        `a good answer looks like (at least ${MIN_BRIEF_CHARS} characters).`,
    };
  }
  const budget = Math.round(input.budgetMicroUsd);
  if (!(budget > 0)) return { ok: false, message: "An experiment session needs a budget above zero." };
  const model = (input.model ?? "").trim() || config.experimentSessionModel;
  let provider: string;
  try {
    provider = providerForModel(model);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  if (provider !== "anthropic") {
    return {
      ok: false,
      message:
        `A session is a Claude Code session, so it runs on a Claude model; "${model}" is served by ${provider}. ` +
        `The models it experiments on can be any the deployment's providers serve: name them in the brief.`,
    };
  }
  const claimIds = [...new Set((input.claimIds ?? []).map((c) => c.trim()).filter(Boolean))];
  if (claimIds.length > 0) {
    const found = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = ANY($1::uuid[])`, [claimIds]).catch(
      () => [] as { id: string }[]
    );
    const missing = claimIds.filter((c) => !found.some((f) => f.id === c));
    if (missing.length > 0) return { ok: false, message: `No claim ${missing.join(", ")} exists here.` };
  }

  const [session] = await rawQuery<{ id: string }>(
    `INSERT INTO experiment_sessions (requested_by, requested_by_user, requester_run_id, grant_id, claim_ids, brief,
                                      model, ceiling_micro_usd, deliver_to_node, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      input.requestedBy,
      input.requestedByUser ?? null,
      input.requesterRunId ?? null,
      input.grantId ?? null,
      claimIds,
      brief,
      model,
      budget,
      input.deliverToNode ?? null,
      currentLabel(),
    ]
  );
  const sessionId = session!.id;
  const [action] = await rawQuery<{ id: string }>(
    `INSERT INTO actions (kind, exclusion_group, variant, claim_id, target_ref, label, cost_est_micro_usd, sensitivity_label)
     VALUES ('experiment_session', $1, 'standard', NULL, $2, $3, $4, $5)
     RETURNING id`,
    [EXPERIMENT_GROUP(sessionId), sessionId, `Experiment session: ${brief.slice(0, 100)}`, budget, currentLabel()]
  );
  const placed = await placeCommission({
    group: EXPERIMENT_GROUP(sessionId),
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
    await cancelAction(action!.id, "the commission was refused, so the experiment session did not start");
    await rawQuery(
      `UPDATE experiment_sessions SET status = 'cancelled', error = $2, finished_at = now() WHERE id = $1`,
      [sessionId, placed.message]
    ).catch(() => null);
    return { ok: false, message: placed.message };
  }
  await rawQuery(`UPDATE experiment_sessions SET action_id = $2 WHERE id = $1`, [sessionId, action!.id]);
  return { ok: true, sessionId, actionId: action!.id };
}

export async function getExperimentSession(id: string): Promise<ExperimentSessionRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await rawQuery<ExperimentSessionRow>(`SELECT ${COLUMNS} FROM experiment_sessions WHERE id = $1`, [id]);
  return row ?? null;
}

/** Sessions, newest first; one person's when `userId` is given. */
export async function listExperimentSessions(
  opts: { userId?: string | null; status?: string | null; limit?: number } = {}
): Promise<ExperimentSessionRow[]> {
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
  return rawQuery<ExperimentSessionRow>(
    `SELECT ${COLUMNS} FROM experiment_sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC LIMIT $${params.length}`,
    params
  );
}

/** One of the session's stored archives, gzipped, or null when none came back. */
export async function getExperimentArchive(id: string, which: "transcript" | "workspace"): Promise<Buffer | null> {
  const column = which === "transcript" ? "transcript_gz" : "workspace_gz";
  const [row] = await rawQuery<{ archive: Buffer | null }>(`SELECT ${column} AS archive FROM experiment_sessions WHERE id = $1`, [id]);
  return row?.archive ?? null;
}

/**
 * Stop a session. One still queued is cancelled with its ledger row, and
 * its whole budget goes back; one running is marked `cancelling`, which the
 * worker sees within a minute, stopping the container and settling what was
 * spent.
 */
export async function cancelExperimentSession(id: string, reason: string): Promise<{ ok: boolean; status: string; message: string }> {
  const session = await getExperimentSession(id);
  if (!session) return { ok: false, status: "missing", message: `No experiment session ${id}.` };
  if (SESSION_CLOSED.includes(session.status)) {
    return { ok: false, status: session.status, message: `Experiment session ${id} has already closed (${session.status}).` };
  }
  if (session.status === "queued") {
    const [took] = await rawQuery<{ id: string }>(
      `UPDATE experiment_sessions SET status = 'cancelled', finished_at = now(), error = $2
        WHERE id = $1 AND status = 'queued' RETURNING id`,
      [id, reason]
    );
    if (took) {
      if (session.action_id) {
        const { cancelAction } = await import("./action-settlement.js");
        await cancelAction(session.action_id, `the experiment session was cancelled: ${reason}`).catch(() => null);
      }
      return { ok: true, status: "cancelled", message: `Experiment session ${id} was cancelled before it started; its budget goes back.` };
    }
  }
  await rawQuery(
    `UPDATE experiment_sessions SET status = 'cancelling', error = $2 WHERE id = $1 AND status IN ('queued', 'starting', 'running')`,
    [id, reason]
  );
  return {
    ok: true,
    status: "cancelling",
    message: `Experiment session ${id} will be stopped within a minute; what it spent is settled and the rest goes back.`,
  };
}

/** Whether `userId` may read or stop `session`: whoever commissioned it, or a mandate's funder for its mandate's. */
export async function mayHandleExperimentSession(session: ExperimentSessionRow, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  if (session.requested_by_user === userId) return true;
  if (session.grant_id) {
    const [grant] = await rawQuery<{ funder_user_id: string }>(`SELECT funder_user_id FROM grants WHERE id = $1`, [session.grant_id]);
    if (grant?.funder_user_id === userId) return true;
  }
  return false;
}

/** A session as the API and MCP show it: money in owls, the archives as their sizes. */
export function experimentSessionView(s: ExperimentSessionRow): Record<string, unknown> {
  return {
    id: s.id,
    status: s.status,
    brief: s.brief,
    model: s.model,
    claim_ids: s.claim_ids,
    requested_by: s.requested_by,
    grant_id: s.grant_id,
    budget_owls: microUsdToOwls(s.ceiling_micro_usd),
    spent_owls: microUsdToOwls(s.spent_micro_usd),
    hosting_owls: microUsdToOwls(s.hosting_micro_usd),
    model_calls: s.calls,
    run_id: s.run_id,
    preregistrations: s.preregistrations,
    models_under_test: s.models_under_test,
    // The files filed with the report are in its text (the report address), not repeated here.
    report: reportWithoutFileText(s.report),
    branch: s.branch,
    head_sha: s.head_sha,
    workspace_bytes: s.workspace_bytes,
    transcript_bytes: s.transcript_bytes,
    source_ids: s.source_ids,
    created_at: s.created_at,
    started_at: s.started_at,
    finished_at: s.finished_at,
    error: s.error,
    label: s.sensitivity_label,
  };
}

/** The pre-registration record as a reader of the report checks it: each plan's hash, when, and why it changed. */
function renderPreregistrations(s: ExperimentSessionRow): string {
  if (s.preregistrations.length === 0) {
    return "It did not pre-register, so it called no model under test.";
  }
  const lines = s.preregistrations.map(
    (p) =>
      `${p.n === 1 ? "Pre-registered" : `Amendment ${p.n - 1}`} at ${p.at}, after ${p.calls_before} call(s) to models under test, ` +
      `sha256 ${p.sha256}${p.amends ? `, because: ${p.amends}` : ""}`
  );
  const tested = Object.entries(s.models_under_test)
    .map(([m, u]) => `${m} (${u.calls} call(s)${u.served.length && u.served.join() !== m ? `, served by ${u.served.join(", ")}` : ""})`)
    .join("; ");
  return `${lines.join("\n")}${tested ? `\nModels under test: ${tested}.` : ""}`;
}

/**
 * How a closed session's report reads: filed as a source on the claims it
 * bears on and served at its report address (`files`: the files its
 * findings rest on filed whole), and delivered to an agent's or a mandate's
 * inbox (their names only). A markdown document, outcome first, each field
 * of the report under its own heading (session-report-text.ts), then the
 * plan it pre-registered, verbatim, and the record of the session.
 */
export function renderExperimentReport(s: ExperimentSessionRow, opts: { files?: boolean } = {}): string {
  const owls = (m: number) => Math.round(microUsdToOwls(m) * 100) / 100;
  const r = s.report;
  const models = Array.isArray(r?.models)
    ? (r.models as Array<Record<string, unknown>>)
        .filter((m) => m && typeof m.asked === "string")
        .map((m) => `- ${m.asked}${typeof m.served === "string" && m.served && m.served !== m.asked ? `, served as ${m.served}` : ""}${typeof m.role === "string" && m.role ? `: ${m.role}` : ""}`)
        .join("\n")
    : "";
  const KIND: Record<string, string> = {
    new: "A new experiment.",
    exact_replication: "A replication, as published.",
    modified_replication: "A replication, with changes.",
    reanalysis: "A reanalysis of existing logs or data.",
    exploratory: "Exploration.",
  };
  const body = r
    ? reportSections({ ...r, kind: typeof r.kind === "string" ? (KIND[r.kind] ?? r.kind) : undefined, models: models || undefined }, [
        ["outcome", "Outcome"],
        ["kind", "What kind of work this was"],
        ["findings", "Findings"],
        ["design", "How it was run"],
        ["models", "Models it called"],
        ["results", "Results"],
        ["deviations", "Deviations from the pre-registration"],
        ["open_questions", "What remains open"],
      ])
    : s.error
      ? `## Outcome\n\nIt did not report: ${s.error}`
      : "## Outcome\n\nIt did not report; its transcript is what there is.";
  const files = reportFiles(
    filesOf(r),
    opts.files ?? true,
    `the session's workspace${s.head_sha ? ` at ${s.head_sha.slice(0, 12)}` : ""}`
  );
  const prereg = s.preregistrations.length
    ? `## The plan it pre-registered\n\nVerbatim, as first registered.\n\n${demoteHeadings(s.preregistrations[0]!.plan.slice(0, 12000).trim(), 2)}`
    : "";
  // What the runner took out of the history before handing it back (experiment-session/workspace-bundle.mjs).
  const leftOut: string[] = Array.isArray(r?.workspace_left_out)
    ? (r.workspace_left_out as unknown[]).filter((p): p is string => typeof p === "string")
    : [];
  const about = [
    `Experiment session ${s.id} ended ${s.status}, having spent ${owls(s.spent_micro_usd)} of its ` +
      `${owls(s.ceiling_micro_usd)} owls (${owls(s.hosting_micro_usd)} of it the container's hours). It was designed ` +
      `and run by ${s.model}, commissioned by ${s.requested_by === "person" ? "a person" : `the ${s.requested_by}`}, ` +
      `at label ${s.sensitivity_label}.`,
    s.branch
      ? `Its workspace's history (code, logs, data) is branch ${s.branch}${s.head_sha ? ` (${s.head_sha.slice(0, 12)})` : ""}, ` +
        (leftOut.length
          ? `its commits rewritten to leave out ${leftOut.join(", ")} (GitHub refuses workflows and files of 95 MB and more ` +
            `from a session's push, and the workspace comes back whole only under the size the worker takes).`
          : `with every commit as the session made it.`)
      : leftOut.length
        ? `Its workspace did not come back: even without ${leftOut.join(", ")} it was over the size the worker takes.`
        : "",
    renderPreregistrations(s),
    s.source_ids.length ? `The report was submitted as source ${s.source_ids.join(", ")} on the claims it bears on.` : "",
    `The report is the session's account and is evidence to weigh, not a verified result: its pre-registrations, its ` +
      `workspace (code, logs, data), its transcript and its run (${s.run_id ?? "none"}) are the record of what it did ` +
      `and in what order.`,
  ].filter(Boolean);
  return [body, files, prereg, `## About this session\n\n${about.join("\n\n")}`].filter(Boolean).join("\n\n");
}
