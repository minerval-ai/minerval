/**
 * The container session harness: what the workers of the session kinds that
 * run Claude Code in a container of their own share (docs/eval-sessions.md,
 * docs/experiment-sessions.md). Each is a `SessionKind`: its own
 * ledger kind, table, settings, image, start payload and handling of what
 * comes back. Nothing here belongs to one of them.
 *
 * Per session: the ledger row claimed, the session's run opened
 * (withAgent(kind.agent)) under the budget its commissioner paid, a token
 * minted for it and registered with the gateway, its container started by
 * the kind's launcher, and then a watch every `watchMs` until it ends: the
 * container's hours charged to the budget, the spend written to the row, the
 * ledger row stamped, a cancellation looked for. When the session hands back
 * its result (or stops, or spends its budget and hands back nothing), the
 * container is stopped, the kind keeps what came back, the action is
 * completed with what was spent (the rest goes back), and the kind delivers
 * the outcome to whoever asked.
 *
 * Every limit is money. The session is told its budget up front and its
 * spend as it goes (its runner's hooks read GET /session/spend); the
 * gateway relays nothing once it is spent. The container's hours are
 * charged against the same budget, so there is no clock limit: an idle
 * session spends its budget on hours and ends. Two waits are the worker's
 * own and bound no agent: how long a container that has spent its budget
 * has to hand back its result (RESULT_GRACE_MS, so a container that is not
 * reporting is not left running unpaid), and how long a container that
 * stopped has for its result to land. A third bounds no session either: how
 * long a row its worker no longer stamps waits before it is closed as
 * orphaned and its commissioner told (STALE_MS, closeStaleSessions).
 */
import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { getUsageContext, runAtLabel, runWithUsageContext, withAgent, withPassBudget } from "../llm/usage-context.js";
import { recordAgentStep } from "../services/trace-service.js";
import { meterExternalUsage, type ExternalUsage } from "../services/usage-service.js";
import {
  claimAction,
  completeAction,
  largestActionFunder,
  nextRunnableAction,
  actionBudgetMicroUsd,
  type RunnableAction,
} from "../services/action-service.js";
import { cancelActions } from "../services/action-settlement.js";
import { tokenHash, type Gateway, type GatewaySession } from "../services/session-gateway.js";
import type { SessionLauncher } from "../services/session-launcher.js";

/** Why a session worker looks past its own label (withSystemClearance). */
const FINDS_AT_EVERY_LABEL =
  "A container session worker finds commissioned sessions at every label and claims one; the session then runs at the label of its own row.";
/** Why the stale sweep looks past its own label. */
const FINDS_STALE_AT_EVERY_LABEL =
  "A container session worker finds sessions at every label whose worker has stopped; each is closed at the label of its own row.";

/** How often a live session is watched: its hours charged, its row stamped, a cancellation looked for. */
export const WATCH_MS = 30_000;
/** How long a container whose budget is spent has to hand back its result before it is stopped. */
const RESULT_GRACE_MS = 10 * 60_000;
/** How long the result of a container that stopped has to land before the session closes without one. */
const STOPPED_GRACE_MS = 2 * 60_000;
/**
 * How long a session's row may go unstamped before the worker serving it is
 * taken for dead. A live worker stamps heartbeat_at every WATCH_MS from the
 * moment it takes the row until the row is closed (keepAlive), so ten
 * missed stamps mean the worker stopped: a restart or a crash. A session
 * cannot outlive its worker (its gateway is in the worker's process), so the
 * row is closed and its commissioner told, rather than left reading
 * `running` until the ledger's six-hourly sweep reopens its action. It
 * bounds no agent: it is how long a dead worker goes unnoticed.
 */
export const STALE_MS = 10 * WATCH_MS;

