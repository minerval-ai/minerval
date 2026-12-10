/**
 * The eval session worker (docs/eval-sessions.md, #1183): the drain over the
 * ledger's `eval_session` kind, and the gateway its sessions' model calls go
 * through. Its own process (`npm run worker:eval`), like the solver's, since
 * a session lasts hours.
 *
 * Per session: the ledger row claimed, the session's run opened
 * (withAgent("eval_session")) under the budget its commissioner paid, a
 * token minted for it and registered with the gateway, its container
 * started by the launcher (eval-launcher.ts), and then a watch every
 * WATCH_MS until it ends: the container's hours charged to the budget, the
 * spend written to the row, the ledger row stamped, a cancellation looked
 * for. When the session hands back its result, its changes are pushed as a
 * branch, its report is filed as a source on the claims it bears on, the
 * row is closed, the action completed with what was spent (the rest goes
 * back), and the report delivered to the agent or mandate that asked.
 *
 * Every limit is money. The session is told its budget up front and its
 * spend as it goes (the runner's hooks read GET /session/spend); the
 * gateway relays nothing once it is spent. The container's hours are
 * charged against the same budget, so there is no clock limit: an idle
 * session spends its budget on hours and ends. Two waits are the worker's
 * own and bound no agent: how long a container that has spent its budget
 * has to hand back its result (RESULT_GRACE_MS, so a container that is not
 * reporting is not left running unpaid), and how long a container that
 * stopped has for its result to land.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { AsyncResource } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { rawQuery, closeDb } from "../db/client.js";
import { loadConfig, storedSettings } from "../config.js";
import { isOpenLabel } from "../labels.js";
import { startStoredSettings } from "../services/settings-service.js";
import { withSystemClearance } from "../db/clearance.js";
import { relayMessages, relayOpenAiDialect } from "../llm/client.js";
import { SETTINGS } from "../settings-registry.js";
import { getUsageContext, runAtLabel, runWithUsageContext, withAgent, withPassBudget } from "../llm/usage-context.js";
import { recordAgentStep } from "../services/trace-service.js";
import { meterExternalUsage } from "../services/usage-service.js";
import {
  claimAction,
  completeAction,
  largestActionFunder,
  nextRunnableAction,
  actionBudgetMicroUsd,
  type RunnableAction,
} from "../services/action-service.js";
import { cancelActions } from "../services/action-settlement.js";
import {
  EVAL_SESSION_CLOSED,
  getEvalSession,
  renderEvalReport,
  type EvalSessionRow,
  type EvalSessionStatus,
} from "../services/eval-session-service.js";
import { evalLauncher, type EvalLauncher } from "../services/eval-launcher.js";
import { RequestDeltas, startGateway, tokenHash, type Gateway, type GatewaySession } from "../services/eval-gateway.js";
import { getGithubBearer, githubAuthConfigured } from "../services/github-app-auth.js";
import { createEvalGraphTools } from "../services/eval-graph-tools.js";
import { embedTexts } from "../services/embedding-service.js";
import { evalServices } from "../services/eval-services.js";
import { deploymentMigrations, exportGraphData } from "../services/eval-data.js";
import { storedModelPrices } from "../services/model-price-service.js";
import { fetchHosts, fetchListInForce } from "../services/egress-hosts.js";
import { postMessage } from "../services/inbox-service.js";
import { raiseToMandate } from "../services/mandate-inbox-service.js";
import { getOrCreateSource } from "../services/source-service.js";

const run = promisify(execFile);

export const EVAL_AGENT = "eval_session";
/** How often a live session is watched: its hours charged, its row stamped, a cancellation looked for. */
const WATCH_MS = 30_000;
/** How long a container whose budget is spent has to hand back its result before it is stopped. */
const RESULT_GRACE_MS = 10 * 60_000;
/** How long the result of a container that stopped has to land before the session closes without one. */
const STOPPED_GRACE_MS = 2 * 60_000;

interface Logger {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
}

const consoleLogger: Logger = {
  info: (...a) => console.log("[eval]", ...a),
  warn: (...a) => console.warn("[eval]", ...a),
  error: (...a) => console.error("[eval]", ...a),
};

