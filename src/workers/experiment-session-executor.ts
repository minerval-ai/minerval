/**
 * The experiment session worker (docs/experiment-sessions.md, #1351): the
 * drain over the ledger's `experiment_session` kind, and the gateway its
 * sessions' model calls go through. Its own process
 * (`npm run worker:experiment`), as the eval session worker is.
 *
 * The ledger, the run, the container and the watch are the container session
 * harness's (session-harness.ts). What is experiment sessions' own is here:
 *
 *   - Two kinds of model call. The session's own (Claude Code designing,
 *     writing and reading) on the gateway's ordinary routes, and calls to
 *     the models under test on its /test/ routes, where Inspect is pointed.
 *     Both are relayed through the LLM seam on the session's budget and
 *     logged on its run; a call under test is logged as one, with the model
 *     that served it.
 *   - Pre-registration (constitution §IV.1). The /test/ routes are held
 *     until the session has posted its plan to /session/preregistration:
 *     what it will run, on which models, and how it will judge the result.
 *     The plan's hash is a step of the run, before any call it covers. A
 *     later post is an amendment and must say why; it is recorded in order,
 *     with how many calls under test came before it, so a reader sees what
 *     was decided before the data and what after.
 *   - What comes back: the report, the workspace (its code, Inspect's logs,
 *     its data) and the transcript, kept on the row; the report filed as a
 *     source on the claims the session bears on, and delivered to the agent
 *     or mandate that asked.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOpenLabel } from "../labels.js";
import { getGithubBearer, githubAuthConfigured } from "../services/github-app-auth.js";
import { rawQuery, closeDb } from "../db/client.js";
import { loadConfig } from "../config.js";
import { startStoredSettings } from "../services/settings-service.js";
import { relayMessages, relayOpenAiDialect } from "../llm/client.js";
import { getConstitution } from "../llm/prompts/constitution.js";
import {
  experimentLauncher,
  getExperimentSession,
  renderExperimentReport,
  type ExperimentSessionRow,
  type Preregistration,
} from "../services/experiment-session-service.js";
import type { SessionLauncher } from "../services/session-launcher.js";
import { RequestDeltas, startGateway, type Gateway } from "../services/session-gateway.js";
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

export const EXPERIMENT_AGENT = "experiment_session";

const consoleLogger: Logger = prefixedLogger("[experiment]");

/** The longest plan the gateway records: a plan is read, so it is text a person can read through. */
export const MAX_PLAN_CHARS = 100_000;
/** The shortest: what will be run, on which models, and how the result will be judged. */
export const MIN_PLAN_CHARS = 200;

/** The prefix of a session's branch in EXPERIMENT_SESSION_REPO; the session's id follows it. */
export const EXPERIMENT_BRANCH_PREFIX = "experiment/";

/** What the runner hands back (POST /session/result). */
export interface ExperimentResult {
  report: Record<string, unknown> | null;
  /** The workspace's history (code, Inspect's logs, data) as a git bundle, base64. */
  workspace_bundle_b64?: string | null;
  /** The session's transcript: its JSONL files, concatenated and gzipped, base64. */
  transcript_gz_b64?: string | null;
}

/**
 * The pre-registration book of one live session: the plans in order, and
 * the calls under test relayed so far by model. Held in the worker; each
 * entry is also written to the row and the run as it is made.
 */
export class PreregistrationBook {
  readonly entries: Preregistration[] = [];
  readonly tested = new Map<string, { calls: number; served: Set<string> }>();
  private callsUnderTest = 0;

  constructor(private readonly sessionId: string) {}

  /** Why a call to a model under test is refused now, or null when it may go. */
  refusal(): string | null {
    if (this.entries.length > 0) return null;
    return (
      "This session has not pre-registered, so the gateway relays no call to a model under test yet (constitution " +
      "§IV.1 on settling the analysis before seeing the result; docs/experiment-sessions.md). Pre-register with the " +
      "preregister tool: the hypothesis, the claims it bears on and how each outcome would bear on them, the design, " +
      "the models, the analysis, the sample size and stopping rule, and what would count as a null. Exploration can " +
      "be pre-registered as exploratory. The plan's hash is recorded on the session's run before any call it covers. " +
      "Calls to your own model on the ordinary routes are not held."
    );
  }

