/**
 * Where a copy of the deployment's graph may go (eval-session-executor.ts
 * graphCopyRefused): a session can commit what it holds, and its branch is
 * pushed to EVAL_SESSION_REPO.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));

import { noteStoredSettings } from "../../../src/config.js";
import { graphCopyRefused } from "../../../src/workers/eval-session-executor.js";

afterEach(() => {
  vi.unstubAllEnvs();
  noteStoredSettings({});
});

const reads = (value: string) => {
  vi.stubEnv("READS", value);
  // The config is rebuilt only when the stored settings change: two notes, so it reads READS again.
  noteStoredSettings({ refresh: Date.now() } as never);
  noteStoredSettings({});
};

describe("a copy of the deployment's graph", () => {
  it("goes anywhere from the public graph at the public label", async () => {
    reads("open");
    expect(await graphCopyRefused("public", async () => false)).toBeNull();
  });

  it("goes to a private repository at any label", async () => {
    reads("members");
    expect(await graphCopyRefused("members", async () => true)).toBeNull();
  });

  it("does not go to a public repository from a members-only deployment, even at its public label", async () => {
    reads("members");
    expect(await graphCopyRefused("public", async () => false)).toMatch(/is public.*fixtures/);
  });

  it("does not go where GitHub will not say the repository is private", async () => {
    reads("open");
    expect(await graphCopyRefused("sensitive", async () => null)).toMatch(/would not say is private/);
  });
});
