/**
 * The launchers' check, where sessions are held to a list of hosts
 * (src/services/session-launcher.ts, docs/eval-sessions.md, "Its network"): a
 * container the launcher can see would reach more than the gateway is never
 * started, and the refusal says how to set the network up or turn the list off,
 * naming the settings of the session kind whose session it is. Shown here with
 * eval sessions' settings (evalContainerSettings).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const KEYS = [
  "EVAL_SESSION_ECS_PUBLIC_IP",
  "EVAL_SESSION_DOCKER_NETWORK",
  "EVAL_SESSION_DOCKER_MEMORY",
  "EVAL_SESSION_DOCKER_CPUS",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.doUnmock("node:child_process");
  vi.resetModules();
});

async function launchers(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  vi.resetModules();
  const mod = await import("../../../src/services/session-launcher.js");
  const { evalContainerSettings } = await import("../../../src/services/eval-session-service.js");
  return {
    ...mod,
    ecsLauncher: () => mod.ecsLauncher(evalContainerSettings),
    dockerLauncher: () => mod.dockerLauncher(evalContainerSettings),
  };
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
    expect(mod.containerEnvironment({ ...spec, egress: "allowlist" }, "EVAL").EVAL_EGRESS).toBe("allowlist");
    expect(mod.containerEnvironment({ ...spec, egress: "open" }, "EVAL").EVAL_EGRESS).toBe("open");
    expect(mod.containerEnvironment({ ...spec, egress: "open" }, "EXPERIMENT")).toEqual({
      EXPERIMENT_GATEWAY_URL: "http://gw:8790",
      EXPERIMENT_SESSION_ID: "s1",
      EXPERIMENT_SESSION_TOKEN: "t",
      EXPERIMENT_EGRESS: "open",
    });
  });
});

describe("the Docker container's size", () => {
  async function dockerRunArgs(env: Partial<Record<(typeof KEYS)[number], string>>): Promise<string[]> {
    const calls: string[][] = [];
    vi.doMock("node:child_process", () => ({
      execFile: (_file: string, args: string[], cb: (err: null, out: { stdout: string; stderr: string }) => void) => {
        calls.push(args);
        cb(null, { stdout: "container-id\n", stderr: "" });
      },
    }));
    const mod = await launchers(env);
    const ref = await mod.dockerLauncher().start({
      sessionId: "s1",
      token: "t",
      gatewayUrl: "http://gw:8790",
      image: "minerval-eval-session:latest",
      egress: "allowlist",
    });
    expect(ref).toBe("container-id");
    return calls[0];
  }

  it("is the Fargate task's unless set, with swap held to the memory", async () => {
    const args = await dockerRunArgs({});
    expect(args.join(" ")).toContain("--memory 8g --memory-swap 8g --cpus 2");
  });

  it("follows the settings, and an empty one leaves it unlimited", async () => {
    const set = await dockerRunArgs({ EVAL_SESSION_DOCKER_MEMORY: "6g", EVAL_SESSION_DOCKER_CPUS: "1.5" });
    expect(set.join(" ")).toContain("--memory 6g --memory-swap 6g --cpus 1.5");
    const unlimited = await dockerRunArgs({ EVAL_SESSION_DOCKER_MEMORY: "", EVAL_SESSION_DOCKER_CPUS: "" });
    expect(unlimited).not.toContain("--memory");
    expect(unlimited).not.toContain("--cpus");
  });
});
