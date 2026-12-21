/**
 * The files a commissioned coding session handed back, read one at a time
 * (docs/eval-sessions.md, "Reading its branch"; docs/experiment-sessions.md).
 *
 * An eval session's changes are a branch of EVAL_SESSION_REPO, and an
 * experiment session's workspace is a branch of EXPERIMENT_SESSION_REPO;
 * either may be private, so nobody without the deployment's GitHub
 * credential could open them. (An experiment session from before branches
 * kept its workspace as a gzipped tarball on its row, read here the same
 * way.) Both often hold what a reader of the report needs (the committed
 * plan, raw records, analysis scripts), so both are served here alike: a
 * directory lists its entries, a file comes back as text in windows, as a
 * source's text does.
 *
 * Who may read is who may read the session: its row is read at the
 * caller's label, and a session the caller's label does not read is not
 * found. A branch is read at the commit the worker pushed (head_sha),
 * through the deployment's GitHub credential; nothing else of the
 * repository is served, and nothing is written.
 */
import { gunzipSync } from "node:zlib";
import { loadConfig } from "../config.js";
import { getGithubBearer, githubAuthConfigured } from "./github-app-auth.js";
import { getEvalSession } from "./eval-session-service.js";
import { getExperimentArchive, getExperimentSession } from "./experiment-session-service.js";
import { readTar, safeArchiveName, classifyArchiveFile } from "./paper-files.js";
import { windowText, type TextWindow } from "./document-text.js";

export type SessionFilesKind = "eval" | "experiment";

export interface SessionDirEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  /** Bytes, for a file. */
  size?: number;
}

export type SessionFilesResult =
  | { kind: "dir"; path: string; entries: SessionDirEntry[]; where: string }
  | ({ kind: "file"; path: string; size: number; where: string } & TextWindow)
  | { kind: "binary"; path: string; size: number; where: string; content_kind: string };

/** A read that found nothing to serve: the reason is said to the caller as is. */
export class SessionFilesError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 502 = 404
  ) {
    super(message);
    this.name = "SessionFilesError";
  }
}

/** A path inside a session's files: forward slashes, no leading or trailing slash, never climbing out. */
export function normalizeSessionPath(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "" || text === "/" || text === ".") return "";
  const name = safeArchiveName(text.replace(/\/+$/, ""));
  if (!name) throw new SessionFilesError(`"${text}" is not a path inside the session's files.`);
  return name;
}

function textOrBinary(
  bytes: Buffer,
  path: string,
  where: string,
  offset?: number,
  maxChars?: number
): SessionFilesResult {
  const contentKind = classifyArchiveFile(bytes);
  if (contentKind !== "text") return { kind: "binary", path, size: bytes.length, where, content_kind: contentKind };
  return { kind: "file", path, size: bytes.length, where, ...windowText(bytes.toString("utf8"), offset, maxChars) };
}

// ---------------------------------------------------------------------------
// A session's branch
// ---------------------------------------------------------------------------

/** Ask GitHub's API about a repository: `path` follows /repos/<repo>/. */
export type GithubAsk = (repo: string, path: string, accept: string) => Promise<Response>;