  /** A call under test was relayed: which model was asked for and which answered. */
  noteCall(model: string, servedModel: string | null | undefined): void {
    this.callsUnderTest += 1;
    const t = this.tested.get(model) ?? { calls: 0, served: new Set<string>() };
    t.calls += 1;
    if (servedModel) t.served.add(servedModel);
    this.tested.set(model, t);
  }

  modelsUnderTest(): Record<string, { calls: number; served: string[] }> {
    return Object.fromEntries([...this.tested].map(([m, t]) => [m, { calls: t.calls, served: [...t.served] }]));
  }

  /** POST /session/preregistration: { plan, amends? }. */
  async register(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const plan = typeof body.plan === "string" ? body.plan.trim() : "";
    const amends = typeof body.amends === "string" ? body.amends.trim() : "";
    if (plan.length < MIN_PLAN_CHARS) {
      return {
        status: 400,
        body: {
          error:
            `A plan states the hypothesis, the design, the models, the analysis, the sample size and stopping rule, ` +
            `and what would count as a null (at least ${MIN_PLAN_CHARS} characters).`,
        },
      };
    }
    if (plan.length > MAX_PLAN_CHARS) {
      return { status: 400, body: { error: `A plan is at most ${MAX_PLAN_CHARS} characters; put the code in the workspace and name it.` } };
    }
    if (this.entries.length > 0 && !amends) {
      return {
        status: 400,
        body: {
          error:
            "The experiment is already pre-registered. A new plan is an amendment: give `amends`, why the plan changed " +
            "and whether anything seen under test led to the change. It is recorded in order with the rest.",
        },
      };
    }
    const entry: Preregistration = {
      n: this.entries.length + 1,
      sha256: createHash("sha256").update(plan, "utf8").digest("hex"),
      at: new Date().toISOString(),
      plan,
      amends: this.entries.length > 0 ? amends : null,
      calls_before: this.callsUnderTest,
    };
    // On the run first, then the row: the run is the record a reader checks against.
    traceStep("tool_results", { results: [{ name: "preregistration", input: { amends: entry.amends }, output: entry }] });
    await rawQuery(
      `UPDATE experiment_sessions SET preregistrations = preregistrations || $2::jsonb WHERE id = $1`,
      [this.sessionId, JSON.stringify([entry])]
    );
    this.entries.push(entry);
    return { status: 200, body: { n: entry.n, sha256: entry.sha256, at: entry.at, calls_before: entry.calls_before } };
  }
}

/**
 * File the session's report as a source on each claim it bears on: one
 * source row holding the report and its pre-registrations, at an address on
 * this deployment's API, and a message in each claim's inbox pointing its
 * Steward to it. The graph's ordinary machinery then judges what the
 * experiment shows; the session decides nothing about the claims itself.
 */
async function fileAsSources(session: ExperimentSessionRow): Promise<string[]> {
  if (session.claim_ids.length === 0 || !session.report || session.report.ended_without_report) return [];
  const config = loadConfig();
  const base = (config.publicApiBaseUrl || "").replace(/\/$/, "");
  const url = `${base}/experiment-sessions/${session.id}/report`;
  const content = renderExperimentReport(session);
  const source = await getOrCreateSource({
    url,
    title: reportTitle("Experiment", session.report, session.brief),
    content,
  });
  for (const claimId of session.claim_ids) {
    await postMessage({
      nodeId: claimId,
      trigger: "experiment_session_result",
      sender: { kind: "system", ref: session.id },
      body:
        `An experiment commissioned to bear on this claim has reported, and its report is source ${source.id} ` +
        `(${url}). Weigh it as you would any source: what it ran, on which models, whether it kept to what it ` +
        `pre-registered, and whether the result supports what it concludes.\n\n${content.slice(0, 12000)}`,
    }).catch(() => null);
  }
  return [source.id];
}

/** Where the report goes when an agent asked for it: its node's inbox, or its mandate's. */
async function deliver(session: ExperimentSessionRow): Promise<void> {
  const text = renderExperimentReport(session, { files: false });
  const filedThere = session.source_ids.length > 0 && session.deliver_to_node && session.claim_ids.includes(session.deliver_to_node);
  if (session.deliver_to_node && !filedThere) {
    await postMessage({
      nodeId: session.deliver_to_node,
      trigger: "experiment_session_report",
      sender: { kind: "system", ref: session.id },
      body: text,
    });
  }
  if (session.grant_id) {
    await raiseToMandate({
      grantId: session.grant_id,
      kind: "outcome",
      targetRef: session.id,
      source: "an experiment session the mandate commissioned",
      summary: text.slice(0, 4000),
      detail: { experiment_session_id: session.id, status: session.status },
    });
  }
}

