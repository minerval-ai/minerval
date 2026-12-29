/**
 * The eval session worker (docs/eval-sessions.md, #1183): the drain over the
 * ledger's `eval_session` kind, and the gateway its sessions' model calls go
 * through. Its own process (`npm run worker:eval`), like the solver's, since
 * a session lasts hours.
 *
 * The ledger, the run, the container and the watch are the container session
 * harness's (session-harness.ts), which experiment sessions share. What is
 * eval sessions' own is here: the commit the checkout starts from, the copy of
 * Minerval the session runs (its providers, settings, outside services,
 * embeddings and prices, relayed through the gateway), the graph's read
 * tools, and what is done with what comes back: its changes pushed as a
 * branch, its report filed as a source on the claims it bears on, and the
 * report delivered to the agent or mandate that asked.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { AsyncResource } from "node:async_hooks";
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
import { relayMessages, relayOpenAiDialect } from "../llm/client.js";
import { SETTINGS } from "../settings-registry.js";
import {
  evalLauncher,
  getEvalSession,
  renderEvalReport,
  type EvalSessionRow,
} from "../services/eval-session-service.js";
import type { SessionLauncher } from "../services/session-launcher.js";
import { RequestDeltas, startGateway, type Gateway } from "../services/session-gateway.js";
import { getGithubBearer, githubAuthConfigured } from "../services/github-app-auth.js";
import { createEvalGraphTools } from "../services/eval-graph-tools.js";
import { embedTexts } from "../services/embedding-service.js";
import { evalServices } from "../services/eval-services.js";
import { deploymentMigrations, exportGraphData } from "../services/eval-data.js";
import { storedModelPrices } from "../services/model-price-service.js";
import { fetchHosts, sessionListInForce } from "../services/egress-hosts.js";
import { postMessage } from "../services/inbox-service.js";
import { raiseToMandate } from "../services/mandate-inbox-service.js";
import { getOrCreateSource } from "../services/source-service.js";
import { reportTitle } from "../services/session-report-text.js";
import {
  prefixedLogger,
  processNextSession,
  runWorker,
  startNextSession,
  traceStep,
  type Logger,
  type ProcessResult,
  type SessionKind,
} from "./session-harness.js";

const run = promisify(execFile);

export const EVAL_AGENT = "eval_session";

const consoleLogger: Logger = prefixedLogger("[eval]");

export type EvalProcessResult = ProcessResult;

/** What the runner hands back (POST /session/result). */
export interface EvalResult {
  report: Record<string, unknown> | null;
  /** `git format-patch --stdout` of the session's commits on top of the checkout, base64. */
  patches_b64?: string | null;
  diff_stat?: string | null;
  /** The session's transcript: its JSONL files, concatenated and gzipped, base64. */
  transcript_gz_b64?: string | null;
}

/**
 * A read of the repository a session's code comes from
 * (EVAL_SESSION_SOURCE_REPO): with the deployment's GitHub credential where
 * it has one, and without where that credential does not reach it (a
 * credential limited to the private repository, reading the public one).
 */
async function fromSourceRepo(path: string, accept = "application/vnd.github+json"): Promise<Response> {
  const config = loadConfig();
  const url = `${config.githubApiBaseUrl}/repos/${config.evalSessionSourceRepo}/${path}`;
  const bearer = githubAuthConfigured() ? await getGithubBearer().catch(() => "") : "";
  if (bearer) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${bearer}`, accept } });
    if (![401, 403, 404].includes(res.status)) return res;
  }
  return fetch(url, { headers: { accept } });
}

/**
 * The commit a session checks out. Unless its commission named another
 * ("HEAD" where it named none), the commit the deployment runs
 * (build.commit), so the copy runs the code and schema the deployment does;
 * else the commit `ref` names in the source repository, or `ref` itself when
 * that cannot be asked.
 */
export async function resolveCommit(ref: string, ask: (path: string) => Promise<Response> = fromSourceRepo): Promise<string> {
  const config = loadConfig();
  if (ref === "HEAD" && config.gitSha && /^[0-9a-f]{40}$/.test(config.gitSha)) return config.gitSha;
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  try {
    const res = await ask(`commits/${encodeURIComponent(ref)}`);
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

/** The source and private repositories on GitHub, as git reaches them. */
function githubRemotes(bearer: string) {
  const config = loadConfig();
  return {
    source: `https://github.com/${config.evalSessionSourceRepo}.git`,
    sourceWithCredential: `https://x-access-token:${bearer}@github.com/${config.evalSessionSourceRepo}.git`,
    target: `https://x-access-token:${bearer}@github.com/${config.evalSessionRepo}.git`,
  };
}