export type EvalDrainStatus = "processed" | "empty" | "disabled" | "skipped";

export interface EvalProcessResult {
  status: EvalDrainStatus;
  sessionId?: string;
  sessionStatus?: EvalSessionStatus;
  spentMicroUsd?: number;
  error?: string;
}

/** What the runner hands back (POST /session/result). */
export interface EvalResult {
  report: Record<string, unknown> | null;
  /** `git format-patch --stdout` of the session's commits on top of the checkout, base64. */
  patches_b64?: string | null;
  diff_stat?: string | null;
  /** The session's transcript: its JSONL files, concatenated and gzipped, base64. */
  transcript_gz_b64?: string | null;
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

/** The commit `ref` names in the session's repository, or `ref` itself when it cannot be asked. */
async function resolveCommit(ref: string): Promise<string> {
  if (/^[0-9a-f]{40}$/.test(ref) || !githubAuthConfigured()) return ref;
  const config = loadConfig();
  try {
    const bearer = await getGithubBearer();
    const res = await fetch(`${config.githubApiBaseUrl}/repos/${config.evalSessionRepo}/commits/${encodeURIComponent(ref)}`, {
      headers: { authorization: `Bearer ${bearer}`, accept: "application/vnd.github+json" },
    });
    if (!res.ok) return ref;
    const body = (await res.json()) as { sha?: string };
    return body.sha ?? ref;
  } catch {
    return ref;
  }
}

/**
 * Whether the session's repository is private, as GitHub says; null when it
 * cannot be asked.
 */
async function repoIsPrivate(): Promise<boolean | null> {
  const config = loadConfig();
  try {
    const bearer = githubAuthConfigured() ? await getGithubBearer() : "";
    const res = await fetch(`${config.githubApiBaseUrl}/repos/${config.evalSessionRepo}`, {
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), accept: "application/vnd.github+json" },
    });
    if (!res.ok) return null;
    return Boolean(((await res.json()) as { private?: boolean }).private);
  } catch {
    return null;
  }
}

/**
 * Why a copy of the deployment's graph may not go to this session, or null.
 * The session can commit anything it holds, and its branch is pushed to
 * EVAL_SESSION_REPO, so a graph that not everyone may read goes only to a
 * repository GitHub says is private. A copy at a label anyone reads, from a
 * deployment anyone reads, goes anywhere: the tables row security does not
 * cover (accounts, the ledger) come whatever the label, so on a members-only
 * deployment even its open labels' copy is members' material.
 */
export async function graphCopyRefused(label: string, isPrivate: () => Promise<boolean | null> = repoIsPrivate): Promise<string | null> {
  const config = loadConfig();
  if (config.reads === "open" && isOpenLabel(label)) return null;
  const known = await isPrivate();
  if (known === true) return null;
  return (
    `This session was to start from the deployment's graph at label "${label}", which not everyone may read, but ` +
    `its branch is pushed to ${config.evalSessionRepo}, which ` +
    (known === false ? `is public` : `GitHub would not say is private`) +
    `, and a session can commit anything it holds. Set eval_sessions.repo to a private repository, or commission ` +
    `the session with data "fixtures". Nothing was spent.`
  );
}

/**
 * Push the session's commits as its branch: the checkout's commit fetched,
 * the patches applied on it, the branch pushed with the worker's GitHub
 * credential. The container never held one; this is the only place the
 * branch is written, so it is always under the configured prefix.
 */
