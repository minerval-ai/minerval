/**
 * The repository eval sessions check out and push to (EVAL_SESSION_REPO):
 * none by default, and sessions cannot be switched on without one, since a
 * session's commits can quote the deployment's own material.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV = ["EVAL_SESSIONS_ENABLED", "EVAL_SESSION_REPO"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  vi.resetModules();
});

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

const load = async () => (await import("../../../src/config.js")).loadConfig();

describe("the eval sessions' repository", () => {
  it("is none by default", async () => {
    expect((await load()).evalSessionRepo).toBe("");
  });

  it("must be named before sessions are switched on, and the refusal says why", async () => {
    process.env.EVAL_SESSIONS_ENABLED = "true";
    await expect(load()).rejects.toThrow(/EVAL_SESSION_REPO names no repository.*private repository/);
  });

  it("lets sessions on once it is named", async () => {
    process.env.EVAL_SESSIONS_ENABLED = "true";
    process.env.EVAL_SESSION_REPO = "example-org/minerval-evals";
    expect((await load()).evalSessionRepo).toBe("example-org/minerval-evals");
  });
});
