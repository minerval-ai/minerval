/**
 * Where a session's container may reach through the gateway
 * (eval-session-executor.ts sessionHosts): what the deployment's own agents
 * may fetch from, and the session's own list.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const inForce = vi.hoisted(() => ({ value: false }));
vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));
vi.mock("../../../src/services/egress-hosts.js", async (original) => ({
  ...(await original<typeof import("../../../src/services/egress-hosts.js")>()),
  fetchListInForce: async () => inForce.value,
}));

import { noteStoredSettings } from "../../../src/config.js";
import { sessionHosts } from "../../../src/workers/eval-session-executor.js";

afterEach(() => {
  vi.unstubAllEnvs();
  noteStoredSettings({});
});

describe("where a session may reach", () => {
  it("is any public host where the deployment's agents may fetch from any", async () => {
    inForce.value = false;
    expect(await sessionHosts()).toBe("any");
  });

  it("is the deployment's fetch list and the session's own where the deployment holds its agents to a list", async () => {
    inForce.value = true;
    vi.stubEnv("FETCH_ALLOWED_HOSTS", "arxiv.org,doi.org");
    vi.stubEnv("EVAL_SESSION_ALLOWED_HOSTS", "registry.npmjs.org");
    noteStoredSettings({});
    expect(await sessionHosts()).toEqual(["registry.npmjs.org", "arxiv.org", "doi.org"]);
  });
});