export interface Logger {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

export function prefixedLogger(prefix: string): Logger {
  return {
    info: (...a) => console.log(prefix, ...a),
    warn: (...a) => console.warn(prefix, ...a),
    error: (...a) => console.error(prefix, ...a),
  };
}

/** Where a session is in its life; the same states for every session kind. */
export type SessionStatus =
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
export const SESSION_CLOSED: readonly SessionStatus[] = ["completed", "budget", "failed", "cancelled", "orphaned"];

/** The columns every session kind's table has, which the harness reads. */
export interface HarnessRow {
  id: string;
  status: SessionStatus;
  spent_micro_usd: number;
  task_ref: string | null;
  deliver_to_node: string | null;
  grant_id: string | null;
}

/** How the container's session ended, as the harness saw it, before the kind keeps what came back. */
export interface Outcome {
  status: SessionStatus;
  error: string | null;
  /** What the runner handed back (POST /session/result), or null. */
  result: Record<string, unknown> | null;
  spentMicroUsd: number;
  hostingMicroUsd: number;
  calls: number;
  egress: { mode: "allowlist" | "open"; probe: { confined: boolean; reached: string[] } | null; tunnels: Record<string, { opened: number; refused: number }> };
}

/** What a kind gives the harness for one session, inside its run. */
export interface Prepared {
  /** The gateway's view of the session, less what the harness supplies (id, noun, spend, result, egress). */
  handle: Omit<GatewaySession, "id" | "noun" | "spend" | "result" | "egress">;
  image: string;
  gatewayUrl: string;
  hourCostMicroUsd: number;
  egress: { mode: "allowlist" | "open"; hosts(): Promise<readonly string[] | "any"> };
  /** Columns the kind sets on its row as the session starts (e.g. the resolved commit). */
  startColumns?: Record<string, unknown>;
}

export interface SessionKind<Row extends HarnessRow> {
  /** The ledger kind its rows run as. */
  ledgerKind: string;
  /** The agent its runs are opened as. */
  agent: string;
  /** Its table: the harness updates the shared columns. */
  table: string;
  /** "eval session", "experiment session". */
  noun: string;
  /** The session kind's doc, which a refusal points to. */
  doc: string;
  /** The usage provider its container's hours are metered as. */
  containerUsage: ExternalUsage["provider"];
  /** Whether its worker runs sessions at all. */
  enabled(): boolean;
  get(id: string): Promise<Row | null>;
  launcher(): SessionLauncher;
  /** Inside the session's run: what the gateway and the launcher need. Recording the run's first step is the kind's. */
  prepare(row: Row, ceilingMicroUsd: number, launcher: SessionLauncher): Promise<Prepared>;
  /** After the container is stopped: keep what came back on the row and record the run's last step. */
  finish(row: Row, outcome: Outcome): Promise<void>;
  /** After the action settled: the outcome delivered to the agent's node or the mandate that asked. */
  deliver(row: Row): Promise<void>;
}

export type DrainStatus = "processed" | "empty" | "disabled" | "skipped";

export interface ProcessResult {
  status: DrainStatus;
  sessionId?: string;
  sessionStatus?: SessionStatus;
  spentMicroUsd?: number;
  error?: string;
}

export interface HarnessOptions {
  logger?: Logger;
  launcher?: SessionLauncher;
  watchMs?: number;
}

/** The funder a session's spend is attributed to, as the engine finds it for any row. */
async function funderOf(action: RunnableAction): Promise<{ jobId: string | null; userId: string | null; grantId: string | null }> {
  const funder: { jobId?: string; userId?: string; grantId?: string } = await largestActionFunder(action.id).catch(() => ({}));
  if (funder.grantId) {
    const [grant] = await rawQuery<{ funder_user_id: string }>(`SELECT funder_user_id FROM grants WHERE id = $1`, [funder.grantId]);
    return { jobId: funder.jobId ?? null, userId: grant?.funder_user_id ?? null, grantId: funder.grantId };
  }
  return { jobId: funder.jobId ?? null, userId: funder.userId ?? null, grantId: null };
}

/** Why an orphaned session ended, as its row and its commissioner are told. */
function orphanError(lastSeen: string | Date | null): string {
  const at = lastSeen ? ` (its last sign of life was at ${new Date(lastSeen).toISOString().slice(0, 16).replace("T", " ")} UTC)` : "";
  return (
    `the worker serving it stopped${at}, by a restart or a crash, and the session cannot go on without it: ` +
    `its model calls go through that worker. It handed nothing back, so what it had not committed and pushed is lost. ` +
    `What it spent until then is charged and the rest of its budget returned`
  );
}

/**
 * Close a session a dead worker left open: its container stopped, its row
 * closed as orphaned, its action settled at what it spent (the rest goes
 * back), and whoever commissioned it told, as of any session that ends.
 * Only a row still open is closed, so two workers that find it close it once.
 */
async function closeOrphan<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  sessionId: string,
  actionId: string | null,
  launcher: SessionLauncher,
  logger: Logger
): Promise<ProcessResult> {
  const [seen] = await rawQuery<{ heartbeat_at: string | null }>(`SELECT heartbeat_at FROM ${kind.table} WHERE id = $1`, [sessionId]);
  const [closed] = await rawQuery<{ task_ref: string | null; spent_micro_usd: number }>(
    `UPDATE ${kind.table} SET status = 'orphaned', finished_at = now(), error = coalesce(error, $2)
      WHERE id = $1 AND status IN ('starting', 'running', 'cancelling')
      RETURNING task_ref, spent_micro_usd::float8 AS spent_micro_usd`,
    [sessionId, orphanError(seen?.heartbeat_at ?? null)]
  );
  if (!closed) return { status: "skipped", sessionId };
  if (closed.task_ref) await launcher.stop(closed.task_ref, "the worker serving it stopped").catch(() => null);
  if (actionId) {
    await completeAction(actionId, Number(closed.spent_micro_usd)).catch((err) =>
      logger.error(`completeAction failed for ${actionId}:`, err instanceof Error ? err.message : err)
    );
  }
  const row = await kind.get(sessionId);
  if (row && (row.deliver_to_node || row.grant_id)) {
    await kind.deliver(row).catch((err) => logger.error(`delivering ${sessionId} failed:`, err instanceof Error ? err.message : err));
  }
  logger.warn(`${kind.noun} ${sessionId} was left open by a stopped worker; closed as orphaned`);
  return { status: "processed", sessionId, sessionStatus: "orphaned" };
}