const githubAsk: GithubAsk = async (repo, path, accept) => {
  const config = loadConfig();
  const bearer = githubAuthConfigured() ? await getGithubBearer() : "";
  return fetch(`${config.githubApiBaseUrl.replace(/\/$/, "")}/repos/${repo}/${path}`, {
    headers: { accept, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
  });
};

/** A path of a branch at its pushed head, in `repo` (the setting that names it, for the message when it names none). */
async function branchFiles(
  session: { branch: string; head_sha: string },
  repoSetting: { repo: string; env: string },
  path: string,
  offset: number | undefined,
  maxChars: number | undefined,
  githubAsk: GithubAsk
): Promise<SessionFilesResult> {
  const repo = repoSetting.repo.trim();
  if (!repo) throw new SessionFilesError(`This deployment names no repository for these sessions (${repoSetting.env}).`, 409);
  const ask = (p: string, accept: string) => githubAsk(repo, p, accept);
  const where = `${session.branch} at ${session.head_sha.slice(0, 12)}`;
  const ref = `ref=${encodeURIComponent(session.head_sha)}`;
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const res = await ask(`contents/${encoded}?${ref}`, "application/vnd.github.object+json");
  if (res.status === 404) throw new SessionFilesError(`Nothing at "${path || "/"}" on ${where}.`);
  if (!res.ok) throw new SessionFilesError(`GitHub answered ${res.status} reading ${where}.`, 502);
  const body = (await res.json()) as {
    type?: string;
    size?: number;
    content?: string;
    encoding?: string;
    entries?: Array<{ name: string; path: string; type: string; size: number }>;
  };
  if (body.type === "dir") {
    return {
      kind: "dir",
      path,
      where,
      entries: (body.entries ?? []).map((e) =>
        e.type === "dir" ? { name: e.name, path: e.path, type: "dir" } : { name: e.name, path: e.path, type: "file", size: e.size }
      ),
    };
  }
  if (body.type !== "file") throw new SessionFilesError(`"${path}" on ${where} is a ${body.type ?? "thing"} this read does not open.`);
  let bytes: Buffer;
  if (body.encoding === "base64" && typeof body.content === "string") {
    bytes = Buffer.from(body.content, "base64");
  } else {
    // A file past GitHub's inline limit (1 MB) comes as raw bytes on request.
    const raw = await ask(`contents/${encoded}?${ref}`, "application/vnd.github.raw");
    if (!raw.ok) throw new SessionFilesError(`GitHub answered ${raw.status} reading "${path}" on ${where}.`, 502);
    bytes = Buffer.from(await raw.arrayBuffer());
  }
  return textOrBinary(bytes, path, where, offset, maxChars);
}

async function evalBranchFiles(
  id: string,
  path: string,
  offset: number | undefined,
  maxChars: number | undefined,
  ask: GithubAsk
): Promise<SessionFilesResult> {
  const session = await getEvalSession(id);
  if (!session) throw new SessionFilesError(`No eval session ${id} is read at this label.`);
  if (!session.head_sha || !session.branch) {
    throw new SessionFilesError(`Eval session ${id} pushed no branch, so it has no files to read.`);
  }
  const { branch, head_sha } = session;
  return branchFiles({ branch, head_sha }, { repo: loadConfig().evalSessionRepo, env: "EVAL_SESSION_REPO" }, path, offset, maxChars, ask);
}

// ---------------------------------------------------------------------------
// An experiment session's workspace: its branch, or, for a session from
// before branches, the tarball kept on its row
// ---------------------------------------------------------------------------

async function experimentWorkspaceFiles(
  id: string,
  path: string,
  offset: number | undefined,
  maxChars: number | undefined,
  ask: GithubAsk
): Promise<SessionFilesResult> {
  const session = await getExperimentSession(id);
  if (!session) throw new SessionFilesError(`No experiment session ${id} is read at this label.`);
  if (session.branch && session.head_sha) {
    const { branch, head_sha } = session;
    return branchFiles(
      { branch, head_sha },
      { repo: loadConfig().experimentSessionRepo, env: "EXPERIMENT_SESSION_REPO" },
      path,
      offset,
      maxChars,
      ask
    );
  }
  const archive = await getExperimentArchive(id, "workspace");
  if (!archive) throw new SessionFilesError(`Experiment session ${id} handed back no workspace.`);
  const where = `experiment session ${id}'s workspace`;
  const { files } = readTar(gunzipSync(archive));
  const exact = files.find((f) => f.name === path);
  if (exact) return textOrBinary(exact.bytes, path, where, offset, maxChars);
  const prefix = path ? `${path}/` : "";
  const entries = new Map<string, SessionDirEntry>();
  for (const f of files) {
    if (!f.name.startsWith(prefix)) continue;
    const rest = f.name.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) entries.set(rest, { name: rest, path: f.name, type: "file", size: f.bytes.length });
    else {
      const dir = rest.slice(0, slash);
      if (!entries.has(dir)) entries.set(dir, { name: dir, path: `${prefix}${dir}`, type: "dir" });
    }
  }
  if (entries.size === 0) throw new SessionFilesError(`Nothing at "${path || "/"}" in ${where}.`);
  return { kind: "dir", path, where, entries: [...entries.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

/**
 * One path of a session's files: a directory's entries, or a file's text
 * in a window (offset, max_chars as for a source). "" is the top.
 */
export async function readSessionFiles(
  input: { kind: SessionFilesKind; id: string; path?: unknown; offset?: number; maxChars?: number },
  ask: GithubAsk = githubAsk
): Promise<SessionFilesResult> {
  const path = normalizeSessionPath(input.path);
  return input.kind === "eval"
    ? evalBranchFiles(input.id, path, input.offset, input.maxChars, ask)
    : experimentWorkspaceFiles(input.id, path, input.offset, input.maxChars, ask);
}

/** The query a session-files route takes, as a JSON schema. */
export const SESSION_FILES_QUERY = {
  type: "object",
  properties: {
    path: { type: "string", description: "A file or directory inside the session's files; the top when left out." },
    offset: { type: "integer", minimum: 0, description: "For a file: the character to start at (next_offset from the last read)." },
    max_chars: { type: "integer", minimum: 1, description: "For a file: at most this many characters (12000 by default, 20000 at most)." },
  },
} as const;

/**
 * An experiment session's workspace whole, as a gzipped tarball: its branch
 * at the pushed head, from GitHub through the deployment's credential, or
 * the tarball kept on the row of a session from before branches. Null when
 * there is neither.
 */
export async function experimentWorkspaceTarball(
  session: { id: string; branch: string | null; head_sha: string | null },
  ask: GithubAsk = githubAsk
): Promise<Buffer | null> {
  if (session.branch && session.head_sha) {
    const repo = loadConfig().experimentSessionRepo.trim();
    if (!repo) throw new SessionFilesError("This deployment names no repository for these sessions (EXPERIMENT_SESSION_REPO).", 409);
    const res = await ask(repo, `tarball/${encodeURIComponent(session.head_sha)}`, "application/vnd.github+json");
    if (!res.ok) throw new SessionFilesError(`GitHub answered ${res.status} for ${session.branch}.`, 502);
    return Buffer.from(await res.arrayBuffer());
  }
  return getExperimentArchive(session.id, "workspace");
}
