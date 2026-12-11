/**
 * Where a session's commits go (eval-session-executor.ts pushSessionBranch):
 * the checkout's tree, read from the source repository, as a child of the
 * private repository's main, with the private repository's own workflows,
 * and the session's patches on it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));
vi.mock("../../../src/services/github-app-auth.js", () => ({
  getGithubBearer: async () => "token",
  githubAuthConfigured: () => true,
}));

import { pushSessionBranch, resolveCommit } from "../../../src/workers/eval-session-executor.js";
import { noteStoredSettings } from "../../../src/config.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.unstubAllEnvs();
  noteStoredSettings({});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" }).trim();

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "start");
  return dir;
}

describe("a session's branch", () => {
  it("is the checkout's tree on the private repository's main, its workflows kept, the session's commits on top", async () => {
    const source = repo({ "src/a.ts": "one\n", ".github/workflows/deploy.yml": "deploy\n" });
    const checkout = git(source, "rev-parse", "HEAD");
    const target = repo({ "README.md": "private\n", ".github/workflows/sync.yml": "sync\n" });
    const main = git(target, "rev-parse", "HEAD");
    git(target, "config", "receive.denyCurrentBranch", "ignore");

    // What the runner hands back: the session's commit as a patch on its checkout.
    const work = mkdtempSync(join(tmpdir(), "push-"));
    dirs.push(work);
    git(work, "clone", "-q", source, ".");
    writeFileSync(join(work, "src/a.ts"), "two\n");
    git(work, "commit", "-q", "-am", "The session's change");
    const patches = execFileSync("git", ["format-patch", "--stdout", `${checkout}..HEAD`], { cwd: work });

    const url = (d: string) => `file://${d}`;
    const out = await pushSessionBranch({
      sessionId: "s1",
      baseSha: checkout,
      patches,
      remotes: () => ({ source: url(source), sourceWithCredential: url(source), target: url(target) }),
    });

    expect(out.branch).toBe("eval/s1");
    expect(git(target, "show", `${out.branch}:src/a.ts`)).toBe("two");
    expect(git(target, "ls-tree", "-r", "--name-only", out.branch, ".github/workflows")).toBe(".github/workflows/sync.yml");
    expect(git(target, "log", "--format=%s", out.branch)).toBe(
      ["The session's change", `Minerval at ${checkout}, as eval session s1 checked it out`, "start"].join("\n")
    );
    expect(git(target, "rev-parse", `${out.branch}~2`)).toBe(main);
    expect(git(target, "rev-parse", out.branch)).toBe(out.headSha);
  });
});

describe("the commit a session checks out", () => {
  const sha = "a".repeat(40);

  it("is the one the deployment runs, where the commission names none", async () => {
    vi.stubEnv("MINERVAL_COMMIT", sha);
    noteStoredSettings({ refresh: "1" } as never);
    noteStoredSettings({});
    expect(await resolveCommit("HEAD", async () => new Response("{}", { status: 500 }))).toBe(sha);
  });

  it("is the one the commission names, resolved in the source repository", async () => {
    vi.stubEnv("MINERVAL_COMMIT", sha);
    noteStoredSettings({ refresh: "2" } as never);
    noteStoredSettings({});
    const asked: string[] = [];
    const out = await resolveCommit("my-branch", async (path) => {
      asked.push(path);
      return new Response(JSON.stringify({ sha: "b".repeat(40) }));
    });
    expect(out).toBe("b".repeat(40));
    expect(asked).toEqual(["commits/my-branch"]);
  });
});