/**
 * Close the sessions of the kind whose worker has stopped: open rows not
 * stamped for STALE_MS, other than those this worker is serving itself
 * (a worker that lost the database for a while finds its own rows stale
 * when it comes back, and they are alive).
 */
export async function closeStaleSessions<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  opts: { logger: Logger; launcher?: SessionLauncher; serving?: ReadonlySet<string>; staleMs?: number }
): Promise<number> {
  const stale = await withSystemClearance(FINDS_STALE_AT_EVERY_LABEL, () =>
    rawQuery<{ id: string; action_id: string | null; sensitivity_label: string }>(
      `SELECT id, action_id, sensitivity_label FROM ${kind.table}
        WHERE status IN ('starting', 'running', 'cancelling')
          AND coalesce(heartbeat_at, started_at, created_at) < now() - make_interval(secs => $1)`,
      [(opts.staleMs ?? STALE_MS) / 1000]
    )
  );
  let closed = 0;
  for (const row of stale) {
    if (opts.serving?.has(row.id)) continue;
    const r = await runAtLabel(row.sensitivity_label, `${kind.noun} ${row.id}`, () =>
      closeOrphan(kind, row.id, row.action_id, opts.launcher ?? kind.launcher(), opts.logger)
    ).catch((err) => {
      opts.logger.error(`closing ${row.id} failed:`, err instanceof Error ? err.message : err);
      return null;
    });
    if (r?.status === "processed") closed += 1;
  }
  return closed;
}

/**
 * Take the next covered row of the kind, if any, and start serving it: null
 * when there is none to take, else a promise of how it ended. Sessions run
 * side by side, each paid for by its own commission, so nothing here counts
 * how many are live.
 */
export async function startNextSession<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  gateway: Gateway,
  opts: HarnessOptions & { logger: Logger }
): Promise<{ disabled: true } | { disabled?: false; sessionId: string | null; done: Promise<ProcessResult> } | null> {
  if (!kind.enabled()) return { disabled: true };
  // The row is found and claimed under system clearance: a session
  // commissioned at a label other than public is not visible outside it.
  // The session then runs at its row's label, as every ledger lane's work
  // does (local-runner.ts).
  const action = await withSystemClearance(
    FINDS_AT_EVERY_LABEL,
    async () => {
      const next = await nextRunnableAction([kind.ledgerKind as never]);
      if (!next) return null;
      return (await claimAction(next.id, next.sensitivity_label)) ? next : null;
    }
  );
  if (!action) return null;
  const done = runAtLabel(action.sensitivity_label, `ledger action ${action.id}`, () =>
    serveAction(kind, action, gateway, opts.launcher ?? kind.launcher(), opts.logger, opts.watchMs ?? WATCH_MS)
  );
  return { sessionId: action.target_ref ?? null, done };
}

