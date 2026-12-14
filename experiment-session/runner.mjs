// The runner inside an experiment session's container
// (docs/experiment-sessions.md).
//
// It asks the gateway for the session (the brief, the budget, the claims,
// the providers it can test), sets up a workspace, runs Claude Code on the
// brief through the Agent SDK, and hands back what the session produced: its
// report, its workspace (code, Inspect's logs, data) and its transcript.
//
// Two kinds of model call leave this container, both to the gateway with
// the session's token, which charges the session's budget and keeps each
// call on its run:
//
//   - The session's own (Claude Code designing, writing, reading) on the
//     gateway's ordinary routes. Claude Code's process has ANTHROPIC_BASE_URL
//     set to the gateway.
//   - The experiment's (the models under test, and any grader, judge or
//     auditor model the experiment uses) on the gateway's /test/ routes,
//     which the gateway holds until the session has pre-registered. Every
//     shell command Claude Code runs sources CLAUDE_ENV_FILE, which points
//     Inspect and the providers' SDKs there (ANTHROPIC_BASE_URL,
//     OPENAI_BASE_URL, ...).
//
// Environment, set by the launcher: EXPERIMENT_GATEWAY_URL,
// EXPERIMENT_SESSION_ID, EXPERIMENT_SESSION_TOKEN and EXPERIMENT_EGRESS.
// Nothing else is given to the container.
//
// Where EXPERIMENT_EGRESS is "allowlist", the first thing the runner does is
// try to reach the internet without the gateway and report what it found
// (POST /session/egress-probe); the gateway serves nothing private until the
// report says nothing was reached. Then every HTTPS request in the container
// goes through the gateway as its proxy, which tunnels only to the
// deployment's list of hosts.
//
// The egress probe, the proxy, the spend line and the transcript are the
// same as eval-session/runner.mjs. Each image is its own build context, so
// they are written out in both rather than shared.
import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { REPORT_FILE_LIMITS, readReportFiles } from "./report-files.mjs";

const GATEWAY = (process.env.EXPERIMENT_GATEWAY_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.EXPERIMENT_SESSION_TOKEN ?? "";
const EGRESS = process.env.EXPERIMENT_EGRESS === "open" ? "open" : "allowlist";
const WORK = "/work/experiment";
const ENV_FILE = "/work/experiment-env.sh";
const CACHE = "/work/cache";
/** The share of the budget at which the session is told to wrap up and report. */
const WRAP_UP_FRACTION = 0.85;
/**
 * The most the workspace's tarball may be. The gateway reads a session's
 * result into memory (256 MB, base64 included), so what is handed back has
 * to fit there with the transcript; this is a limit of the machine, not of
 * the budget, and the session is told it up front.
 */
const WORKSPACE_MAX_BYTES = 150 * 1024 * 1024;
/** Left out of the workspace's tarball: caches and environments anyone can rebuild. */
const EXCLUDED = [".venv", "venv", "node_modules", "__pycache__", ".cache", ".pytest_cache", ".mypy_cache"];

const usd = (micro) => `$${(Math.max(0, Number(micro)) / 1_000_000).toFixed(2)}`;

function machineSentence() {
  const read = (path) => {
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      return "";
    }
  };
  const memMax = read("/sys/fs/cgroup/memory.max");
  const memBytes = /^\d+$/.test(memMax) ? Number(memMax) : totalmem();
  const [quota, period] = read("/sys/fs/cgroup/cpu.max").split(/\s+/);
  const cpus = /^\d+$/.test(quota ?? "") && Number(period) > 0 ? Number(quota) / Number(period) : availableParallelism();
  const gb = (memBytes / 1024 ** 3).toFixed(1).replace(/\.0$/, "");
  const cpuText = Number.isInteger(cpus) ? String(cpus) : cpus.toFixed(1);
  return (
    `It has ${gb} GB of memory, ${cpuText} CPU${cpus === 1 ? "" : "s"} and no GPU. A process that goes past the ` +
    `memory is killed, so size what you run to fit. Models are called through their providers' APIs; nothing here ` +
    `can load model weights of any size.`
  );
}

