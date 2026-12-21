/**
 * An experiment session's workspace as its branch: the runner bundles its
 * history (experiment-session/workspace-bundle.mjs), taking out what GitHub
 * refuses, and the worker pushes the bundle as experiment/<id>
 * (experiment-session-executor.ts), having first refused a session whose
 * label the repository may not hold.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));
vi.mock("../../../src/services/github-app-auth.js", () => ({
  getGithubBearer: async () => "token",
  githubAuthConfigured: () => true,
}));

import { experimentRepoRefused, pushExperimentBranch } from "../../../src/workers/experiment-session-executor.js";
import { loadConfig, settingsThatDisagree } from "../../../src/config.js";
// @ts-expect-error: a plain module of the session image, with no types.
import { bundleWorkspace, pathsAtLeast } from "../../../experiment-session/workspace-bundle.mjs";

const dirs: string[] = [];
const config = loadConfig() as { experimentSessionRepo: string; reads: string };
const saved = { repo: config.experimentSessionRepo, reads: config.reads };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  config.experimentSessionRepo = saved.repo;
  config.reads = saved.reads;
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();

function workspace(): { dir: string; run: (...args: unknown[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "ws-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  // The runner's git: a last object argument is execFileSync's options.
  const run = (...args: unknown[]) => {
    const opts = args.length && typeof args[args.length - 1] === "object" ? (args.pop() as object) : {};
    return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...(args as string[])], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      ...opts,
    });
  };
  return { dir, run };
}

function commit(dir: string, files: Record<string, string | Buffer>, message: string): string {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

describe("the workspace's bundle", () => {
  it("keeps every commit as the session made it when nothing has to come out", () => {
    const { dir, run } = workspace();
    const plan = commit(dir, { "plan.md": "the plan\n" }, "Plan");
    const head = commit(dir, { "logs/run.json": "{}\n" }, "Run");
    const out = join(dir, "..", `${dir.split("/").pop()}.bundle`);
    dirs.push(out);
    const { bundle, left_out } = bundleWorkspace(run, out, 50 * 1024 * 1024);
    expect(left_out).toEqual([]);
    const clone = mkdtempSync(join(tmpdir(), "clone-"));
    dirs.push(clone);
    git(clone, "init", "-q");
    writeFileSync(join(clone, "b.bundle"), bundle);
    git(clone, "fetch", "-q", "b.bundle", "HEAD");
    expect(git(clone, "rev-parse", "FETCH_HEAD")).toBe(head);
    expect(git(clone, "log", "--format=%H", "FETCH_HEAD")).toContain(plan);
  });

  it("takes .github/workflows out of the history, and says so", () => {
    const { dir, run } = workspace();
    commit(dir, { "plan.md": "p\n", ".github/workflows/ci.yml": "on: push\n" }, "With a workflow");
    commit(dir, { "logs/a.txt": "a\n" }, "More");
    const out = join(dir, "..", `${dir.split("/").pop()}.bundle`);
    dirs.push(out);
    const { left_out } = bundleWorkspace(run, out, 50 * 1024 * 1024);
    expect(left_out).toEqual([expect.stringMatching(/^\.github\/workflows \(/)]);
    expect(git(dir, "log", "--format=%H", "HEAD", "--", ".github/workflows")).toBe("");
    expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD")).toBe("logs/a.txt\nplan.md");
  });

  it("finds the paths whose content reached a size in any commit", () => {
    const { dir, run } = workspace();
    commit(dir, { "data/big.bin": randomBytes(2048), "small.txt": "s" }, "Data");
    commit(dir, { "data/big.bin": "now small" }, "Shrink");
    expect(pathsAtLeast(run, 1024)).toEqual(["data/big.bin"]);
  });

  it("takes files over 10 MB out when the bundle would not fit, and hands back nothing when it still does not", () => {
    const { dir, run } = workspace();
    commit(dir, { "data/large.bin": randomBytes(11 * 1024 * 1024), "plan.md": "p\n" }, "Data");
    const out = join(dir, "..", `${dir.split("/").pop()}.bundle`);
    dirs.push(out);
    const fitted = bundleWorkspace(run, out, 5 * 1024 * 1024);
    expect(fitted.bundle).not.toBeNull();
    expect(fitted.left_out).toEqual([expect.stringMatching(/^data\/large\.bin \(over 10 MB/)]);
    expect(bundleWorkspace(run, out, 10).bundle).toBeNull();
  });
});

describe("the session's branch", () => {
  it("is the bundle's history, pushed as experiment/<id>", async () => {
    const { dir, run } = workspace();
    const head = commit(dir, { "plan.md": "p\n" }, "Plan");
    const out = join(dir, "..", `${dir.split("/").pop()}.bundle`);
    dirs.push(out);
    const { bundle } = bundleWorkspace(run, out, 50 * 1024 * 1024);
    const target = mkdtempSync(join(tmpdir(), "target-"));
    dirs.push(target);
    git(target, "init", "-q", "--bare");
    const pushed = await pushExperimentBranch({ sessionId: "abc", bundle, remote: () => target });
    expect(pushed).toEqual({ branch: "experiment/abc", headSha: head });
    expect(git(target, "rev-parse", "refs/heads/experiment/abc")).toBe(head);
  });
});

describe("where a session may push", () => {
  it("anywhere at an open label on a deployment anyone reads; only to a private repository otherwise", async () => {
    config.experimentSessionRepo = "org/experiments";
    config.reads = "open";
    expect(await experimentRepoRefused("public", async () => false)).toBeNull();
    config.reads = "members";
    expect(await experimentRepoRefused("public", async () => true)).toBeNull();
    expect(await experimentRepoRefused("public", async () => false)).toMatch(/is public.*private repository/);
    expect(await experimentRepoRefused("sensitive", async () => null)).toMatch(/would not say is private/);
    config.experimentSessionRepo = "";
    expect(await experimentRepoRefused("public", async () => true)).toMatch(/names no repository/);
  });

  it("cannot be switched on with no repository named", () => {
    const base = { owls: "off", reads: "open", stripeSecretKey: "", usageReportUrl: "", usageReportDir: "", evalSessionsEnabled: false, evalSessionRepo: "" } as never;
    expect(settingsThatDisagree({ ...(base as object), experimentSessionsEnabled: true, experimentSessionRepo: "" } as never, { signup: 0, monthly: 0 })).toMatch(
      /EXPERIMENT_SESSION_REPO names no repository/
    );
    expect(settingsThatDisagree({ ...(base as object), experimentSessionsEnabled: true, experimentSessionRepo: "org/x" } as never, { signup: 0, monthly: 0 })).toBeNull();
  });
});