/** Take the next row and serve it to its end (tests, a harness). */
export async function processNextSession<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  gateway: Gateway,
  opts: HarnessOptions & { logger: Logger }
): Promise<ProcessResult> {
  const started = await startNextSession(kind, gateway, opts);
  if (!started) return { status: "empty" };
  if (started.disabled) return { status: "disabled" };
  return started.done;
}

/** Serve one claimed row. */
async function serveAction<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  action: RunnableAction,
  gateway: Gateway,
  launcher: SessionLauncher,
  logger: Logger,
  watchMs: number
): Promise<ProcessResult> {
  const session = action.target_ref ? await kind.get(action.target_ref) : null;
  if (!session) {
    await cancelActions({ group: action.exclusion_group, reason: `the ${kind.noun} it would run no longer exists` }).catch(() => null);
    return { status: "skipped" };
  }
  if (SESSION_CLOSED.includes(session.status)) {
    await completeAction(action.id, Number(session.spent_micro_usd)).catch(() => null);
    return { status: "skipped", sessionId: session.id };
  }
  if (session.status !== "queued") {
    const r = await closeOrphan(kind, session.id, action.id, launcher, logger);
    if (r.status === "skipped") await completeAction(action.id, Number(session.spent_micro_usd)).catch(() => null);
    return r;
  }

  const funder = await funderOf(action);
  const ceiling = actionBudgetMicroUsd(action);
  let billed = 0;
  let failure: unknown = null;
  try {
    const metered = await runWithUsageContext({ userId: funder.userId, jobId: funder.jobId }, () =>
      withPassBudget(
        { microUsd: ceiling, source: `the budget whoever commissioned this ${kind.noun} paid`, funding: { actionId: action.id } },
        () => withAgent(kind.agent, () => serveSession(kind, session, action, ceiling, gateway, launcher, logger, watchMs))
      )
    );
    billed = metered.billedMicroUsd;
  } catch (err) {
    failure = err;
    logger.error(`${kind.noun} ${session.id} failed:`, err instanceof Error ? err.message : err);
    const [row] = await rawQuery<{ spent_micro_usd: number }>(
      `UPDATE ${kind.table} SET status = CASE WHEN status IN ('completed','budget','cancelled') THEN status ELSE 'failed' END,
              error = coalesce(error, $2), finished_at = coalesce(finished_at, now())
        WHERE id = $1 RETURNING spent_micro_usd::float8 AS spent_micro_usd`,
      [session.id, err instanceof Error ? err.message : String(err)]
    ).catch(() => []);
    billed = Number(row?.spent_micro_usd ?? 0);
  }
  await completeAction(action.id, billed, { meteredJobId: funder.jobId }).catch((err) =>
    logger.error(`completeAction failed for ${action.id}:`, err instanceof Error ? err.message : err)
  );
  const closed = await kind.get(session.id);
  if (closed && (closed.deliver_to_node || closed.grant_id)) {
    await kind.deliver(closed).catch((err) => logger.error(`delivering ${session.id} failed:`, err instanceof Error ? err.message : err));
  }
  return {
    status: "processed",
    sessionId: session.id,
    sessionStatus: closed?.status,
    spentMicroUsd: billed,
    ...(failure ? { error: failure instanceof Error ? failure.message : String(failure) } : {}),
  };
}