/**
 * Where a session's container may reach through the gateway: as for eval
 * sessions, the fetch list with the session's own
 * (experiment_sessions.allowed_hosts) where a session is held to one
 * (egress-hosts.ts, sessionListInForce); any public host where it is not. Asked at each request.
 */
export async function experimentSessionHosts(): Promise<readonly string[] | "any"> {
  if (!(await sessionListInForce())) return "any";
  return [...new Set([...loadConfig().experimentSessionAllowedHosts, ...fetchHosts()])];
}

/** The providers whose models the session can call under test, as the gateway's routes name them. */
function providersUnderTest(): Record<string, unknown> {
  const config = loadConfig();
  return {
    anthropic: { base_path: "/test", api: "messages" },
    ...(config.openaiApiKey ? { openai: { base_path: "/test/openai/v1", api: "responses" } } : {}),
    ...(config.openrouterApiKey ? { openrouter: { base_path: "/test/openrouter/v1", api: "chat/completions" } } : {}),
    endpoints: config.modelEndpoints.map((e) => ({
      name: e.name,
      base_path: `/test/endpoints/${e.name}/v1`,
      api: "chat/completions",
      input_usd_per_mtok: e.inputUsdPerMtok,
      output_usd_per_mtok: e.outputUsdPerMtok,
    })),
  };
}

/** The pre-registration book of each live session, for finish to keep its models under test. */
const books = new Map<string, PreregistrationBook>();

/**
 * Experiment sessions as the container session harness serves them: the
 * brief, the claims and the providers under test given to the runner, the
 * pre-registration route and the hold on the /test/ routes served, and what
 * comes back kept and filed.
 */
const run = promisify(execFile);

/** Whether GitHub says EXPERIMENT_SESSION_REPO is private: null when it would not say. */
async function repoIsPrivate(): Promise<boolean | null> {
  const config = loadConfig();
  try {
    const bearer = githubAuthConfigured() ? await getGithubBearer() : "";
    const res = await fetch(`${config.githubApiBaseUrl}/repos/${config.experimentSessionRepo}`, {
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), accept: "application/vnd.github+json" },
    });
    if (!res.ok) return null;
    return Boolean(((await res.json()) as { private?: boolean }).private);
  } catch {
    return null;
  }
}

/**
 * Why this session may not start, or null. Its history is pushed to
 * EXPERIMENT_SESSION_REPO, and its commits can quote its brief and the
 * claims it bears on, which are at its label; so a session at a label not
 * everyone reads pushes only to a repository GitHub says is private. Asked
 * before anything is spent.
 */
export async function experimentRepoRefused(
  label: string,
  isPrivate: () => Promise<boolean | null> = repoIsPrivate
): Promise<string | null> {
  const config = loadConfig();
  if (!config.experimentSessionRepo.trim()) {
    return "This deployment names no repository for experiment sessions (EXPERIMENT_SESSION_REPO), so the session's history would have nowhere to go. Nothing was spent.";
  }
  if (config.reads === "open" && isOpenLabel(label)) return null;
  const known = await isPrivate();
  if (known === true) return null;
  return (
    `This session works at label "${label}", which not everyone may read, but its history is pushed to ` +
    `${config.experimentSessionRepo}, which ` +
    (known === false ? `is public` : `GitHub would not say is private`) +
    `, and its commits can quote its brief and the claims it bears on. Set experiment_sessions.repo to a private ` +
    `repository. Nothing was spent.`
  );
}

/**
 * Push the session's history as its branch (experiment/<id>) of
 * EXPERIMENT_SESSION_REPO, from the bundle the runner handed back. The
 * history goes as the session made it, so the commit ids its report quotes
 * are there; the runner took .github/workflows and files GitHub refuses out
 * of it first (experiment-session/workspace-bundle.mjs). The container never
 * held a credential: the worker pushes, so the branch is always under the
 * prefix.
 */