export async function pushSessionBranch(input: {
  sessionId: string;
  baseSha: string;
  patches: Buffer;
}): Promise<{ branch: string; headSha: string }> {
  const config = loadConfig();
  const bearer = await getGithubBearer();
  if (!bearer) throw new Error("No GitHub credential is configured (GITHUB_APP_* or GITHUB_TOKEN), so the branch could not be pushed.");
  const branch = `${config.evalSessionBranchPrefix}${input.sessionId}`;
  const dir = await mkdtemp(join(tmpdir(), "eval-push-"));
  const remote = `https://x-access-token:${bearer}@github.com/${config.evalSessionRepo}.git`;
  const git = (...args: string[]) =>
    run("git", ["-c", "user.name=Minerval eval session", "-c", "user.email=eval-session@minerval.invalid", ...args], {
      cwd: dir,
      maxBuffer: 64 * 1024 * 1024,
    });
  try {
    await git("init", "-q");
    await git("fetch", "-q", "--depth=1", remote, input.baseSha);
    await git("checkout", "-q", "-b", branch, "FETCH_HEAD");
    const mbox = join(dir, ".session.patch");
    await writeFile(mbox, input.patches);
    await git("am", "-q", "--keep-cr", mbox);
    const { stdout } = await git("rev-parse", "HEAD");
    await git("push", "-q", remote, `HEAD:refs/heads/${branch}`);
    return { branch, headSha: stdout.trim() };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => null);
  }
}

/**
 * File the session's report as a source on each claim it bears on (phase 3
 * of #1183): one source row holding the report, at an address on this
 * deployment's API, and a message in each claim's inbox pointing its
 * Steward to it. The graph's ordinary machinery then judges what the eval
 * shows; the session decides nothing about the claims itself.
 */
async function fileAsSources(session: EvalSessionRow): Promise<string[]> {
  // A session that ended without reporting has nothing to file: the runner's note of why is not a finding.
  if (session.claim_ids.length === 0 || !session.report || session.report.ended_without_report) return [];
  const config = loadConfig();
  const base = (config.publicApiBaseUrl || "").replace(/\/$/, "");
  const url = `${base}/eval-sessions/${session.id}/report`;
  const content = renderEvalReport(session);
  const source = await getOrCreateSource({
    url,
    title: `Eval session ${session.id}: ${session.brief.slice(0, 120)}`,
    content,
  });
  for (const claimId of session.claim_ids) {
    await postMessage({
      nodeId: claimId,
      trigger: "eval_session_result",
      sender: { kind: "system", ref: session.id },
      body:
        `An eval session commissioned to bear on this claim has reported, and its report is source ${source.id} ` +
        `(${url}). Weigh it as you would any source: what it measured, how, and whether the measurement ` +
        `supports what it concludes.\n\n${content.slice(0, 12000)}`,
    }).catch(() => null);
  }
  return [source.id];
}

/** Where the report goes when an agent asked for it: its node's inbox, or its mandate's. */
async function deliver(session: EvalSessionRow): Promise<void> {
  const text = renderEvalReport(session);
  // A node the report was filed on has had it already, with the source.
  const filedThere = session.source_ids.length > 0 && session.deliver_to_node && session.claim_ids.includes(session.deliver_to_node);
  if (session.deliver_to_node && !filedThere) {
    await postMessage({
      nodeId: session.deliver_to_node,
      trigger: "eval_session_report",
      sender: { kind: "system", ref: session.id },
      body: text,
    });
  }
  if (session.grant_id) {
    await raiseToMandate({
      grantId: session.grant_id,
      kind: "outcome",
      targetRef: session.id,
      source: "an eval session the mandate commissioned",
      summary: text.slice(0, 4000),
      detail: { eval_session_id: session.id, status: session.status },
    });
  }
}

/** Close a session a dead worker left running: its container stopped, what it spent settled. */
async function closeOrphan(action: RunnableAction, session: EvalSessionRow, launcher: EvalLauncher, logger: Logger): Promise<EvalProcessResult> {
  if (session.task_ref) await launcher.stop(session.task_ref, "the worker running it stopped").catch(() => null);
  await rawQuery(
    `UPDATE eval_sessions SET status = 'orphaned', finished_at = now(),
            error = coalesce(error, 'the worker running it stopped before it ended') WHERE id = $1`,
    [session.id]
  );
  await completeAction(action.id, Number(session.spent_micro_usd)).catch((err) =>
    logger.error(`completeAction failed for ${action.id}:`, err instanceof Error ? err.message : err)
  );
  logger.warn(`session ${session.id} was left running by a stopped worker; closed as orphaned`);
  return { status: "processed", sessionId: session.id, sessionStatus: "orphaned" };
}

