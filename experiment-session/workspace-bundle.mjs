// The experiment's workspace as it is handed back: a git bundle of its
// history, which the worker pushes as the session's branch
// (docs/experiment-sessions.md, "What comes back").
//
// A bundle keeps every commit as the session made it, so a commit id the
// report quotes is on the branch. Two things are taken out of the history
// first, and only when they are there (which rewrites the commits from the
// first that held them):
//
//   - .github/workflows: GitHub refuses a push that changes workflows from
//     a token without the workflows permission, which the deployment's
//     credential does not hold, and none belongs in the experiments
//     repository anyway;
//   - any file larger than GitHub takes (100 MB; 95 MB to keep clear of it).
//
// The bundle must fit in WORKSPACE_MAX_BYTES, because the gateway holds what
// is handed back in memory; if it does not, files over 10 MB are taken out
// too, and if it still does not, nothing is handed back. What was taken out
// is listed, and the report says so.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The largest file GitHub accepts is 100 MB; a file at this size or above is taken out. */
export const GITHUB_FILE_MAX_BYTES = 95 * 1024 * 1024;
/** Files above this are taken out too when the bundle would not otherwise fit. */
export const LARGE_FILE_BYTES = 10 * 1024 * 1024;

const WORKFLOWS = ".github/workflows";

/** Paths in the history whose content was at least `bytes` in some commit. */
export function pathsAtLeast(git, bytes) {
  const objects = git("rev-list", "--objects", "HEAD")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return space === -1 ? null : { sha: line.slice(0, space), path: line.slice(space + 1) };
    })
    .filter(Boolean);
  if (objects.length === 0) return [];
  const sizes = new Map(
    git("cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)", { input: objects.map((o) => o.sha).join("\n") + "\n" })
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "))
      .filter(([, type]) => type === "blob")
      .map(([sha, , size]) => [sha, Number(size)])
  );
  return [...new Set(objects.filter((o) => (sizes.get(o.sha) ?? 0) >= bytes).map((o) => o.path))].sort();
}

/** Whether any commit of the history touched .github/workflows. */
function touchesWorkflows(git) {
  return git("log", "--format=%H", "HEAD", "--", WORKFLOWS).trim() !== "";
}

/** Take these paths out of every commit of the history. */
function dropFromHistory(git, paths) {
  if (paths.length === 0) return;
  const quoted = paths.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(" ");
  git("filter-branch", "-f", "--index-filter", `git rm -r -q --cached --ignore-unmatch -- ${quoted}`, "HEAD", {
    env: { ...process.env, FILTER_BRANCH_SQUELCH_WARNING: "1" },
  });
}

/**
 * Bundle the workspace's history. `git(...args, opts?)` runs git in the
 * workspace and returns stdout; `out` is where the bundle is written.
 * Returns the bundle's bytes (null when it did not fit) and what was left out.
 */
export function bundleWorkspace(git, out, maxBytes) {
  const left_out = [];
  const drop = (paths, why) => {
    if (paths.length === 0) return;
    dropFromHistory(git, paths);
    for (const p of paths) left_out.push(`${p} (${why})`);
  };
  if (touchesWorkflows(git)) drop([WORKFLOWS], "workflows are not pushed to the experiments repository");
  drop(pathsAtLeast(git, GITHUB_FILE_MAX_BYTES), "larger than GitHub takes");
  const bundle = () => {
    git("bundle", "create", out, "HEAD");
    return readFileSync(out);
  };
  let bytes = bundle();
  if (bytes.length > maxBytes) {
    drop(pathsAtLeast(git, LARGE_FILE_BYTES), "over 10 MB, left out so the workspace fits");
    bytes = bundle();
  }
  if (bytes.length > maxBytes) return { bundle: null, left_out: ["the whole workspace: it did not fit"] };
  return { bundle: bytes, left_out };
}