/** One session, inside its run: launch, watch, take its result, close. */
async function serveSession<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  session: Row,
  action: RunnableAction,
  ceiling: number,
  gateway: Gateway,
  launcher: SessionLauncher,
  logger: Logger,
  watchMs: number
): Promise<void> {
  const ctx = getUsageContext();
  const meter = ctx.meter ?? { billedMicroUsd: 0 };
  const token = `${kind.ledgerKind.slice(0, 3)}_${randomBytes(32).toString("base64url")}`;
  const prepared = await kind.prepare(session, ceiling, launcher);
  const egressMode = prepared.egress.mode;
  const hourCost = prepared.hourCostMicroUsd;
  const tunnels = new Map<string, { opened: number; refused: number }>();
  let probe: { confined: boolean; reached: string[] } | null = null;
  let result: Record<string, unknown> | null = null;
  let calls = 0;
  let hosting = 0;

  const own = prepared.handle;
  const handle: GatewaySession = {
    ...own,
    id: session.id,
    noun: kind.noun,
    start: AsyncResource.bind(own.start),
    spend: () => ({ spentMicroUsd: meter.billedMicroUsd, ceilingMicroUsd: ceiling, hostingMicroUsd: hosting }),
    relay: AsyncResource.bind(async (input) => {
      if (input.path === "messages") calls += 1;
      return own.relay(input);
    }),
    relayOpenAiDialect: AsyncResource.bind(async (input) => {
      calls += 1;
      return own.relayOpenAiDialect(input);
    }),
    ...(own.embed
      ? {
          embed: AsyncResource.bind(async (texts: string[]) => {
            calls += 1;
            return own.embed!(texts);
          }),
        }
      : {}),
    ...(own.routes
      ? { routes: Object.fromEntries(Object.entries(own.routes).map(([path, fn]) => [path, AsyncResource.bind(fn)])) }
      : {}),
    result: async (payload) => {
      result = payload;
    },
    egress: {
      mode: egressMode,
      hosts: prepared.egress.hosts,
      probed: (r) => {
        probe = r;
      },
      note: (host, opened) => {
        const t = tunnels.get(host) ?? { opened: 0, refused: 0 };
        if (opened) t.opened += 1;
        else t.refused += 1;
        tunnels.set(host, t);
      },
    },
  };

  let status: SessionStatus = "running";
  let error: string | null = null;
  let taskRef: string | null = null;
  const extra = Object.entries(prepared.startColumns ?? {});
  await rawQuery(
    `UPDATE ${kind.table} SET status = 'starting', run_id = $2, job_id = $3, token_hash = $4, launcher = $5,
            started_at = now(), heartbeat_at = now()${extra.map(([col], i) => `, ${col} = $${i + 6}`).join("")}
      WHERE id = $1`,
    [session.id, ctx.runId ?? null, ctx.jobId ?? null, tokenHash(token), launcher.name, ...extra.map(([, v]) => v)]
  );
  gateway.register(token, handle);
  // The row is stamped as long as this worker holds it, through the start
  // (an image pulled) and the finish (a branch pushed, a report filed) as
  // well as the watch, so only a dead worker's row goes stale (STALE_MS).
  const keepAlive = setInterval(() => {
    void rawQuery(`UPDATE ${kind.table} SET heartbeat_at = now() WHERE id = $1`, [session.id]).catch(() => null);
  }, watchMs);
  keepAlive.unref?.();
  try {
    // Held to the list, a container this launcher can see would reach more
    // than the gateway is never started (session-launcher.ts).
    if (egressMode === "allowlist") await launcher.assertConfined();
    taskRef = await launcher.start({
      sessionId: session.id,
      token,
      gatewayUrl: prepared.gatewayUrl,
      image: prepared.image,
      egress: egressMode,
    });
    await rawQuery(`UPDATE ${kind.table} SET status = 'running', task_ref = $2 WHERE id = $1`, [session.id, taskRef]);
    logger.info(`${kind.noun} ${session.id} started as ${taskRef}`);

    let last = Date.now();
    let spentAt: number | null = null;
    let stoppedAt: number | null = null;
    const chargeHours = AsyncResource.bind(async (ms: number) => {
      // Hours are charged up to the budget and no further: past it the
      // container is only waiting to hand back its result.
      const room = Math.max(0, ceiling - meter.billedMicroUsd);
      const cost = Math.min(room, Math.round((hourCost * ms) / 3_600_000));
      if (cost <= 0) return;
      hosting += cost;
      await meterExternalUsage({
        provider: kind.containerUsage,
        model: `${kind.ledgerKind.replace(/_/g, "-")}/${launcher.name}`,
        units: Math.round(ms / 1000),
        unitKind: "container_seconds",
        costMicroUsd: cost,
      });
    });
    for (;;) {
      await new Promise((r) => setTimeout(r, watchMs));
      const now = Date.now();
      await chargeHours(now - last);
      last = now;
      const [row] = await rawQuery<{ status: string }>(
        `UPDATE ${kind.table} SET spent_micro_usd = $2, hosting_micro_usd = $3, calls = $4, heartbeat_at = now()
          WHERE id = $1 RETURNING status`,
        [session.id, Math.round(meter.billedMicroUsd), hosting, calls]
      );
      await rawQuery(`UPDATE actions SET updated_at = now() WHERE id = $1 AND status = 'running'`, [action.id]);
      if (row?.status === "cancelling") {
        status = "cancelled";
        break;
      }
      // The container reached the internet without the gateway: it was given
      // nothing (the gateway holds everything private until a probe passes),
      // and it is stopped now.
      const probed = probe as { confined: boolean; reached: string[] } | null;
      if (egressMode === "allowlist" && probed && !probed.confined) {
        status = "failed";
        error =
          `the session's container reached the internet without the gateway (${probed.reached.join(", ") || "a public address"}), ` +
          `so it was stopped before it was told its brief. Its network must reach nothing but the gateway; ` +
          `${kind.doc}, "Its network", says how`;
        break;
      }
      if (result) {
        const report = (result as { report?: Record<string, unknown> | null }).report ?? null;
        status = report?.ended_without_report ? "failed" : meter.billedMicroUsd >= ceiling ? "budget" : "completed";
        if (report?.ended_without_report && typeof report.outcome === "string") error = report.outcome;
        break;
      }
      if (meter.billedMicroUsd >= ceiling) {
        spentAt ??= now;
        if (now - spentAt > RESULT_GRACE_MS) {
          status = "budget";
          error = "the budget was spent and the session handed nothing back";
          break;
        }
      }
      const state = await launcher.state(taskRef).catch(() => "unknown" as const);
      if (state === "stopped") {
        stoppedAt ??= now;
        if (now - stoppedAt > STOPPED_GRACE_MS) {
          status = meter.billedMicroUsd >= ceiling ? "budget" : "failed";
          error = "the container stopped without handing back a result";
          break;
        }
      }
    }
  } catch (err) {
    status = "failed";
    error = err instanceof Error ? err.message : String(err);
  } finally {
    gateway.unregister(token);
    if (taskRef) await launcher.stop(taskRef, `${kind.noun} ${status}`).catch(() => null);
  }

  try {
    await kind.finish(session, {
      status,
      error,
      result,
      spentMicroUsd: Math.round(meter.billedMicroUsd),
      hostingMicroUsd: hosting,
      calls,
      egress: { mode: egressMode, probe, tunnels: Object.fromEntries(tunnels) },
    });
  } finally {
    clearInterval(keepAlive);
  }
  logger.info(`${kind.noun} ${session.id} closed ${status} at ${(meter.billedMicroUsd / 1e6).toFixed(2)} USD`);
}