/**
 * Take the next covered `eval_session` row, if any, and start serving it:
 * null when there is none to take, else the session's id and a promise of
 * how it ended. Sessions run side by side, each paid for by its own
 * commission, so nothing here counts how many are live.
 */
export async function startNextEvalAction(
  gateway: Gateway,
  opts: { logger?: Logger; launcher?: EvalLauncher; watchMs?: number } = {}
): Promise<{ disabled: true } | { disabled?: false; done: Promise<EvalProcessResult> } | null> {
  const logger = opts.logger ?? consoleLogger;
  if (!loadConfig().evalSessionsEnabled) return { disabled: true };
  // The row is found and claimed under system clearance: a session
  // commissioned at a label other than public is not visible outside it.
  // The session then runs at its row's label, as every ledger lane's work
  // does (local-runner.ts).
  const action = await withSystemClearance(
    "The eval worker finds commissioned sessions at every label and claims one; the session then runs at the label of its own row.",
    async () => {
      const next = await nextRunnableAction(["eval_session"]);
      if (!next) return null;
      return (await claimAction(next.id, next.sensitivity_label)) ? next : null;
    }
  );
  if (!action) return null;
  const done = runAtLabel(action.sensitivity_label, `ledger action ${action.id}`, () =>
    serveAction(action, gateway, opts.launcher ?? evalLauncher(), logger, opts.watchMs ?? WATCH_MS)
  );
  return { done };
}

/** Take the next row and serve it to its end (tests, a harness). */
export async function processNextEvalAction(
  gateway: Gateway,
  opts: { logger?: Logger; launcher?: EvalLauncher; watchMs?: number } = {}
): Promise<EvalProcessResult> {
  const started = await startNextEvalAction(gateway, opts);
  if (!started) return { status: "empty" };
  if (started.disabled) return { status: "disabled" };
  return started.done;
}