/**
 * Push the session's commits as its branch, to the private repository
 * (EVAL_SESSION_REPO). The checkout's commit is read from the source
 * repository, and its tree goes into the private one as the branch's base:
 * a child of the private repository's main, so that only this tree is
 * pushed and none of the source's history, with the private repository's
 * own .github/workflows kept as they are, since GitHub lets no token without
 * the workflows permission change them (and none of the source's workflows
 * belongs there: Deploy runs on a push). The session's patches are applied
 * on it, and the branch is pushed with the worker's GitHub credential. The
 * container never held one; this is the only place the branch is written,
 * so it is always under the configured prefix.
 */
export async function pushSessionBranch(input: {
  sessionId: string;
  baseSha: string;
  patches: Buffer;
  /** Where the repositories are, given the credential; GitHub's, unless a test names others. */
  remotes?: (bearer: string) => { source: string; sourceWithCredential: string; target: string };
}): Promise<{ branch: string; headSha: string }> {
  const config = loadConfig();
  const bearer = await getGithubBearer();
  if (!bearer) throw new Error("No GitHub credential is configured (GITHUB_APP_* or GITHUB_TOKEN), so the branch could not be pushed.");
  const branch = `${config.evalSessionBranchPrefix}${input.sessionId}`;
  const dir = await mkdtemp(join(tmpdir(), "eval-push-"));
  const remotes = (input.remotes ?? githubRemotes)(bearer);
  const remote = remotes.target;
  const { source, sourceWithCredential } = remotes;
  const git = (...args: string[]) =>
    run("git", ["-c", "user.name=Minerval eval session", "-c", "user.email=eval-session@minerval.invalid", ...args], {
      cwd: dir,
      maxBuffer: 64 * 1024 * 1024,
    });
  const rev = async (ref: string) => (await git("rev-parse", ref)).stdout.trim();
  try {
    await git("init", "-q");
    // The checkout's commit, from the source repository: public, or else
    // reached with the credential.
    await git("fetch", "-q", "--depth=1", source, input.baseSha).catch(() =>
      git("fetch", "-q", "--depth=1", sourceWithCredential, input.baseSha)
    );
    const checkout = await rev("FETCH_HEAD");
    // The private repository's main, if it has one yet.
    const main = await git("fetch", "-q", "--depth=1", remote, "main")
      .then(() => rev("FETCH_HEAD"))
      .catch(() => null);
    await git("read-tree", "--reset", checkout);
    await git("rm", "-r", "-q", "--cached", "--ignore-unmatch", ".github/workflows");
    if (main && (await git("ls-tree", "-d", main, ".github/workflows")).stdout.trim()) {
      await git("read-tree", "--prefix=.github/workflows/", `${main}:.github/workflows`);
    }
    const tree = (await git("write-tree")).stdout.trim();
    const base = (
      await git(
        "commit-tree",
        tree,
        ...(main ? ["-p", main] : []),
        "-m",
        `Minerval at ${input.baseSha}, as eval session ${input.sessionId} checked it out\n\n` +
          `The tree of ${config.evalSessionSourceRepo} at ${input.baseSha}, with this repository's own .github/workflows.`
      )
    ).stdout.trim();
    await git("checkout", "-q", "-f", "-b", branch, base);
    const mbox = join(dir, ".session.patch");
    await writeFile(mbox, input.patches);
    await git("am", "-q", "--keep-cr", mbox);
    const headSha = await rev("HEAD");
    await git("push", "-q", remote, `HEAD:refs/heads/${branch}`);
    return { branch, headSha };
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
    title: reportTitle("Eval", session.report, session.brief),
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
  const text = renderEvalReport(session, { files: false });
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

/**
 * Eval sessions as the container session harness serves them: the
 * checkout's commit resolved, the copy of Minerval's providers, settings,
 * services, embeddings and prices given to the runner and relayed, the
 * graph's read tools served, and what comes back kept and filed.
 */
export const evalSessionKind: SessionKind<EvalSessionRow> = {
  ledgerKind: "eval_session",
  agent: EVAL_AGENT,
  table: "eval_sessions",
  noun: "eval session",
  doc: "docs/eval-sessions.md",
  containerUsage: "eval_container",
  enabled: () => loadConfig().evalSessionsEnabled,
  get: getEvalSession,
  launcher: evalLauncher,
  async prepare(session, ceiling, launcher) {
    const config = loadConfig();
    // Before anything is spent: a copy of the graph goes only where it may (graphCopyRefused).
    if (session.data === "graph") {
      const refused = await graphCopyRefused(session.sensitivity_label);
      if (refused) throw new Error(refused);
    }
    const commit = await resolveCommit(session.commit_ref);
    const branch = `${config.evalSessionBranchPrefix}${session.id}`;
    const hourCost = config.evalSessionHourCostMicroUsd;
    // Where the container may reach (docs/eval-sessions.md, "Its network"):
    // the mode is the session's from its start; the list is read again at
    // each tunnel, so a host an administrator adds is open at once.
    const egressMode = config.evalSessionEgress;
    // The graph, as the session reads it: the Researcher's read tools, each
    // call in this run, at its label, on its budget (eval-graph-tools.ts).
    const graphTools = createEvalGraphTools({ model: session.model });
    const claims = session.claim_ids.length
      ? await rawQuery<{ id: string; text: string }>(`SELECT id, text FROM claims WHERE id = ANY($1::uuid[])`, [session.claim_ids])
      : [];
    traceStep("prompt", {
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
    const deltas = new RequestDeltas();
    return {
      image: config.evalSessionImage,
      gatewayUrl: config.evalGatewayUrl,
      hourCostMicroUsd: hourCost,
      egress: { mode: egressMode, hosts: sessionHosts },
      startColumns: { commit_ref: commit, branch: null },
      handle: {
        start: async () => ({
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
          data: {
            mode: session.data,
            run_logs: session.run_logs,
            label: session.sensitivity_label,
            // The commissioning person's account, which the session acts as
            // through the copy's API unless its eval is about another's.
            commissioner: session.requested_by === "person" ? session.requested_by_user : null,
          },
          egress: egressMode === "allowlist" ? { mode: egressMode, hosts: await sessionHosts() } : { mode: egressMode },
          ...relayedProviders({ held: egressMode === "allowlist" && (await sessionListInForce()) }),
          // The prices the deployment meters at, so the copy's own spend lines
          // and cost rows are priced as the deployment's (model-price-service.ts).
          model_prices: await storedModelPrices().catch(() => null),
        }),
        relay: async (input) =>
          relayMessages({ ...input, record: input.path === "messages" ? deltas.record(input.body) : undefined }),
        relayOpenAiDialect: async (input) => relayOpenAiDialect(input),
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
        embed: async (texts: string[]) => embedTexts(texts),
        // The deployment's graph at the session's label, read in its run
        // (eval-data.ts), where the commission asked for it.
        data:
          session.data === "graph"
            ? AsyncResource.bind((write: (chunk: string) => Promise<void>) => exportGraphData(write, { runLogs: session.run_logs }))
            : null,
        migrations: deploymentMigrations,
        checkout: () => fromSourceRepo(`tarball/${encodeURIComponent(commit)}`),
        graph: {
          definitions: graphTools.definitions,
          call: AsyncResource.bind(async (name: string, input: Record<string, unknown>) => {
            const output = await graphTools.call(name, input);
            traceStep("tool_results", { results: [{ name, input, output }] });
            return output;
          }),
        },
      },
    };
  },
  async finish(session, outcome) {
    // What came back.
    const back = outcome.result as EvalResult | null;
    let error = outcome.error;
    const commit = (await getEvalSession(session.id))?.commit_ref ?? session.commit_ref;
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
    const transcript = back?.transcript_gz_b64 ? Buffer.from(back.transcript_gz_b64, "base64") : null;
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
        outcome.status,
        back?.report ? JSON.stringify(back.report) : null,
        pushed?.branch ?? null,
        pushed?.headSha ?? null,
        back?.diff_stat ?? null,
        transcript,
        transcriptBytes,
        outcome.spentMicroUsd,
        outcome.hostingMicroUsd,
        outcome.calls,
        error,
      ]
    );
    const closed = await getEvalSession(session.id);
    if (closed?.report) {
      const sourceIds = await fileAsSources(closed).catch((err) => {
        consoleLogger.error(`filing ${session.id} as a source failed:`, err instanceof Error ? err.message : err);
        return [] as string[];
      });
      if (sourceIds.length) await rawQuery(`UPDATE eval_sessions SET source_ids = $2::uuid[] WHERE id = $1`, [session.id, sourceIds]);
    }
    traceStep("completion", {
      instrument: "eval_session",
      closed: outcome.status,
      error,
      egress: outcome.egress,
      report: back?.report ?? null,
      branch: pushed?.branch ?? null,
      head_sha: pushed?.headSha ?? null,
      diff_stat: back?.diff_stat ?? null,
      transcript_bytes: transcriptBytes,
      spent_micro_usd: outcome.spentMicroUsd,
      hosting_micro_usd: outcome.hostingMicroUsd,
      calls: outcome.calls,
    });
  },
  deliver,
};

/**
 * Take the next covered `eval_session` row, if any, and start serving it:
 * null when there is none to take, else a promise of how it ended.
 */
export async function startNextEvalAction(
  gateway: Gateway,
  opts: { logger?: Logger; launcher?: SessionLauncher; watchMs?: number } = {}
): Promise<{ disabled: true } | { disabled?: false; done: Promise<EvalProcessResult> } | null> {
  return startNextSession(evalSessionKind, gateway, { ...opts, logger: opts.logger ?? consoleLogger });
}

/** Take the next row and serve it to its end (tests, a harness). */
export async function processNextEvalAction(
  gateway: Gateway,
  opts: { logger?: Logger; launcher?: SessionLauncher; watchMs?: number } = {}
): Promise<EvalProcessResult> {
  return processNextSession(evalSessionKind, gateway, { ...opts, logger: opts.logger ?? consoleLogger });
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
  await runWorker(evalSessionKind, gateway, consoleLogger);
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
 * (docs/eval-sessions.md, "Its network").
 * Where a session is held to a list (egress-hosts.ts, sessionListInForce: by
 * default, where private material is held), the fetch list and the session's
 * own; where it is not, any public host. Asked at each request, so a change is in force at
 * once.
 */
export async function sessionHosts(): Promise<readonly string[] | "any"> {
  if (!(await sessionListInForce())) return "any";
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
 *              machine. In a session held to the fetch list, the copy's list
 *              is on, so that its agents are told of the hosts the gateway
 *              admits and not left to meet its refusals.
 *   models     The model each role runs on, set or default, for the brief.
 */
export function relayedProviders(session: { held: boolean } = { held: false }): {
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
  if (session.held) settings.FETCH_ALLOWLIST = "on";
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