export async function pushExperimentBranch(input: {
  sessionId: string;
  bundle: Buffer;
  /** Where the repository is, given the credential; GitHub's, unless a test names another. */
  remote?: (bearer: string) => string;
}): Promise<{ branch: string; headSha: string }> {
  const config = loadConfig();
  const bearer = await getGithubBearer();
  if (!bearer) throw new Error("No GitHub credential is configured (GITHUB_APP_* or GITHUB_TOKEN), so the branch could not be pushed.");
  const branch = `${EXPERIMENT_BRANCH_PREFIX}${input.sessionId}`;
  const remote = (input.remote ?? ((b: string) => `https://x-access-token:${b}@github.com/${config.experimentSessionRepo}.git`))(bearer);
  const dir = await mkdtemp(join(tmpdir(), "experiment-push-"));
  const git = (...args: string[]) => run("git", args, { cwd: dir, maxBuffer: 64 * 1024 * 1024 });
  try {
    await git("init", "-q");
    const file = join(dir, ".session.bundle");
    await writeFile(file, input.bundle);
    await git("fetch", "-q", file, "HEAD");
    const headSha = (await git("rev-parse", "FETCH_HEAD")).stdout.trim();
    await git("push", "-q", remote, `${headSha}:refs/heads/${branch}`);
    return { branch, headSha };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => null);
  }
}

export const experimentSessionKind: SessionKind<ExperimentSessionRow> = {
  ledgerKind: "experiment_session",
  agent: EXPERIMENT_AGENT,
  table: "experiment_sessions",
  noun: "experiment session",
  doc: "docs/experiment-sessions.md",
  containerUsage: "experiment_container",
  enabled: () => loadConfig().experimentSessionsEnabled,
  get: getExperimentSession,
  launcher: experimentLauncher,
  async prepare(session, ceiling, launcher) {
    const config = loadConfig();
    // Before anything is spent: the history goes only where it may (experimentRepoRefused).
    const refused = await experimentRepoRefused(session.sensitivity_label);
    if (refused) throw new Error(refused);
    const hourCost = config.experimentSessionHourCostMicroUsd;
    const egressMode = config.experimentSessionEgress;
    const claims = session.claim_ids.length
      ? await rawQuery<{ id: string; text: string }>(`SELECT id, text FROM claims WHERE id = ANY($1::uuid[])`, [session.claim_ids])
      : [];
    const book = new PreregistrationBook(session.id);
    books.set(session.id, book);
    traceStep("prompt", {
      instrument: "experiment_session",
      session_id: session.id,
      brief: session.brief,
      model: session.model,
      ceiling_micro_usd: ceiling,
      hour_cost_micro_usd: hourCost,
      claims,
      providers_under_test: providersUnderTest(),
      launcher: launcher.name,
      image: config.experimentSessionImage,
      egress: egressMode,
      ...(egressMode === "allowlist" ? { allowed_hosts: await experimentSessionHosts() } : {}),
    });
    const deltas = new RequestDeltas();
    return {
      image: config.experimentSessionImage,
      gatewayUrl: config.experimentGatewayUrl,
      hourCostMicroUsd: hourCost,
      egress: { mode: egressMode, hosts: experimentSessionHosts },
      handle: {
        start: async () => ({
          session_id: session.id,
          branch: `${EXPERIMENT_BRANCH_PREFIX}${session.id}`,
          brief: session.brief,
          model: session.model,
          budget: { ceiling_micro_usd: ceiling, hour_cost_micro_usd: hourCost },
          claims,
          requested_by: session.requested_by,
          providers_under_test: providersUnderTest(),
          preregistered: book.entries.length > 0,
          egress:
            egressMode === "allowlist" ? { mode: egressMode, hosts: await experimentSessionHosts() } : { mode: egressMode },
          model_prices: await storedModelPrices().catch(() => null),
          // The session carries the constitution (§VII.3): its report is
          // weighed by the graph's standards of evidence, so it works to them.
          constitution: getConstitution(),
        }),
        relay: async (input) => {
          // The session's own calls are recorded as deltas of its growing
          // conversation; a call under test is recorded whole, as data.
          const result = await relayMessages({
            ...input,
            record: input.path === "messages" && !input.underTest ? deltas.record(input.body) : undefined,
          });
          if (input.underTest && input.path === "messages") book.noteCall(String(input.body.model ?? ""), result.servedModel);
          return result;
        },
        relayOpenAiDialect: async (input) => {
          const result = await relayOpenAiDialect(input);
          if (input.underTest) {
            const asked = String(input.body.model ?? "");
            const named = input.provider.kind === "endpoint" ? `endpoint:${input.provider.name}/${asked}` : asked;
            book.noteCall(named, result.servedModel);
          }
          return result;
        },
        underTest: { refusal: () => book.refusal() },
        routes: { "/session/preregistration": (body) => book.register(body) },
      },
    };
  },
  async finish(session, outcome) {
    const back = outcome.result as ExperimentResult | null;
    let error = outcome.error;
    const unzip = (b64: string | null | undefined): { gz: Buffer | null; bytes: number | null } => {
      if (!b64) return { gz: null, bytes: null };
      const gz = Buffer.from(b64, "base64");
      try {
        return { gz, bytes: gunzipSync(gz).length };
      } catch {
        return { gz, bytes: null };
      }
    };
    const transcript = unzip(back?.transcript_gz_b64);
    let pushed: { branch: string; headSha: string } | null = null;
    if (back?.workspace_bundle_b64) {
      const bundle = Buffer.from(back.workspace_bundle_b64, "base64");
      pushed = await pushExperimentBranch({ sessionId: session.id, bundle }).catch((err) => {
        error = `${error ? `${error}; ` : ""}its history could not be pushed: ${err instanceof Error ? err.message : err}`;
        return null;
      });
    }
    const tested = books.get(session.id)?.modelsUnderTest() ?? {};
    books.delete(session.id);
    await rawQuery(
      `UPDATE experiment_sessions SET status = $2, report = $3::jsonb, branch = $4, head_sha = $5,
              transcript_gz = $6, transcript_bytes = $7, spent_micro_usd = $8, hosting_micro_usd = $9, calls = $10,
              models_under_test = $11::jsonb, error = coalesce($12, error), finished_at = now()
        WHERE id = $1`,
      [
        session.id,
        outcome.status,
        back?.report ? JSON.stringify(back.report) : null,
        pushed?.branch ?? null,
        pushed?.headSha ?? null,
        transcript.gz,
        transcript.bytes,
        outcome.spentMicroUsd,
        outcome.hostingMicroUsd,
        outcome.calls,
        JSON.stringify(tested),
        error,
      ]
    );
    const closed = await getExperimentSession(session.id);
    if (closed?.report) {
      const sourceIds = await fileAsSources(closed).catch((err) => {
        consoleLogger.error(`filing ${session.id} as a source failed:`, err instanceof Error ? err.message : err);
        return [] as string[];
      });
      if (sourceIds.length) await rawQuery(`UPDATE experiment_sessions SET source_ids = $2::uuid[] WHERE id = $1`, [session.id, sourceIds]);
    }
    traceStep("completion", {
      instrument: "experiment_session",
      closed: outcome.status,
      error,
      egress: outcome.egress,
      preregistrations: (closed?.preregistrations ?? []).map(({ n, sha256, at, amends, calls_before }) => ({ n, sha256, at, amends, calls_before })),
      models_under_test: tested,
      report: back?.report ?? null,
      branch: pushed?.branch ?? null,
      head_sha: pushed?.headSha ?? null,
      transcript_bytes: transcript.bytes,
      spent_micro_usd: outcome.spentMicroUsd,
      hosting_micro_usd: outcome.hostingMicroUsd,
      calls: outcome.calls,
    });
  },
  deliver,
};

