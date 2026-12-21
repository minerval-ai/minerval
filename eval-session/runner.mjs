// The runner inside an eval session's container (docs/eval-sessions.md).
//
// It asks the gateway for the session (the brief, the commit, the budget,
// the graph's tools), unpacks the checkout, runs Claude Code on the
// brief through the Agent SDK, and hands back what the session produced:
// its report, its commits as patches, and its transcript. Every model call
// it and the session make goes to the gateway with the session's token,
// which charges the session's budget and keeps the call on its run.
//
// Environment, set by the launcher: EVAL_GATEWAY_URL, EVAL_SESSION_ID,
// EVAL_SESSION_TOKEN, and EVAL_EGRESS. Nothing else is given to the
// container.
//
// Where EVAL_EGRESS is "allowlist", the first thing the runner does, before
// it asks for anything, is try to reach the internet without the gateway.
// It reports what it found (POST /session/egress-probe); the gateway serves
// the brief, the checkout, the graph and model calls only once the report
// says nothing was reached, and the worker stops a container that reached
// something. Then every HTTPS request in the container goes through the
// gateway as its proxy, which tunnels only to the deployment's list of hosts.
import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { copyEnv, copySentence, dotenvText } from "./copy-env.mjs";
import { dataSentence, loadSql, migrateScript, splitDataLine } from "./copy-data.mjs";
import { REPORT_FILE_LIMITS, readReportFiles } from "./report-files.mjs";

const GATEWAY = (process.env.EVAL_GATEWAY_URL ?? "").replace(/\/$/, "");
const TOKEN = process.env.EVAL_SESSION_TOKEN ?? "";
const EGRESS = process.env.EVAL_EGRESS === "open" ? "open" : "allowlist";
const REPO = "/work/repo";
/** The share of the budget at which the session is told to wrap up and report. */
const WRAP_UP_FRACTION = 0.85;

const usd = (micro) => `$${(Math.max(0, Number(micro)) / 1_000_000).toFixed(2)}`;

/**
 * What this container may use, read from its own cgroup (Docker's --memory
 * and --cpus, or the Fargate task's size), so the session is told the
 * limits it works under before it meets them.
 */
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
    `It has ${gb} GB of memory and ${cpuText} CPU${cpus === 1 ? "" : "s"}. A process that goes past the memory ` +
    `is killed, so size what you run (parallel test workers, the copy's own services) to fit.`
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

/** Whether a TCP connection to host:port opens within `ms`, without the proxy. */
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

/**
 * Try to reach the internet without the gateway: a few public addresses
 * directly, and a registry by name. Anything that opens means the
 * container's network reaches more than the gateway.
 */
async function probeEgress() {
  const reached = [];
  for (const address of ["1.1.1.1", "8.8.8.8", "9.9.9.9"]) {
    if (await opens(address, 443)) reached.push(`${address}:443`);
  }
  try {
    const { address } = await lookup("registry.npmjs.org");
    if (await opens(address, 443)) reached.push(`registry.npmjs.org (${address}):443`);
  } catch {
    // Not resolving is part of being confined.
  }
  return { confined: reached.length === 0, reached };
}

/** Send every HTTP and HTTPS request in the container through the gateway, which opens them only to the hosts the session may reach. */
function useGatewayAsProxy() {
  const gateway = new URL(GATEWAY);
  const proxy = `${gateway.protocol}//session:${encodeURIComponent(TOKEN)}@${gateway.host}`;
  const noProxy = [gateway.hostname, "localhost", "127.0.0.1", "::1"].join(",");
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) process.env[name] = proxy;
  for (const name of ["NO_PROXY", "no_proxy"]) process.env[name] = noProxy;
  // Node's own fetch reads the proxy variables only when asked to.
  process.env.NODE_USE_ENV_PROXY = "1";
  return { proxy, noProxy };
}

