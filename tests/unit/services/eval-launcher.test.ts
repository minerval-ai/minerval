/**
 * The launchers' check, where eval sessions are held to a list of hosts
 * (src/services/eval-launcher.ts, docs/eval-sessions.md, "Its network"): a
 * container the launcher can see would reach more than the gateway is never
 * started, and the refusal says how to set the network up or turn the list off.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const KEYS = ["EVAL_SESSION_ECS_PUBLIC_IP", "EVAL_SESSION_DOCKER_NETWORK"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.resetModules();
});

async function launchers(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  vi.resetModules();
  return import("../../../src/services/eval-launcher.js");
}

describe("held to the list", () => {
  it("refuses an ECS task with a public address, and passes one without", async () => {
    const withIp = await launchers({ EVAL_SESSION_ECS_PUBLIC_IP: "true" });
    const err = await withIp.ecsLauncher().assertConfined().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(withIp.EgressNotConfinedError);
    expect((err as Error).message).toMatch(/public address/);
    expect((err as Error).message).toMatch(/EVAL_SESSION_EGRESS=open/);

    const without = await launchers({ EVAL_SESSION_ECS_PUBLIC_IP: "false" });
    await expect(without.ecsLauncher().assertConfined()).resolves.toBeUndefined();
  });

  it("refuses a Docker container with no network of its own", async () => {
    const mod = await launchers({});
    const err = await mod.dockerLauncher().assertConfined().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(mod.EgressNotConfinedError);
    expect((err as Error).message).toMatch(/--internal/);
  });

  it("tells the container whether it is held to the list", async () => {
    const mod = await launchers({});
    const spec = { sessionId: "s1", token: "t", gatewayUrl: "http://gw:8790", image: "i" };
    expect(mod.containerEnvironment({ ...spec, egress: "allowlist" }).EVAL_EGRESS).toBe("allowlist");
    expect(mod.containerEnvironment({ ...spec, egress: "open" }).EVAL_EGRESS).toBe("open");
  });
});