/** Serve one claimed row. */
async function serveAction(
  action: RunnableAction,
  gateway: Gateway,
  launcher: EvalLauncher,
  logger: Logger,
  watchMs: number
): Promise<EvalProcessResult> {
  const session = action.target_ref ? await getEvalSession(action.target_ref) : null;
  if (!session) {
    await cancelActions({ group: action.exclusion_group, reason: "the eval session it would run no longer exists" }).catch(() => null);
    return { status: "skipped" };
  }
  if (EVAL_SESSION_CLOSED.includes(session.status)) {
    await completeAction(action.id, Number(session.spent_micro_usd)).catch(() => null);
    return { status: "skipped", sessionId: session.id };
  }
  if (session.status !== "queued") return closeOrphan(action, session, launcher, logger);

  const funder = await funderOf(action);
  const ceiling = actionBudgetMicroUsd(action);
  let billed = 0;
  let failure: unknown = null;
  try {
    const metered = await runWithUsageContext({ userId: funder.userId, jobId: funder.jobId }, () =>
      withPassBudget(
        { microUsd: ceiling, source: "the budget whoever commissioned this eval session paid", funding: { actionId: action.id } },
        () => withAgent(EVAL_AGENT, () => serveSession(session, action, ceiling, gateway, launcher, logger, watchMs))
      )
    );
    billed = metered.billedMicroUsd;
  } catch (err) {
    failure = err;
    logger.error(`session ${session.id} failed:`, err instanceof Error ? err.message : err);
    const [row] = await rawQuery<{ spent_micro_usd: number }>(
      `UPDATE eval_sessions SET status = CASE WHEN status IN ('completed','budget','cancelled') THEN status ELSE 'failed' END,
              error = coalesce(error, $2), finished_at = coalesce(finished_at, now())
        WHERE id = $1 RETURNING spent_micro_usd::float8 AS spent_micro_usd`,
      [session.id, err instanceof Error ? err.message : String(err)]
    ).catch(() => []);
    billed = Number(row?.spent_micro_usd ?? 0);
  }
  await completeAction(action.id, billed, { meteredJobId: funder.jobId }).catch((err) =>
    logger.error(`completeAction failed for ${action.id}:`, err instanceof Error ? err.message : err)
  );
  const closed = await getEvalSession(session.id);
  if (closed && (closed.deliver_to_node || closed.grant_id)) {
    await deliver(closed).catch((err) => logger.error(`delivering ${session.id} failed:`, err instanceof Error ? err.message : err));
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
async function serveSession(
  session: EvalSessionRow,
  action: RunnableAction,
  ceiling: number,
  gateway: Gateway,
  launcher: EvalLauncher,
  logger: Logger,
  watchMs: number
): Promise<void> {
  const config = loadConfig();
  const ctx = getUsageContext();
  const meter = ctx.meter ?? { billedMicroUsd: 0 };
  if (session.data === "graph") {
    const refused = await graphCopyRefused(session.sensitivity_label);
    if (refused) throw new Error(refused);
  }
  const commit = await resolveCommit(session.commit_ref);
  const branch = `${config.evalSessionBranchPrefix}${session.id}`;
  const token = `evs_${randomBytes(32).toString("base64url")}`;
  const hourCost = config.evalSessionHourCostMicroUsd;
  // Where the container may reach (docs/eval-sessions.md, "Its network"):
  // the mode is the session's from its start; the list is read again at
  // each tunnel, so a host an administrator adds is open at once.
  const egressMode = config.evalSessionEgress;
  const tunnels = new Map<string, { opened: number; refused: number }>();
  let probe: { confined: boolean; reached: string[] } | null = null;

  // The graph, as the session reads it: the Researcher's read tools, each
  // call in this run, at its label, on its budget (eval-graph-tools.ts).
  const graphTools = createEvalGraphTools({ model: session.model });
  const claims = session.claim_ids.length
    ? await rawQuery<{ id: string; text: string }>(`SELECT id, text FROM claims WHERE id = ANY($1::uuid[])`, [session.claim_ids])
    : [];

  if (ctx.trace) {
    recordAgentStep(ctx.trace, "prompt", {
      instrument: "eval_session",
      session_id: session.id,
      brief: session.brief,
      model: session.model,
      repo: config.evalSessionRepo,
      commit,
      branch,
      ceiling_micro_usd: ceiling,
      hour_cost_micro_usd: hourCost,
      claims,
      graph_tools: graphTools.definitions.map((t) => t.name),
      launcher: launcher.name,
      image: config.evalSessionImage,
      egress: egressMode,
      ...(egressMode === "allowlist" ? { allowed_hosts: await sessionHosts() } : {}),
    });
  }

  let result: EvalResult | null = null;
  let calls = 0;
  const deltas = new RequestDeltas();
  const handle: GatewaySession = {
    id: session.id,
    start: AsyncResource.bind(async () => ({
      session_id: session.id,
      brief: session.brief,
      model: session.model,
      repo: config.evalSessionRepo,
      commit,
      branch,
      budget: { ceiling_micro_usd: ceiling, hour_cost_micro_usd: hourCost },
      claims,
      graph: { mcp_path: "/mcp" },
      requested_by: session.requested_by,
      data: { mode: session.data, run_logs: session.run_logs, label: session.sensitivity_label },
      egress: egressMode === "allowlist" ? { mode: egressMode, hosts: await sessionHosts() } : { mode: egressMode },
      ...relayedProviders(),
      // The prices the deployment meters at, so the copy's own spend lines
      // and cost rows are priced as the deployment's (model-price-service.ts).
      model_prices: await storedModelPrices().catch(() => null),
    })),
    spend: () => ({ spentMicroUsd: meter.billedMicroUsd, ceilingMicroUsd: ceiling, hostingMicroUsd: hosting }),
    relay: AsyncResource.bind(async (input) => {
      if (input.path === "messages") calls += 1;
      return relayMessages({ ...input, record: input.path === "messages" ? deltas.record(input.body) : undefined });
    }),
    relayOpenAiDialect: AsyncResource.bind(async (input) => {
      calls += 1;
      return relayOpenAiDialect(input);
    }),
    // The deployment's outside services, each call in the session's run, at
    // its label and on its budget (eval-services.ts).
    services: Object.fromEntries(
      Object.entries(evalServices()).map(([name, service]) => [
        name,
        {
          ...service,
          clear: AsyncResource.bind(service.clear),
          meterRequest: AsyncResource.bind(service.meterRequest),
          meterResponse: AsyncResource.bind(service.meterResponse),
        },
      ])
    ),
    // In the session's run, at its label, so the provider is cleared for it.
    embed: AsyncResource.bind(async (texts: string[]) => {
      calls += 1;
      return embedTexts(texts);
    }),
    // The deployment's graph at the session's label, read in its run
    // (eval-data.ts), where the commission asked for it.
    data:
      session.data === "graph"
        ? AsyncResource.bind((write: (chunk: string) => Promise<void>) => exportGraphData(write, { runLogs: session.run_logs }))
        : null,
    migrations: deploymentMigrations,
    checkout: async () => {
      const bearer = githubAuthConfigured() ? await getGithubBearer() : "";
      return fetch(`${config.githubApiBaseUrl}/repos/${config.evalSessionRepo}/tarball/${encodeURIComponent(commit)}`, {
        headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), accept: "application/vnd.github+json" },
      });
    },
    result: async (payload) => {
      result = payload as unknown as EvalResult;
    },
    egress: {
      mode: egressMode,
      hosts: sessionHosts,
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
    graph: {
      definitions: graphTools.definitions,
      call: AsyncResource.bind(async (name: string, input: Record<string, unknown>) => {
        const output = await graphTools.call(name, input);
        if (ctx.trace) recordAgentStep(ctx.trace, "tool_results", { results: [{ name, input, output }] });
        return output;
      }),
    },
  };

  let hosting = 0;
  let status: EvalSessionStatus = "running";
  let error: string | null = null;
  let taskRef: string | null = null;
  await rawQuery(
    `UPDATE eval_sessions SET status = 'starting', run_id = $2, job_id = $3, token_hash = $4, commit_ref = $5,
            launcher = $6, branch = NULL, started_at = now(), heartbeat_at = now() WHERE id = $1`,
    [session.id, ctx.runId ?? null, ctx.jobId ?? null, tokenHash(token), commit, launcher.name]
  );
  gateway.register(token, handle);
  try {
    // Held to the list, a container this launcher can see would reach more
    // than the gateway is never started (eval-launcher.ts).
    if (egressMode === "allowlist") await launcher.assertConfined();
    taskRef = await launcher.start({
      sessionId: session.id,
      token,
      gatewayUrl: config.evalGatewayUrl,
      image: config.evalSessionImage,
      egress: egressMode,
    });
    await rawQuery(`UPDATE eval_sessions SET status = 'running', task_ref = $2 WHERE id = $1`, [session.id, taskRef]);
    logger.info(`session ${session.id} started as ${taskRef}`);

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
        provider: "eval_container",
        model: `eval-session/${launcher.name}`,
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
        `UPDATE eval_sessions SET spent_micro_usd = $2, hosting_micro_usd = $3, calls = $4, heartbeat_at = now()
          WHERE id = $1 RETURNING status`,
        [session.id, Math.round(meter.billedMicroUsd), hosting, calls]
      );
      await rawQuery(`UPDATE actions SET updated_at = now() WHERE id = $1 AND status = 'running'`, [action.id]);
      if (row?.status === "cancelling") {
        status = "cancelled";
        break;
      }
      // The container reached the internet without the gateway: it was given
      // nothing (the gateway holds the brief, the checkout, the graph and
      // model calls until a probe passes), and it is stopped now.
      const probed = probe as { confined: boolean; reached: string[] } | null;
      if (egressMode === "allowlist" && probed && !probed.confined) {
        status = "failed";
        error =
          `the session's container reached the internet without the gateway (${probed.reached.join(", ") || "a public address"}), ` +
          `so it was stopped before it was told its brief. Its network must reach nothing but the gateway; ` +
          `docs/eval-sessions.md, "Its network", says how`;
        break;
      }
      if (result) {
        const r = result as EvalResult;
        status = r.report?.ended_without_report ? "failed" : meter.billedMicroUsd >= ceiling ? "budget" : "completed";
        if (r.report?.ended_without_report && typeof r.report.outcome === "string") error = r.report.outcome;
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
    if (taskRef) await launcher.stop(taskRef, `eval session ${status}`).catch(() => null);
  }

  // What came back.
  const back = result as EvalResult | null;
  let pushed: { branch: string; headSha: string } | null = null;
  if (back?.patches_b64) {
    const patches = Buffer.from(back.patches_b64, "base64");
    if (patches.length > 0) {
      pushed = await pushSessionBranch({ sessionId: session.id, baseSha: commit, patches }).catch((err) => {
        error = `${error ? `${error}; ` : ""}its changes could not be pushed: ${err instanceof Error ? err.message : err}`;
        return null;
      });
    }
  }
  let transcript: Buffer | null = null;
  if (back?.transcript_gz_b64) {
    transcript = Buffer.from(back.transcript_gz_b64, "base64");
  }
  let transcriptBytes: number | null = null;
  if (transcript) {
    try {
      transcriptBytes = gunzipSync(transcript).length;
    } catch {
      transcriptBytes = null;
    }
  }
  await rawQuery(
    `UPDATE eval_sessions SET status = $2, report = $3::jsonb, branch = $4, head_sha = $5, diff_stat = $6,
            transcript_gz = $7, transcript_bytes = $8, spent_micro_usd = $9, hosting_micro_usd = $10, calls = $11,
            error = coalesce($12, error), finished_at = now()
      WHERE id = $1`,
    [
      session.id,
      status,
      back?.report ? JSON.stringify(back.report) : null,
      pushed?.branch ?? null,
      pushed?.headSha ?? null,
      back?.diff_stat ?? null,
      transcript,
      transcriptBytes,
      Math.round(meter.billedMicroUsd),
      hosting,
      calls,
      error,
    ]
  );
  const closed = await getEvalSession(session.id);
  if (closed?.report) {
    const sourceIds = await fileAsSources(closed).catch((err) => {
      logger.error(`filing ${session.id} as a source failed:`, err instanceof Error ? err.message : err);
      return [] as string[];
    });
    if (sourceIds.length) await rawQuery(`UPDATE eval_sessions SET source_ids = $2::uuid[] WHERE id = $1`, [session.id, sourceIds]);
  }
  if (ctx.trace) {
    recordAgentStep(ctx.trace, "completion", {
      instrument: "eval_session",
      closed: status,
      error,
      egress: {
        mode: egressMode,
        probe,
        tunnels: Object.fromEntries(tunnels),
      },
      report: back?.report ?? null,
      branch: pushed?.branch ?? null,
      head_sha: pushed?.headSha ?? null,
      diff_stat: back?.diff_stat ?? null,
      transcript_bytes: transcriptBytes,
      spent_micro_usd: Math.round(meter.billedMicroUsd),
      hosting_micro_usd: hosting,
      calls,
    });
  }
  logger.info(`session ${session.id} closed ${status} at ${(meter.billedMicroUsd / 1e6).toFixed(2)} USD`);
}

/** The process: the gateway, and a loop over the ledger that starts each session it can take. */
async function main(): Promise<void> {
  await startStoredSettings();
  const config = loadConfig();
  if (!config.evalSessionsEnabled) {
    consoleLogger.info("EVAL_SESSIONS_ENABLED is not true; the worker has nothing to do and exits.");
    return;
  }
  const gateway = startGateway(config.evalGatewayPort, consoleLogger.info);
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const live = new Set<Promise<unknown>>();
  while (!stopping) {
    const started = await startNextEvalAction(gateway).catch((err) => {
      consoleLogger.error("tick failed:", err instanceof Error ? err.message : err);
      return null;
    });
    if (started?.disabled) break;
    if (started) {
      const p = started.done
        .catch((err) => consoleLogger.error("session failed:", err instanceof Error ? err.message : err))
        .finally(() => live.delete(p));
      live.add(p);
      continue;
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  // A stopping worker leaves its sessions' rows running; the worker that
  // next takes them closes them as orphaned and stops their containers.
  await gateway.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
    .catch((err) => {
      consoleLogger.error(err);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}

/**
 * Where a session's container may reach through the gateway
 * (docs/eval-sessions.md, "Its network"): the hosts the deployment's own
 * agents may fetch from, so that the copy of Minerval the session runs reads
 * what the deployment would, and the session's own list
 * (eval_sessions.allowed_hosts, the package registries to start with).
 * Where the deployment holds its agents' fetches to a list (fetches.allowlist,
 * in force by default where it holds material at a label other than
 * `public`), that list and the session's; where it does not, any public
 * host, as its agents may. Asked at each request, so a change is in force at
 * once.
 */
export async function sessionHosts(): Promise<readonly string[] | "any"> {
  if (!(await fetchListInForce())) return "any";
  return [...new Set([...loadConfig().evalSessionAllowedHosts, ...fetchHosts()])];
}

/**
 * The machine's settings a copy of Minerval takes from the deployment: those
 * that decide what it does (who reads it, its labels, which provider may see
 * what), not facts about the machine it runs on, which the copy has its own
 * of (its database, its port, its queues), nor secrets.
 */
const COPIED_MACHINE_SETTINGS = new Set([
  "ENVIRONMENT",
  "PROVIDER_LABELS",
  "READS",
  "MEMBERS_LABEL",
  "PUBLISHED_LABEL",
  "SUPPORT_ACT_MAX_OWLS",
  "SUPPORT_DAY_MAX_OWLS",
  "SIGN_IN_VALID_HOURS",
  "EVENT_WEBHOOK_ALLOWED_HOSTS",
]);

/**
 * What the session's start tells its runner of the deployment the copy of
 * Minerval it runs stands for (docs/eval-sessions.md, "The copy runs as the
 * deployment does"):
 *
 *   providers  The providers besides Anthropic the gateway relays to (those
 *              the deployment holds a key for, and its declared endpoints
 *              with their rates). Whether one is allowed and cleared for the
 *              session's label is asked at each call. And the outside
 *              services it has that the gateway relays (eval-services.ts).
 *   settings   Every setting the deployment has set, as its environment
 *              variable holds it: in the machine's environment or config
 *              file, or by its administrators in the app. The runner writes
 *              them into the copy's .env, so the copy starts as the
 *              deployment runs; a setting left unset takes the checkout's
 *              default, as it would on the deployment running that commit.
 *              No secret is among them, and no fact about the deployment's
 *              machine.
 *   models     The model each role runs on, set or default, for the brief.
 */
export function relayedProviders(): {
  providers: {
    openai: boolean;
    openrouter: boolean;
    endpoints: { name: string; input_usd_per_mtok: number; output_usd_per_mtok: number }[];
    services: string[];
  };
  settings: Record<string, string>;
  models: Record<string, string>;
} {
  const config = loadConfig();
  const stored = storedSettings().now;
  const settings: Record<string, string> = {};
  const models: Record<string, string> = {};
  for (const row of SETTINGS) {
    if (row.retired || row.secret || row.key.startsWith("eval_sessions.")) continue;
    if (row.where === "machine" && !COPIED_MACHINE_SETTINGS.has(row.env)) continue;
    const text = process.env[row.env] ?? (row.where === "machine" ? undefined : stored[row.env]);
    if (text !== undefined && text !== "") settings[row.env] = text;
    if (row.key.startsWith("models.") && row.field) {
      const value = (config as unknown as Record<string, unknown>)[row.field];
      if (typeof value === "string" && value) models[row.env] = value;
    }
  }
  return {
    providers: {
      openai: Boolean(config.openaiApiKey),
      openrouter: Boolean(config.openrouterApiKey),
      endpoints: config.modelEndpoints.map((e) => ({
        name: e.name,
        input_usd_per_mtok: e.inputUsdPerMtok,
        output_usd_per_mtok: e.outputUsdPerMtok,
      })),
      services: Object.keys(evalServices(config)),
    },
    settings,
    models,
  };
}
