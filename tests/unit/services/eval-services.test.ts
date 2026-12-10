/**
 * The deployment's outside services as the gateway relays them to a
 * session's copy of Minerval (eval-services.ts): offered only where the
 * deployment has them, and charged as the deployment charges its own runs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const metered = vi.hoisted(() => [] as Array<{ provider: string; model: string; units: number; costMicroUsd: number }>);
vi.mock("../../../src/db/client.js", () => ({ rawQuery: vi.fn(async () => []), withTransaction: vi.fn() }));
vi.mock("../../../src/services/usage-service.js", () => ({
  meterExternalUsage: vi.fn(async (u: (typeof metered)[number]) => void metered.push(u)),
}));

import { configWith, noteStoredSettings } from "../../../src/config.js";
import { evalServices } from "../../../src/services/eval-services.js";

afterEach(() => {
  vi.unstubAllEnvs();
  noteStoredSettings({});
  metered.length = 0;
});

/** The configuration this environment makes, built afresh. */
function deployment(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return configWith({});
}

describe("the outside services a session's copy is given", () => {
  it("are those the deployment has, at its own address with its own credential", () => {
    expect(Object.keys(evalServices(deployment({ ELICIT_API_KEY: "", PANGRAM_API_KEY: "", LEAN_CHECKER_URL: "" })))).toEqual([]);
    const services = evalServices(
      deployment({ ELICIT_API_KEY: "el-key", PANGRAM_API_KEY: "pg-key", LEAN_CHECKER_URL: "http://lean.internal:8080", LEAN_CHECKER_TOKEN: "lean-tok", FEATURES_OFF: "" })
    );
    expect(Object.keys(services).sort()).toEqual(["elicit", "lean", "pangram", "pangram_plagiarism"]);
    expect(services.elicit!.headers).toEqual({ authorization: "Bearer el-key" });
    expect(services.pangram!.headers).toEqual({ "x-api-key": "pg-key" });
    expect(services.lean).toMatchObject({ baseUrl: "http://lean.internal:8080", headers: { authorization: "Bearer lean-tok" } });
  });

  it("leave out the Lean checker where mathematics is off, as the deployment does", () => {
    expect(evalServices(deployment({ LEAN_CHECKER_URL: "http://lean.internal:8080", FEATURES_OFF: "mathematics" })).lean).toBeUndefined();
  });

  it("charge Elicit per tool call, Pangram per word sent, and the Lean checker once per check from its record", async () => {
    const services = evalServices(
      deployment({
        ELICIT_API_KEY: "k",
        ELICIT_USD_PER_CALL: "2",
        PANGRAM_API_KEY: "k",
        PANGRAM_AI_USD_PER_WORD: "0.001",
        LEAN_CHECKER_URL: "http://lean",
        FEATURES_OFF: "",
      })
    );
    await services.elicit!.meterRequest("/", { jsonrpc: "2.0", method: "initialize" });
    await services.elicit!.meterRequest("/", { jsonrpc: "2.0", method: "tools/call", params: { name: "search_papers" } });
    await services.pangram!.meterRequest("/task", { text: "one two three four" });
    await services.pangram!.meterRequest("/task/abc", null);
    const done = { check_id: "c1", status: "done", resource: { wall_ms: 3_600_000 }, pin_id: "p1" };
    await services.lean!.meterResponse("/v1/checks/c1", { ...done, status: "running" }, 5);
    await services.lean!.meterResponse("/v1/checks/c1", done, 5);
    await services.lean!.meterResponse("/v1/checks/c1", done, 5);
    await services.lean!.meterResponse("/v1/search", { ok: true, hits: [], pin_id: "p1" }, 2000);
    await services.lean!.meterResponse("/health", { status: "ok", pin: { pin_id: "p1" } }, 3);
    expect(metered.map((m) => [m.provider, m.model, m.units])).toEqual([
      ["elicit", "elicit/search_papers", 1],
      ["pangram", "pangram/check_ai", 4],
      ["lean", "lean-checker/p1", 3_600_000],
      ["lean", "lean-checker/p1", 2000],
    ]);
    expect(metered[0]!.costMicroUsd).toBe(2_000_000);
    expect(metered[1]!.costMicroUsd).toBeCloseTo(4000);
  });
});
