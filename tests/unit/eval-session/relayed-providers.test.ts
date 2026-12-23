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
      services: expect.any(Array),
    });
    expect(out.models.MATCHER_MODEL).toBe("qwen/qwen3-235b-a22b");
    expect(out.models.STEWARD_MODEL).toMatch(/^claude-/);
    expect(JSON.stringify(out)).not.toContain("or-key");
  });

  it("gives every setting the deployment has set, from its environment or the app, and no secret or fact of its machine", () => {
    vi.stubEnv("FEATURES_OFF", "prizes");
    vi.stubEnv("STEWARD_MODEL", "claude-opus-5-5");
    vi.stubEnv("PROVIDER_LABELS", '{"anthropic":["public"]}');
    vi.stubEnv("DATABASE_URL", "postgresql://owner:pw@db/minerval");
    vi.stubEnv("PORT", "3000");
    vi.stubEnv("EVAL_SESSION_EGRESS", "allowlist");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-secret");
    noteStoredSettings({ MATCHING_TOP_K: "12", OPENROUTER_API_KEY: "or-key" });
    const { settings } = relayedProviders();
    expect(settings).toMatchObject({
      FEATURES_OFF: "prizes",
      STEWARD_MODEL: "claude-opus-5-5",
      PROVIDER_LABELS: '{"anthropic":["public"]}',
      MATCHING_TOP_K: "12",
    });
    for (const k of ["DATABASE_URL", "PORT", "EVAL_SESSION_EGRESS", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"]) expect(settings).not.toHaveProperty(k);
    expect(JSON.stringify(settings)).not.toMatch(/secret|or-key|owner:pw/);
  });

  it("turns the copy's fetch list on where the session is held to it, so its agents are told", () => {
    vi.stubEnv("FETCH_ALLOWLIST", "auto");
    noteStoredSettings({});
    expect(relayedProviders().settings.FETCH_ALLOWLIST).toBe("auto");
    expect(relayedProviders({ held: true }).settings.FETCH_ALLOWLIST).toBe("on");
  });
});