function git(...args) {
  return execFileSync("git", ["-c", "user.name=Eval session", "-c", "user.email=eval-session@minerval.invalid", ...args], {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Unpack the commit's tarball and make it a repository with one commit, the base the patches are taken against. */
async function checkout(commit) {
  mkdirSync(REPO, { recursive: true });
  const res = await gateway("/session/checkout");
  const tarball = Buffer.from(await res.arrayBuffer());
  const path = "/work/checkout.tar.gz";
  writeFileSync(path, tarball);
  execFileSync("tar", ["-xzf", path, "--strip-components=1", "-C", REPO]);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", `Checkout of ${commit}`);
  // The session's own setup never goes into its patches.
  writeFileSync(join(REPO, ".git/info/exclude"), ".env\n.env.local\nnode_modules/\n");
  return git("rev-parse", "HEAD").trim();
}

/** Run one command in the checkout; what failed, told as the session will read it, or null. */
function step(what, cmd, args) {
  try {
    execFileSync(cmd, args, { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    return null;
  } catch (err) {
    const said = `${err.stderr ?? ""}${err.stdout ?? ""}`.trim().split("\n").slice(-15).join("\n");
    return `${what} failed (${cmd} ${args.join(" ")}):\n${said || (err instanceof Error ? err.message : String(err))}`;
  }
}

/**
 * The deployment's graph, into the copy's database (copy-data.mjs): the
 * database built at the deployment's own schema from its migrations, then
 * the rows the gateway streams loaded into it. What it loaded, or what failed.
 */
async function loadGraph() {
  const migrations = "/work/deployment-migrations";
  for (const [path, text] of Object.entries(await (await gateway("/session/migrations")).json())) {
    mkdirSync(dirname(join(migrations, path)), { recursive: true });
    writeFileSync(join(migrations, path), text);
  }
  const script = join(REPO, "node_modules", ".eval-migrate.mjs");
  writeFileSync(script, migrateScript());
  const built = step("Building the database at the deployment's schema", "node", [script, migrations]);
  if (built) return { ok: false, message: built };

  const dir = "/work/data";
  mkdirSync(dir, { recursive: true });
  const files = new Map();
  let counts = null;
  try {
    const res = await gateway("/session/data");
    const lines = createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity });
    for await (const line of lines) {
      const part = splitDataLine(line);
      if (!part) continue;
      if (part.end) {
        counts = part.counts;
        continue;
      }
      let file = files.get(part.table);
      if (!file) {
        file = createWriteStream(join(dir, `${part.table}.jsonl`));
        files.set(part.table, file);
      }
      if (!file.write(part.row + "\n")) await once(file, "drain");
    }
  } catch (err) {
    counts = null;
    console.error(`[runner] reading the deployment's graph: ${err instanceof Error ? err.message : err}`);
  } finally {
    await Promise.all([...files.values()].map((f) => new Promise((done) => f.end(done))));
  }
  if (!counts) {
    return { ok: false, message: "The deployment's graph arrived cut short (the gateway's log says why); nothing of it was loaded." };
  }
  writeFileSync(join(dir, "counts.json"), JSON.stringify(counts, null, 2));
  const sql = join(dir, "load.sql");
  writeFileSync(sql, loadSql([...files.keys()], dir));
  // In one transaction: a load that fails part way leaves none of the graph,
  // not the tables before the failure (--single-transaction).
  const loaded = step("Loading the deployment's graph", "psql", ["-q", "-1", "-d", process.env.DATABASE_URL, "-f", sql]);
  return loaded ? { ok: false, message: loaded, counts } : { ok: true, counts };
}

/**
 * Install the copy's dependencies, load the deployment's graph where the
 * commission asked for it, and prepare the database as the deployment's
 * start prepares one (scripts/prepare-database.ts), so the session begins on
 * a copy that is ready. What failed is told to the session, which can finish
 * the work itself.
 */
async function prepareCopy(session) {
  // The prices the deployment meters at, stored where the copy's price
  // refresh keeps them, so the copy prices as the deployment does from its
  // first call (src/services/model-price-service.ts).
  const prices = () => {
    if (!session.model_prices) return null;
    const path = "/work/model-prices.sql";
    writeFileSync(
      path,
      `INSERT INTO platform_flags (key, value, updated_at) VALUES ('model_prices', $prices$${JSON.stringify(session.model_prices)}$prices$::jsonb, now()) ` +
        `ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();\n`
    );
    return step("Storing the deployment's prices", "psql", ["-q", "-v", "ON_ERROR_STOP=1", "-d", process.env.DATABASE_URL, "-f", path]);
  };
  const installed = step("Installing the dependencies", "npm", ["ci", "--no-audit", "--no-fund"]);
  const data =
    !installed && session.data?.mode === "graph"
      ? await loadGraph().catch((err) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }))
      : null;
  if (data && !data.ok) console.error(`[runner] ${data.message}`);
  const failed = installed ?? step("Preparing the database", "npx", ["tsx", "scripts/prepare-database.ts"]) ?? prices();
  if (failed) console.error(`[runner] ${failed}`);
  return { ...(failed ? { ok: false, message: failed } : { ok: true }), data };
}

let spendCache = { at: 0, value: null };
async function spend() {
  if (Date.now() - spendCache.at < 10_000 && spendCache.value) return spendCache.value;
  const value = await (await gateway("/session/spend")).json();
  spendCache = { at: Date.now(), value };
  return value;
}

/** The spend line the session sees after every tool call, with the wrap-up notice past WRAP_UP_FRACTION. */
async function spendLine() {
  try {
    const s = await spend();
    const line =
      `Eval session budget: ${usd(s.spent_micro_usd)} spent of ${usd(s.ceiling_micro_usd)} ` +
      `(${usd(s.hosting_micro_usd)} of it this container's hours), ${usd(s.remaining_micro_usd)} left.`;
    if (s.spent_micro_usd >= WRAP_UP_FRACTION * s.ceiling_micro_usd) {
      return (
        `${line} You are past ${Math.round(WRAP_UP_FRACTION * 100)}% of the budget: commit what you have, ` +
        `and call report now with what you found and what remains open. When the budget is spent the gateway ` +
        `relays no more model calls and the session ends.`
      );
    }
    return line;
  } catch {
    return null;
  }
}

function briefPrompt(session, base, prepared) {
  const b = session.budget;
  const claims = session.claims?.length
    ? `\n\nThe questions about Minerval this session bears on are claims in the graph:\n` +
      session.claims.map((c) => `- ${c.id}: ${c.text}`).join("\n") +
      `\n\nYour report is submitted as a source on each of them when you finish, and the graph's ordinary ` +
      `machinery judges what it shows. Measure what they ask; do not argue for an answer.`
    : "";
  const graph = session.graph
    ? `\n\nThe deployment's graph is open to you through the \`minerval\` MCP server: its claims, assessments, ` +
      `sources, requests and decompositions, read-only SQL over its public views (query_sql), and raise_issue for ` +
      `a tool that failed or misled you. You read it as an instrument of the graph, in this session's own run: every ` +
      `call is on the session's record, and query_sql's database time comes out of your budget. You write nothing to ` +
      `the graph directly. Your report is what reaches it: it is filed as a source, for the Stewards of the nodes it ` +
      `bears on to weigh.`
    : "";
  const egress = session.egress ?? { mode: "open" };
  const network =
    egress.mode === "allowlist"
      ? `This container reaches nothing outside but the gateway. HTTP and HTTPS requests go through the gateway as ` +
        `a proxy (HTTPS_PROXY and HTTP_PROXY are set for npm, pip, git, curl and Node), which resolves each host and ` +
        (egress.hosts === "any"
          ? `opens them to any public address, as the deployment's own agents may fetch from any. `
          : `opens them only to the hosts the deployment's own agents may fetch from and the package registries, each ` +
            `with every host under it: ${(egress.hosts ?? []).join(", ") || "none"}. Any other host is refused, as it ` +
            `is for the deployment's agents. `) +
        `The copy of Minerval you run reads pages, documents and lookups (DOIs, Crossref, arXiv) through it as the ` +
        `deployment does; the container's network resolves no outside name itself, so the copy leaves that to the ` +
        `gateway (FETCH_PROXY_CHECKS_ADDRESSES). If the eval needs a host that is refused, say so in your report.`
      : `The container's network reaches the internet directly.`;
  return (
    `You are an eval session: a Claude Code session commissioned to evaluate Minerval, the knowledge graph ` +
    `whose source is checked out at ${REPO} (commit ${session.commit}, repository ${session.repo}). You can ` +
    `design evals nobody has written yet, change prompts and code, run the pipeline, score the output and ` +
    `compare. The corpus suites under scripts/corpus/ are a library you may use, not a complete list.\n\n` +
    `The brief, from ${session.requested_by === "person" ? "the person" : `the ${session.requested_by}`} who commissioned you:\n\n` +
    `${session.brief}\n\n` +
    `Your budget is ${usd(b.ceiling_micro_usd)}. It pays for every model call you make, and every call the copy ` +
    `of Minerval you run makes, and this container's hours at ${usd(b.hour_cost_micro_usd)} an hour, so time ` +
    `you spend idle or waiting on a slow command costs money too. You will see what you have spent after each ` +
    `tool call. When it is spent, the gateway relays no more model calls and the session ends; there is no ` +
    `other limit on how long you work.\n\n` +
    `This container: a Postgres of its own at postgres://session@localhost:5432/minerval (with pgvector), which ` +
    `is not the deployment's database. ${machineSentence()} ${copySentence(session, prepared)} ${dataSentence(session.data, prepared.data)} ${network} You hold no credential for ` +
    `anything outside: nothing here can reach production.\n\n` +
    `What you hand back:\n` +
    `1. Code changes as commits in ${REPO}. They are pushed as branch ${session.branch} for a person to review ` +
    `and merge; uncommitted work is committed for you at the end. Keep commits focused and their messages clear.\n` +
    `2. A report, through the report tool (mcp__eval__report), outcome first: what you found, the evidence each finding rests on ` +
    `(commands, data, scores, where they are in your commits), the eval's design and why it measures what the ` +
    `brief asks, and what remains open. Call it once, when you are done or near the end of your budget. Your ` +
    `commits wait on a person's review; the graph's agents can open your branch a file at a time ` +
    `(read_session_files), and the files you name in the report's evidence_files are filed with it, whole.\n` +
    `3. Your transcript is kept whole as the record of what you did.` +
    claims +
    graph +
    `\n\nThe checkout's base commit here is ${base}.`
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

async function main() {
  if (!GATEWAY || !TOKEN) throw new Error("EVAL_GATEWAY_URL and EVAL_SESSION_TOKEN must be set.");
  if (EGRESS === "allowlist") {
    // Before anything is asked for: the gateway gives nothing until this passes.
    const probe = await probeEgress();
    await gateway("/session/egress-probe", { method: "POST", body: JSON.stringify(probe) });
    if (!probe.confined) {
      console.error(`[runner] this container reaches the internet without the gateway (${probe.reached.join(", ")}); stopping.`);
      process.exit(1);
    }
    useGatewayAsProxy();
  }
  const session = await (await gateway("/session")).json();
  const base = await checkout(session.commit);

  // The copy of Minerval the session runs, set as the deployment runs and
  // its model calls sent through the gateway (copy-env.mjs).
  const secret = () => randomBytes(24).toString("base64url");
  const env = copyEnv(session, GATEWAY, TOKEN, {
    databaseUrl: "postgresql://session@localhost:5432/minerval",
    apiKey: `copy_${secret()}`,
    clearedRolePassword: secret(),
    sqlAgentPassword: secret(),
    sqlCallerPassword: secret(),
  });
  Object.assign(process.env, env);
  writeFileSync(join(REPO, ".env"), dotenvText(env));
  const prepared = await prepareCopy(session);

  let report = null;
  const evalTools = createSdkMcpServer({
    name: "eval",
    version: "1.0.0",
    tools: [
      tool(
        "report",
        "Hand back this eval session's report, outcome first. Call it once, when you are done or near the end of your budget. " +
          "It is filed as one markdown document under its title: each field under its own heading (Outcome; Findings, one " +
          "heading per finding; How it was measured; Scores; What remains open; What the commits change), then the files " +
          "named in evidence_files, whole, then the session's record (spend, branch, run). Fields are markdown.",
        {
          title: z
            .string()
            .optional()
            .describe("The report's title: what was measured, in under about 100 characters. Without one, the brief's first sentence is used."),
          outcome: z.string().describe("What you found, in a few sentences, first."),
          findings: z
            .array(
              z.object({
                headline: z.string().optional().describe("The finding in a few words: its heading in the filed report."),
                finding: z.string(),
                rests_on: z.string().describe("The evidence: commands, data, scores, commits."),
              })
            )
            .describe("Each finding and what it rests on."),
          eval_design: z.string().describe("What you measured and how, and why that measures what the brief asks."),
          scorecards: z.string().optional().describe("Scores and comparisons, as markdown tables or text."),
          open_questions: z.string().optional().describe("What remains open, and what would settle it."),
          changes: z.string().optional().describe("What your commits change, and why."),
          evidence_files: z
            .array(z.string())
            .optional()
            .describe(
              `Paths, relative to ${REPO}, of files the findings rest on. Each is read when the session ends and filed ` +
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
        // Always in the session's tool list, never behind tool search: it is how the session ends well.
        { alwaysLoad: true }
      ),
    ],
  });
  const mcpServers = { eval: evalTools };
  if (session.graph) {
    mcpServers.minerval = { type: "http", url: `${GATEWAY}${session.graph.mcp_path}`, headers: { authorization: `Bearer ${TOKEN}` } };
  }
  const options = {
    model: session.model,
    cwd: REPO,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    settingSources: ["project"],
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append:
        "You are running as a commissioned eval session in a container of your own; no person is watching " +
        "in real time, so do not stop to ask questions: decide, record why, and carry on.",
    },
    mcpServers,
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

  let error = await drain(briefPrompt(session, base, prepared));
  if (!report) {
    // Ended without a report: asked once, in the same conversation, while budget remains.
    const left = await spend().catch(() => null);
    if (left && left.remaining_micro_usd > 0) {
      error = (await drain("You ended without calling the report tool (mcp__eval__report). Call it now with what you found and what remains open.", { continue: true })) ?? error;
    }
  }

  // What the session hands back.
  try {
    git("add", "-A");
    if (git("status", "--porcelain").trim()) git("commit", "-q", "-m", "Uncommitted work at the end of the eval session");
  } catch (err) {
    console.error("[runner] committing the last work failed:", err instanceof Error ? err.message : err);
  }
  let patches = "";
  let diffStat = "";
  try {
    patches = git("format-patch", "--stdout", `${base}..HEAD`);
    diffStat = git("diff", "--stat", base, "HEAD");
  } catch (err) {
    console.error("[runner] taking the patches failed:", err instanceof Error ? err.message : err);
  }
  if (report && Array.isArray(report.evidence_files) && report.evidence_files.length) {
    try {
      report.files = readReportFiles(REPO, report.evidence_files);
    } catch (err) {
      console.error("[runner] reading the evidence files failed:", err instanceof Error ? err.message : err);
    }
  }
  const transcript = await collectTranscript();
  await gateway("/session/result", {
    method: "POST",
    body: JSON.stringify({
      report: report ?? { outcome: `The session ended without a report${error ? ` (${error})` : ""}.`, ended_without_report: true },
      patches_b64: patches ? Buffer.from(patches, "utf8").toString("base64") : null,
      diff_stat: diffStat || null,
      transcript_gz_b64: transcript ? transcript.toString("base64") : null,
    }),
  });
  console.log("[runner] handed back; done");
}

main().catch(async (err) => {
  console.error("[runner] failed:", err instanceof Error ? err.message : err);
  // Hand back what there is, so the session closes with its reason.
  await gateway("/session/result", {
    method: "POST",
    body: JSON.stringify({
      report: { outcome: `The runner failed: ${err instanceof Error ? err.message : String(err)}`, ended_without_report: true },
    }),
  }).catch(() => null);
  process.exit(1);
});
