/**
 * The files a commissioned session handed back (services/session-files.ts):
 * an eval session's branch read through GitHub at its pushed commit, and an
 * experiment session's workspace read from its stored tarball. A directory
 * lists its entries; a file comes back as text in windows.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mocks = vi.hoisted(() => ({
  getEvalSession: vi.fn(),
  getExperimentSession: vi.fn(),
  getExperimentArchive: vi.fn(),
}));

vi.mock("../../../src/services/eval-session-service.js", () => ({ getEvalSession: mocks.getEvalSession }));
vi.mock("../../../src/services/experiment-session-service.js", () => ({
  getExperimentSession: mocks.getExperimentSession,
  getExperimentArchive: mocks.getExperimentArchive,
}));

import { loadConfig } from "../../../src/config.js";
import { normalizeSessionPath, readSessionFiles, SessionFilesError } from "../../../src/services/session-files.js";
import { executeSessionFilesTool } from "../../../src/llm/tools/session-files-tool.js";

const ID = "79c30262-5f17-4be8-b93d-4f150b8897d9";
const SHA = "191f0ed691c2e0ebf3bb1ffbaf9e31cd4dcad69e";
const config = loadConfig() as { evalSessionRepo: string };

beforeEach(() => {
  mocks.getEvalSession.mockReset();
  mocks.getExperimentSession.mockReset();
  mocks.getExperimentArchive.mockReset();
  config.evalSessionRepo = "org/evals";
});

describe("a path inside a session's files", () => {
  it("is the top when empty, and never climbs out", () => {
    expect(normalizeSessionPath(undefined)).toBe("");
    expect(normalizeSessionPath("/")).toBe("");
    expect(normalizeSessionPath("./corpus/plan.md")).toBe("corpus/plan.md");
    expect(normalizeSessionPath("corpus/")).toBe("corpus");
    expect(() => normalizeSessionPath("../secrets")).toThrow(SessionFilesError);
    expect(() => normalizeSessionPath("/etc/passwd")).toThrow(SessionFilesError);
  });
});

describe("an eval session's branch", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it("lists a directory and reads a file at the pushed commit, in windows", async () => {
    mocks.getEvalSession.mockResolvedValue({ id: ID, branch: `eval/${ID}`, head_sha: SHA });
    const asked: Array<[string, string, string]> = [];
    const ask = vi.fn(async (repo: string, path: string, accept: string) => {
      asked.push([repo, path, accept]);
      if (path.startsWith("contents/corpus?"))
        return json({ type: "dir", entries: [{ name: "plan.md", path: "corpus/plan.md", type: "file", size: 11 }, { name: "results", path: "corpus/results", type: "dir", size: 0 }] });
      return json({ type: "file", size: 11, encoding: "base64", content: Buffer.from("hello world").toString("base64") });
    });
    const dir = await readSessionFiles({ kind: "eval", id: ID, path: "corpus" }, ask);
    expect(dir).toMatchObject({ kind: "dir", entries: [{ path: "corpus/plan.md", type: "file", size: 11 }, { path: "corpus/results", type: "dir" }] });
    expect(dir.where).toBe(`eval/${ID} at ${SHA.slice(0, 12)}`);
    const file = await readSessionFiles({ kind: "eval", id: ID, path: "corpus/plan.md", offset: 6, maxChars: 3 }, ask);
    expect(file).toMatchObject({ kind: "file", content: "wor", total_chars: 11, next_offset: 9 });
    expect(asked[1]!.slice(0, 2)).toEqual(["org/evals", `contents/corpus/plan.md?ref=${SHA}`]);
  });

  it("asks for the raw bytes of a file too large to come inline", async () => {
    mocks.getEvalSession.mockResolvedValue({ id: ID, branch: `eval/${ID}`, head_sha: SHA });
    const ask = vi.fn(async (_repo: string, _path: string, accept: string) =>
      accept === "application/vnd.github.raw" ? new Response("big text") : json({ type: "file", size: 2_000_000, encoding: "none", content: "" })
    );
    expect(await readSessionFiles({ kind: "eval", id: ID, path: "big.jsonl" }, ask)).toMatchObject({ kind: "file", content: "big text" });
  });

  it("says so when the session is not read here, pushed no branch, or the path is not there", async () => {
    const ask = vi.fn(async () => json({}, 404));
    mocks.getEvalSession.mockResolvedValueOnce(null);
    await expect(readSessionFiles({ kind: "eval", id: ID }, ask)).rejects.toThrow(/is read at this label/);
    mocks.getEvalSession.mockResolvedValueOnce({ id: ID, branch: null, head_sha: null });
    await expect(readSessionFiles({ kind: "eval", id: ID }, ask)).rejects.toThrow(/pushed no branch/);
    mocks.getEvalSession.mockResolvedValueOnce({ id: ID, branch: "eval/x", head_sha: SHA });
    await expect(readSessionFiles({ kind: "eval", id: ID, path: "nope.md" }, ask)).rejects.toThrow(/Nothing at "nope.md"/);
  });
});

describe("an experiment session's workspace", () => {
  function workspace(): Buffer {
    const dir = mkdtempSync(join(tmpdir(), "ws-"));
    try {
      mkdirSync(join(dir, "logs"));
      writeFileSync(join(dir, "plan.md"), "the plan");
      writeFileSync(join(dir, "logs", "run.json"), '{"ok":true}');
      writeFileSync(join(dir, "logs", "blob.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
      execFileSync("tar", ["-czf", join(dir, "ws.tgz"), "-C", dir, "plan.md", "logs"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
      return readFileSync(join(dir, "ws.tgz"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("lists the top and a directory, reads a text file, and gives a binary's size only", async () => {
    mocks.getExperimentSession.mockResolvedValue({ id: ID });
    mocks.getExperimentArchive.mockResolvedValue(workspace());
    const top = await readSessionFiles({ kind: "experiment", id: ID });
    expect(top).toMatchObject({ kind: "dir", entries: [{ path: "logs", type: "dir" }, { path: "plan.md", type: "file", size: 8 }] });
    const logs = await readSessionFiles({ kind: "experiment", id: ID, path: "logs" });
    expect(logs).toMatchObject({ kind: "dir", entries: [{ name: "blob.bin" }, { name: "run.json" }] });
    expect(await readSessionFiles({ kind: "experiment", id: ID, path: "plan.md" })).toMatchObject({ kind: "file", content: "the plan" });
    expect(await readSessionFiles({ kind: "experiment", id: ID, path: "logs/blob.bin" })).toMatchObject({ kind: "binary", size: 6 });
  });

  it("reads its branch in the experiments repository when it pushed one", async () => {
    (loadConfig() as { experimentSessionRepo: string }).experimentSessionRepo = "org/experiments";
    mocks.getExperimentSession.mockResolvedValue({ id: ID, branch: `experiment/${ID}`, head_sha: SHA });
    const ask = vi.fn(async (_repo: string, _path: string, _accept: string) =>
      new Response(JSON.stringify({ type: "file", size: 3, encoding: "base64", content: Buffer.from("abc").toString("base64") }))
    );
    expect(await readSessionFiles({ kind: "experiment", id: ID, path: "plan.md" }, ask)).toMatchObject({
      kind: "file",
      content: "abc",
      where: `experiment/${ID} at ${SHA.slice(0, 12)}`,
    });
    expect(ask).toHaveBeenCalledWith("org/experiments", `contents/plan.md?ref=${SHA}`, expect.any(String));
    expect(mocks.getExperimentArchive).not.toHaveBeenCalled();
  });

  it("says so when no workspace came back", async () => {
    mocks.getExperimentSession.mockResolvedValue({ id: ID });
    mocks.getExperimentArchive.mockResolvedValue(null);
    await expect(readSessionFiles({ kind: "experiment", id: ID })).rejects.toThrow(/handed back no workspace/);
  });
});

describe("the agents' tool", () => {
  it("returns the read, or the problem, and leaves other tools' names alone", async () => {
    expect(await executeSessionFilesTool("feed_items", {})).toBeNull();
    expect(JSON.parse((await executeSessionFilesTool("read_session_files", { session: "git", session_id: ID }))!)).toMatchObject({ success: false });
    mocks.getExperimentSession.mockResolvedValue(null);
    expect(JSON.parse((await executeSessionFilesTool("read_session_files", { session: "experiment", session_id: ID }))!)).toMatchObject({
      success: false,
      problem: expect.stringMatching(/is read at this label/),
    });
  });
});