/** Record a step on the current run, when it is traced. */
export function traceStep(kind: "prompt" | "completion" | "tool_results", payload: Record<string, unknown>): void {
  const trace = getUsageContext().trace;
  if (trace) recordAgentStep(trace, kind, payload);
}

/** The worker process: the gateway, and a loop over the ledger that starts each session it can take. */
export async function runWorker<Row extends HarnessRow>(
  kind: SessionKind<Row>,
  gateway: Gateway,
  logger: Logger
): Promise<void> {
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const live = new Set<Promise<unknown>>();
  const serving = new Set<string>();
  while (!stopping) {
    // Sessions a stopped worker left open are closed and their commissioners
    // told within minutes, not when their actions next come round.
    await closeStaleSessions(kind, { logger, serving }).catch((err) =>
      logger.error("closing stale sessions failed:", err instanceof Error ? err.message : err)
    );
    const started = await startNextSession(kind, gateway, { logger }).catch((err) => {
      logger.error("tick failed:", err instanceof Error ? err.message : err);
      return null;
    });
    if (started?.disabled) break;
    if (started) {
      const id = started.sessionId;
      if (id) serving.add(id);
      const p = started.done
        .catch((err) => logger.error("session failed:", err instanceof Error ? err.message : err))
        .finally(() => {
          live.delete(p);
          if (id) serving.delete(id);
        });
      live.add(p);
      continue;
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  // A stopping worker leaves its sessions' rows open; the next worker of the
  // kind closes them as orphaned once they go stale (closeStaleSessions).
  await gateway.close();
}