async function gateway(path, init = {}) {
  const res = await fetch(`${GATEWAY}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`gateway ${path}: ${res.status} ${await res.text().catch(() => "")}`);
  return res;
}

function opens(host, port, ms = 4000) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(ms, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function probeEgress() {
  const reached = [];
  for (const address of ["1.1.1.1", "8.8.8.8", "9.9.9.9"]) {
    if (await opens(address, 443)) reached.push(`${address}:443`);
  }
  try {
    const { address } = await lookup("pypi.org");
    if (await opens(address, 443)) reached.push(`pypi.org (${address}):443`);
  } catch {
    // Not resolving is part of being confined.
  }
  return { confined: reached.length === 0, reached };
}

function useGatewayAsProxy() {
  const gw = new URL(GATEWAY);
  const proxy = `${gw.protocol}//session:${encodeURIComponent(TOKEN)}@${gw.host}`;
  const noProxy = [gw.hostname, "localhost", "127.0.0.1", "::1"].join(",");
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) process.env[name] = proxy;
  for (const name of ["NO_PROXY", "no_proxy"]) process.env[name] = noProxy;
  process.env.NODE_USE_ENV_PROXY = "1";
}

function git(...args) {
  return execFileSync("git", ["-c", "user.name=Experiment session", "-c", "user.email=experiment-session@minerval.invalid", ...args], {
    cwd: WORK,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** An environment variable name for an endpoint, as Inspect's openai-api provider reads it: <SERVICE>_BASE_URL. */
const serviceVar = (name) => name.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/**
 * What the experiment's code sees: every provider's SDK and Inspect pointed
 * at the gateway's /test/ routes with the session's token, Inspect's logs
 * kept in the workspace, and caches kept out of it.
 */
function experimentEnvironment(session) {
  const p = session.providers_under_test ?? {};
  const env = {
    ANTHROPIC_BASE_URL: `${GATEWAY}${p.anthropic?.base_path ?? "/test"}`,
    ANTHROPIC_API_KEY: TOKEN,
    INSPECT_LOG_DIR: join(WORK, "logs"),
    HF_HOME: join(CACHE, "huggingface"),
    XDG_CACHE_HOME: CACHE,
    PIP_CACHE_DIR: join(CACHE, "pip"),
  };
  if (p.openai) {
    env.OPENAI_BASE_URL = `${GATEWAY}${p.openai.base_path}`;
    env.OPENAI_API_KEY = TOKEN;
  }
  if (p.openrouter) {
    env.OPENROUTER_BASE_URL = `${GATEWAY}${p.openrouter.base_path}`;
    env.OPENROUTER_API_KEY = TOKEN;
  }
  for (const e of p.endpoints ?? []) {
    env[`${serviceVar(e.name)}_BASE_URL`] = `${GATEWAY}${e.base_path}`;
    env[`${serviceVar(e.name)}_API_KEY`] = TOKEN;
  }
  return env;
}

/** The sentence that tells the session which models it can call under test, and how. */
function providersSentence(session) {
  const p = session.providers_under_test ?? {};
  const lines = [
    `- Anthropic models: Inspect's anthropic/<model>, or the anthropic SDK (ANTHROPIC_BASE_URL is set).`,
  ];
  if (p.openai) {
    lines.push(
      `- OpenAI models: Inspect's openai/<model>. The gateway relays OpenAI's Responses API only, so pass ` +
        `-M responses_api=true for a model Inspect would otherwise call through Chat Completions.`
    );
  }
  if (p.openrouter) lines.push(`- Models on OpenRouter: Inspect's openrouter/<vendor>/<model> (Chat Completions).`);
  for (const e of p.endpoints ?? []) {
    lines.push(
      `- The deployment's endpoint "${e.name}": Inspect's openai-api/${e.name}/<model> ` +
        `(${serviceVar(e.name)}_BASE_URL and ${serviceVar(e.name)}_API_KEY are set; Chat Completions), at ` +
        `$${e.input_usd_per_mtok}/$${e.output_usd_per_mtok} per million tokens in/out.`
    );
  }
  return lines.join("\n");
}

let spendCache = { at: 0, value: null };
async function spend() {
  if (Date.now() - spendCache.at < 10_000 && spendCache.value) return spendCache.value;
  const value = await (await gateway("/session/spend")).json();
  spendCache = { at: Date.now(), value };
  return value;
}

async function spendLine() {
  try {
    const s = await spend();
    const line =
      `Experiment session budget: ${usd(s.spent_micro_usd)} spent of ${usd(s.ceiling_micro_usd)} ` +
      `(${usd(s.hosting_micro_usd)} of it this container's hours), ${usd(s.remaining_micro_usd)} left.`;
    if (s.spent_micro_usd >= WRAP_UP_FRACTION * s.ceiling_micro_usd) {
      return (
        `${line} You are past ${Math.round(WRAP_UP_FRACTION * 100)}% of the budget: commit what you have, and ` +
        `call report now with what you found, including a null, and what remains open. When the budget is spent ` +
        `the gateway relays no more model calls and the session ends.`
      );
    }
    return line;
  } catch {
    return null;
  }
}

function briefPrompt(session) {
  const b = session.budget;
  const claims = session.claims?.length
    ? `\n\nThe experiment bears on these claims in the graph:\n` +
      session.claims.map((c) => `- ${c.id}: ${c.text}`).join("\n") +
      `\n\nYour report is filed as a source on each of them when you finish, and their Stewards weigh what it ` +
      `shows. Find out what they ask; do not argue for an answer.`
    : "";
  const egress = session.egress ?? { mode: "open" };
  const network =
    egress.mode === "allowlist"
      ? `This container reaches nothing outside but the gateway. HTTP and HTTPS requests go through the gateway as ` +
        `a proxy (HTTPS_PROXY is set for pip, git, curl, Python and Node), which opens them ` +
        (egress.hosts === "any"
          ? `to any public address. `
          : `only to these hosts, each with every host under it: ${(egress.hosts ?? []).join(", ") || "none"}. `) +
        `If the experiment needs a host that is refused, say so in your report.`
      : `The container's network reaches the internet directly.`;
  return (
    `You are an experiment session: a Claude Code session commissioned to design and run an experiment on ` +
    `models, as an instrument of Minerval, a knowledge graph whose administrators will weigh what you report as ` +
    `evidence. The graph's constitution is at /work/constitution.md. Read it before you design anything, §IV.1 ` +
    `above all: your report is held to it.\n\n` +
    `The brief, from ${session.requested_by === "person" ? "the person" : `the ${session.requested_by}`} who commissioned you:\n\n` +
    `${session.brief}\n\n` +
    `Your budget is ${usd(b.ceiling_micro_usd)}. It pays for every model call you make and every call the ` +
    `experiment makes, and this container's hours at ${usd(b.hour_cost_micro_usd)} an hour, so time you spend ` +
    `idle or waiting on a slow command costs money too. You see what you have spent after each tool call. When it ` +
    `is spent, the gateway relays no more model calls and the session ends; there is no other limit on how long ` +
    `you work.\n\n` +
    `Your workspace is ${WORK}, a git repository. Python is a virtual environment with Inspect (inspect_ai), ` +
    `inspect_evals and Petri (inspect-petri) installed, with numpy, pandas, scipy and statsmodels; pip installs ` +
    `more. Inspect's logs go to ${WORK}/logs. Inspect's sandbox here is "local": there is no Docker in this ` +
    `container, so a task that needs a Docker sandbox cannot run as written. ${machineSentence()} ${network}\n\n` +
    `Two kinds of model call. Yours, as you work, go to the gateway as Claude Code's calls. The experiment's, ` +
    `to the models under test and to any grader, judge or auditor model it uses, go to the gateway's routes for ` +
    `models under test: every shell command you run has the providers' variables set to them, so Inspect and the ` +
    `providers' SDKs reach them with nothing more. The models you can call there:\n${providersSentence(session)}\n` +
    `Inspect streams only when asked, which is how the gateway relays the OpenAI-dialect calls.\n\n` +
    `Pre-registration. The gateway relays no call on the experiment's routes until you have pre-registered with ` +
    `the preregister tool (mcp__experiment__preregister): the hypothesis, the claims it bears on and how each ` +
    `outcome would bear on them, the design, the models, the analysis, the sample size and stopping rule, and what ` +
    `would count as a null. Write the analysis code first and name it in the plan. You may design and pilot with ` +
    `your own calls before that. Exploration can be pre-registered as exploratory and is then weighed as that. If ` +
    `the plan changes, pre-register again with the reason: each amendment is recorded in order with how many ` +
    `experiment calls came before it, and the report says which results it could have been shaped by.\n\n` +
    `What you hand back:\n` +
    `1. A report, through the report tool (mcp__experiment__report), outcome first, a null as plainly as any ` +
    `other result. Call it once, when you are done or near the end of your budget. Your workspace is for people ` +
    `to download and the graph's agents do not read it; the files you name in the report's evidence_files are ` +
    `filed with it, where the Stewards who weigh it can read them.\n` +
    `2. Your workspace: its code, Inspect's logs and your data, as a tarball of ${WORK} with its git history ` +
    `(caches and virtual environments left out). It must fit in ${Math.round(WORKSPACE_MAX_BYTES / 1024 / 1024)} MB ` +
    `compressed, because the gateway holds what you hand back in memory: name where a large dataset came from ` +
    `rather than keep a copy. Commit as you go, so the history shows what was done when.\n` +
    `3. Your transcript is kept whole as the record of what you did.` +
    claims
  );
}

async function collectTranscript() {
  const root = join(process.env.HOME ?? "/home/session", ".claude", "projects");
  const parts = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (name.endsWith(".jsonl")) {
        parts.push(JSON.stringify({ file: path.slice(root.length + 1) }) + "\n");
        parts.push(readFileSync(path, "utf8"));
      }
    }
  };
  walk(root);
  return parts.length ? gzipSync(Buffer.from(parts.join(""), "utf8")) : null;
}

/** The workspace as a gzipped tarball, within WORKSPACE_MAX_BYTES; files over 10 MB are left out if it is not. */
function packWorkspace() {
  const out = "/work/workspace.tar.gz";
  const pack = (extra) => {
    execFileSync("tar", ["-czf", out, ...EXCLUDED.map((e) => `--exclude=${e}`), ...extra, "-C", WORK, "."], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return readFileSync(out);
  };
  let tarball = pack([]);
  let left_out = [];
  if (tarball.length > WORKSPACE_MAX_BYTES) {
    left_out = execFileSync("find", [WORK, "-type", "f", "-size", "+10M"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((f) => f.slice(WORK.length + 1));
    tarball = pack(left_out.map((f) => `--exclude=./${f}`));
  }
  if (tarball.length > WORKSPACE_MAX_BYTES) return { tarball: null, left_out: ["the whole workspace: it did not fit"] };
  return { tarball, left_out };
}

async function main() {
  if (!GATEWAY || !TOKEN) throw new Error("EXPERIMENT_GATEWAY_URL and EXPERIMENT_SESSION_TOKEN must be set.");
  if (EGRESS === "allowlist") {
    const probe = await probeEgress();
    await gateway("/session/egress-probe", { method: "POST", body: JSON.stringify(probe) });
    if (!probe.confined) {
      console.error(`[runner] this container reaches the internet without the gateway (${probe.reached.join(", ")}); stopping.`);
      process.exit(1);
    }
    useGatewayAsProxy();
  }
  const session = await (await gateway("/session")).json();

  mkdirSync(join(WORK, "logs"), { recursive: true });
  mkdirSync(join(WORK, "preregistration"), { recursive: true });
  mkdirSync(CACHE, { recursive: true });
  writeFileSync("/work/constitution.md", session.constitution ?? "");
  git("init", "-q");
  writeFileSync(join(WORK, ".gitignore"), `${EXCLUDED.map((e) => `${e}/`).join("\n")}\n`);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "The experiment's workspace");

  // Claude Code's own calls: the gateway's ordinary routes.
  process.env.ANTHROPIC_BASE_URL = GATEWAY;
  process.env.ANTHROPIC_API_KEY = TOKEN;
  // The experiment's: every shell command Claude Code runs sources this.
  const experimentEnv = experimentEnvironment(session);
  writeFileSync(
    ENV_FILE,
    Object.entries(experimentEnv)
      .map(([k, v]) => `export ${k}='${String(v).replace(/'/g, "'\\''")}'`)
      .join("\n") + "\n"
  );
  process.env.CLAUDE_ENV_FILE = ENV_FILE;

  let report = null;
  const experimentTools = createSdkMcpServer({
    name: "experiment",
    version: "1.0.0",
    tools: [
      tool(
        "preregister",
        "Pre-register the experiment, or amend its pre-registration. The gateway relays no call to a model under " +
          "test before the first; each later one is an amendment and needs `amends`. The plan is recorded with its " +
          "hash on the session's run, kept in the workspace, and quoted with the report.",
        {
          plan: z
            .string()
            .describe(
              "The hypothesis; the claims it bears on and how each outcome would bear on them; the design; the models; " +
                "the analysis (name its code in the workspace); the sample size and stopping rule; what would count as a null."
            ),
          amends: z.string().optional().describe("For an amendment: what changed and why, and whether anything seen under test led to it."),
        },
        async (args) => {
          const res = await fetch(`${GATEWAY}/session/preregistration`, {
            method: "POST",
            headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
            body: JSON.stringify({ plan: args.plan, ...(args.amends ? { amends: args.amends } : {}) }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) return { content: [{ type: "text", text: `Not recorded: ${body.error ?? res.status}` }], isError: true };
          const file = join(WORK, "preregistration", `${String(body.n).padStart(2, "0")}.md`);
          writeFileSync(file, `${args.amends ? `Amends the plan because: ${args.amends}\n\n` : ""}${args.plan}\n`);
          try {
            git("add", "-A");
            git("commit", "-q", "-m", body.n === 1 ? `Pre-registration (sha256 ${body.sha256})` : `Amendment ${body.n - 1} (sha256 ${body.sha256})`);
          } catch (err) {
            console.error("[runner] committing the pre-registration failed:", err instanceof Error ? err.message : err);
          }
          return {
            content: [
              {
                type: "text",
                text:
                  `Recorded as ${body.n === 1 ? "the pre-registration" : `amendment ${body.n - 1}`} at ${body.at}, sha256 ` +
                  `${body.sha256}, after ${body.calls_before} experiment call(s), and committed as ${file}. ` +
                  (body.n === 1 ? "The routes for models under test are open." : ""),
              },
            ],
          };
        },
        { alwaysLoad: true }
      ),
      tool(
        "report",
        "Hand back this experiment session's report, outcome first. Call it once, when you are done or near the end of your budget. " +
          "It is filed as one markdown document under its title: each field under its own heading (Outcome; What kind of work " +
          "this was; Findings, one heading per finding; How it was run; Models it called; Results; Deviations from the " +
          "pre-registration; What remains open), then the files named in evidence_files, whole, then the plan you " +
          "pre-registered and the session's record. Fields are markdown.",
        {
          title: z
            .string()
            .optional()
            .describe("The report's title: what the experiment tested, in under about 100 characters. Without one, the brief's first sentence is used."),
          outcome: z.string().describe("What you found, in a few sentences, first; a null as plainly as any other result."),
          kind: z
            .enum(["new", "exact_replication", "modified_replication", "reanalysis", "exploratory"])
            .describe("What this was: a new experiment, a replication as published, one with changes, a reanalysis of existing logs or data, or exploration."),
          findings: z
            .array(
              z.object({
                headline: z.string().optional().describe("The finding in a few words: its heading in the filed report."),
                finding: z.string(),
                rests_on: z.string().describe("The evidence: which runs, logs, data and code in the workspace."),
              })
            )
            .describe("Each finding and what it rests on."),
          design: z.string().describe("What was run and how, and why it measures what the claim or brief asks (state the construct's validity, do not assume it)."),
          models: z
            .array(z.object({ asked: z.string(), served: z.string().optional(), role: z.string().describe("under test, grader, judge, auditor, ...") }))
            .describe("Every model the experiment called, as asked for and as the provider reported serving it."),
          results: z.string().describe("Effect sizes with their intervals, and the analysis as pre-registered."),
          deviations: z.string().describe("Where what was done departed from the pre-registration, and why; 'none' if none."),
          open_questions: z.string().optional().describe("What remains open, and what would settle it."),
          evidence_files: z
            .array(z.string())
            .optional()
            .describe(
              `Paths, relative to ${WORK}, of files the findings rest on. Each is read when the session ends and filed ` +
                `with the report, whole: at most ${REPORT_FILE_LIMITS.files} files, ` +
                `${REPORT_FILE_LIMITS.perFileChars.toLocaleString("en-US")} characters each and ` +
                `${REPORT_FILE_LIMITS.totalChars.toLocaleString("en-US")} in all. A file past a limit is cut short or ` +
                `left out, and the report says which and why; a binary file is not filed.`
            ),
        },
        async (args) => {
          report = args;
          return { content: [{ type: "text", text: "The report is recorded. Commit any last work and end the session." }] };
        },
        { alwaysLoad: true }
      ),
    ],
  });
  const options = {
    model: session.model,
    cwd: WORK,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    settingSources: [],
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append:
        "You are running as a commissioned experiment session in a container of your own; no person is watching " +
        "in real time, so do not stop to ask questions: decide, record why, and carry on.",
    },
    mcpServers: { experiment: experimentTools },
    hooks: {
      PostToolUse: [
        {
          hooks: [
            async () => {
              const line = await spendLine();
              return line ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: line } } : {};
            },
          ],
        },
      ],
    },
  };

  const drain = async (prompt, extra = {}) => {
    let error = null;
    try {
      for await (const message of query({ prompt, options: { ...options, ...extra } })) {
        if (message.type === "result") {
          console.log(`[runner] result: ${message.subtype}`);
          if (message.subtype !== "success") error = message.subtype;
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      console.error("[runner] session stopped:", error);
    }
    return error;
  };

  let error = await drain(briefPrompt(session));
  if (!report) {
    const left = await spend().catch(() => null);
    if (left && left.remaining_micro_usd > 0) {
      error =
        (await drain("You ended without calling the report tool (mcp__experiment__report). Call it now with what you found, a null included, and what remains open.", { continue: true })) ?? error;
    }
  }

  try {
    git("add", "-A");
    if (git("status", "--porcelain").trim()) git("commit", "-q", "-m", "Uncommitted work at the end of the experiment session");
  } catch (err) {
    console.error("[runner] committing the last work failed:", err instanceof Error ? err.message : err);
  }
  let workspace = { tarball: null, left_out: [] };
  try {
    workspace = packWorkspace();
  } catch (err) {
    console.error("[runner] packing the workspace failed:", err instanceof Error ? err.message : err);
  }
  if (report && Array.isArray(report.evidence_files) && report.evidence_files.length) {
    try {
      report.files = readReportFiles(WORK, report.evidence_files);
    } catch (err) {
      console.error("[runner] reading the evidence files failed:", err instanceof Error ? err.message : err);
    }
  }
  const transcript = await collectTranscript();
  const handed = report ?? { outcome: `The session ended without a report${error ? ` (${error})` : ""}.`, ended_without_report: true };
  if (workspace.left_out.length) handed.workspace_left_out = workspace.left_out;
  await gateway("/session/result", {
    method: "POST",
    body: JSON.stringify({
      report: handed,
      workspace_tgz_b64: workspace.tarball ? workspace.tarball.toString("base64") : null,
      transcript_gz_b64: transcript ? transcript.toString("base64") : null,
    }),
  });
  console.log("[runner] handed back; done");
}

main().catch(async (err) => {
  console.error("[runner] failed:", err instanceof Error ? err.message : err);
  await gateway("/session/result", {
    method: "POST",
    body: JSON.stringify({
      report: { outcome: `The runner failed: ${err instanceof Error ? err.message : String(err)}`, ended_without_report: true },
    }),
  }).catch(() => null);
  process.exit(1);
});
