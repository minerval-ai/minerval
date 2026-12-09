/**
 * What the worker tells a session's runner of the models its copy of
 * Minerval can call (eval-session-executor.ts relayedProviders): the
 * providers the deployment holds a key for, its endpoints with their rates,
 * and its own model settings.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));

import { noteStoredSettings } from "../../../src/config.js";
import { relayedProviders } from "../../../src/workers/eval-session-executor.js";

afterEach(() => {
  vi.unstubAllEnvs();
  noteStoredSettings({});
});

describe("relayedProviders", () => {
  it("names the providers with a key, the endpoints and their rates, and the deployment's model settings", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    noteStoredSettings({
      OPENROUTER_API_KEY: "or-key",
      MATCHER_MODEL: "qwen/qwen3-235b-a22b",
      MODEL_ENDPOINTS: '[{"name":"local","baseUrl":"http://vllm.internal:8000/v1","inputUsdPerMtok":0.5,"outputUsdPerMtok":1.5}]',
    });
    const out = relayedProviders();
    expect(out.providers).toEqual({
      openai: false,
      openrouter: true,
      endpoints: [{ name: "local", input_usd_per_mtok: 0.5, output_usd_per_mtok: 1.5 }],
    });
    expect(out.models.MATCHER_MODEL).toBe("qwen/qwen3-235b-a22b");
    expect(out.models.STEWARD_MODEL).toMatch(/^claude-/);
    expect(JSON.stringify(out)).not.toContain("or-key");
  });
});