export type ExperimentProcessResult = ProcessResult;

/** Take the next covered `experiment_session` row, if any, and start serving it. */
export async function startNextExperimentAction(
  gateway: Gateway,
  opts: { logger?: Logger; launcher?: SessionLauncher; watchMs?: number } = {}
): Promise<{ disabled: true } | { disabled?: false; done: Promise<ExperimentProcessResult> } | null> {
  return startNextSession(experimentSessionKind, gateway, { ...opts, logger: opts.logger ?? consoleLogger });
}

/** Take the next row and serve it to its end (tests, a harness). */
export async function processNextExperimentAction(
  gateway: Gateway,
  opts: { logger?: Logger; launcher?: SessionLauncher; watchMs?: number } = {}
): Promise<ExperimentProcessResult> {
  return processNextSession(experimentSessionKind, gateway, { ...opts, logger: opts.logger ?? consoleLogger });
}

async function main(): Promise<void> {
  await startStoredSettings();
  const config = loadConfig();
  if (!config.experimentSessionsEnabled) {
    consoleLogger.info("EXPERIMENT_SESSIONS_ENABLED is not true; the worker has nothing to do and exits.");
    return;
  }
  const gateway = startGateway(config.experimentGatewayPort, consoleLogger.info);
  await runWorker(experimentSessionKind, gateway, consoleLogger);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
    .catch((err) => {
      consoleLogger.error(err);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}
