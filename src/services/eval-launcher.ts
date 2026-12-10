/**
 * Starting and stopping an eval session's container (docs/eval-sessions.md).
 *
 * Two launchers, chosen by EVAL_SESSION_LAUNCHER: `ecs`, one Fargate task
 * per session started with RunTask from the task definition the eval
 * session stack makes (infra/lib/eval-session-stack.ts), as the Lean
 * checker's cold lane was designed; and `docker`, a container on the
 * worker's own machine through the Docker CLI, for a packaged deployment
 * and for trying it by hand. Either way the container is given four things
 * in its environment, none of them a production credential: where the
 * gateway is, the session's id, the session's gateway token, and whether it
 * is held to the list of hosts (so its runner probes its network and reaches
 * out only through the gateway). Everything else (the brief, the commit, the
 * graph's address) it asks the gateway for.
 *
 * Where sessions are held to the list (EVAL_SESSION_EGRESS=allowlist), each
 * launcher first checks what it can of the container's network, and refuses
 * to start a container it can see would reach more than the gateway
 * (EgressNotConfinedError). What it cannot see (a subnet's routes, a host's
 * firewall) the runner's probe finds once the container is up, before it
 * is told anything.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadConfig } from "../config.js";

const run = promisify(execFile);

export interface LaunchSpec {
  sessionId: string;
  /** The gateway token; given to the container and to nothing else. */
  token: string;
  gatewayUrl: string;
  image: string;
  /** Whether the container reaches out only through the gateway, to the listed hosts. */
  egress: "allowlist" | "open";
}

/** A launcher that can see the container would not be confined to the gateway; nothing was started. */
export class EgressNotConfinedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressNotConfinedError";
  }
}

const TURN_OFF =
  "To run sessions with open egress instead, set EVAL_SESSION_EGRESS=open (eval_sessions.egress); " +
  "docs/eval-sessions.md, \"Its network\", says what each choice means.";

export type TaskState = "running" | "stopped" | "unknown";

export interface EvalLauncher {
  readonly name: "ecs" | "docker";
  /** Refuse, with EgressNotConfinedError, where this launcher can see a container would reach more than the gateway. */
  assertConfined(): Promise<void>;
  /** Start the session's container; returns what identifies it (a task ARN, a container id). */
  start(spec: LaunchSpec): Promise<string>;
  state(taskRef: string): Promise<TaskState>;
  stop(taskRef: string, reason: string): Promise<void>;
}

/** The container's environment: the four things it is given. */
export function containerEnvironment(spec: LaunchSpec): Record<string, string> {
  return {
    EVAL_GATEWAY_URL: spec.gatewayUrl,
    EVAL_SESSION_ID: spec.sessionId,
    EVAL_SESSION_TOKEN: spec.token,
    EVAL_EGRESS: spec.egress,
  };
}

export function ecsLauncher(): EvalLauncher {
  const config = loadConfig();
  // Loaded when used: a deployment on the Docker launcher never needs it.
  const sdk = import("@aws-sdk/client-ecs");
  let client: import("@aws-sdk/client-ecs").ECSClient | null = null;
  const ecs = async () => {
    const mod = await sdk;
    client ??= new mod.ECSClient({});
    return { mod, client };
  };
  return {
    name: "ecs",
    async assertConfined() {
      // A task with a public address reaches the internet past any proxy.
      // Its subnets' routes are the rest of it, which the probe checks.
      if (loadConfig().evalSessionEcsPublicIp) {
        throw new EgressNotConfinedError(
          "Eval sessions are held to a list of hosts, but EVAL_SESSION_ECS_PUBLIC_IP gives each session's task a " +
            "public address, through which it would reach the internet without the gateway. Place sessions in " +
            "subnets with no route out and no public address (the eval session stack does, with " +
            "-c evalSessionEgress=allowlist). " + TURN_OFF
        );
      }
    },
    async start(spec) {
      if (!config.evalSessionEcsCluster || !config.evalSessionEcsTaskDefinition) {
        throw new Error("EVAL_SESSION_ECS_CLUSTER and EVAL_SESSION_ECS_TASK_DEFINITION must be set for the ecs launcher.");
      }
      const { mod, client } = await ecs();
      const out = await client.send(
        new mod.RunTaskCommand({
          cluster: config.evalSessionEcsCluster,
          taskDefinition: config.evalSessionEcsTaskDefinition,
          launchType: "FARGATE",
          count: 1,
          startedBy: `eval-${spec.sessionId}`.slice(0, 36),
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: config.evalSessionEcsSubnets,
              securityGroups: config.evalSessionEcsSecurityGroups,
              assignPublicIp: config.evalSessionEcsPublicIp ? "ENABLED" : "DISABLED",
            },
          },
          overrides: {
            containerOverrides: [
              {
                name: "session",
                environment: Object.entries(containerEnvironment(spec)).map(([name, value]) => ({ name, value })),
              },
            ],
          },
        })
      );
      const task = out.tasks?.[0]?.taskArn;
      if (!task) {
        const why = out.failures?.map((f) => `${f.reason ?? "?"} ${f.detail ?? ""}`.trim()).join("; ");
        throw new Error(`RunTask started no task${why ? `: ${why}` : ""}.`);
      }
      return task;
    },
    async state(taskRef) {
      const { mod, client } = await ecs();
      const out = await client.send(new mod.DescribeTasksCommand({ cluster: config.evalSessionEcsCluster, tasks: [taskRef] }));
      const status = out.tasks?.[0]?.lastStatus;
      if (!status) return "unknown";
      return status === "STOPPED" || status === "DEPROVISIONING" ? "stopped" : "running";
    },
    async stop(taskRef, reason) {
      const { mod, client } = await ecs();
      await client.send(new mod.StopTaskCommand({ cluster: config.evalSessionEcsCluster, task: taskRef, reason: reason.slice(0, 255) }));
    },
  };
}

export function dockerLauncher(): EvalLauncher {
  const config = loadConfig();
  return {
    name: "docker",
    async assertConfined() {
      const network = loadConfig().evalSessionDockerNetwork;
      if (!network) {
        throw new EgressNotConfinedError(
          "Eval sessions are held to a list of hosts, but EVAL_SESSION_DOCKER_NETWORK is not set, so a session's " +
            "container would join Docker's default network and reach the internet without the gateway. Give it an " +
            "internal network (docker network create --internal ...) that the worker also joins, and set " +
            "EVAL_GATEWAY_URL to the worker's name on it. " + TURN_OFF
        );
      }
      let internal: string;
      try {
        internal = (await run("docker", ["network", "inspect", "-f", "{{.Internal}}", network])).stdout.trim();
      } catch (err) {
        throw new EgressNotConfinedError(
          `Eval sessions are held to a list of hosts, and the network EVAL_SESSION_DOCKER_NETWORK names (${network}) ` +
            `could not be inspected: ${err instanceof Error ? err.message : String(err)}. ` + TURN_OFF
        );
      }
      if (internal !== "true") {
        throw new EgressNotConfinedError(
          `Eval sessions are held to a list of hosts, but the network ${network} is not internal, so a session's ` +
            `container would reach the internet without the gateway. Use a network made with --internal that the ` +
            `worker also joins. ` + TURN_OFF
        );
      }
    },
    async start(spec) {
      const env = Object.entries(containerEnvironment(spec)).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const args = [
        "run",
        "-d",
        "--name",
        `minerval-eval-${spec.sessionId}`,
        "--label",
        `minerval.eval_session=${spec.sessionId}`,
        ...(config.evalSessionDockerNetwork ? ["--network", config.evalSessionDockerNetwork] : []),
        // The container's size, as the ECS launcher's task definition sets
        // it. Swap is held to the same figure, so a session past its memory
        // is stopped rather than slowing the machine it shares.
        ...(config.evalSessionDockerMemory
          ? ["--memory", config.evalSessionDockerMemory, "--memory-swap", config.evalSessionDockerMemory]
          : []),
        ...(config.evalSessionDockerCpus ? ["--cpus", config.evalSessionDockerCpus] : []),
        // The gateway runs on this machine when the worker does. On an
        // internal network the host is not reached this way, and the
        // gateway is the worker's name on that network instead.
        ...(spec.egress === "open" ? ["--add-host", "host.docker.internal:host-gateway"] : []),
        ...env,
        spec.image,
      ];
      const { stdout } = await run("docker", args);
      return stdout.trim();
    },
    async state(taskRef) {
      try {
        const { stdout } = await run("docker", ["inspect", "-f", "{{.State.Running}}", taskRef]);
        return stdout.trim() === "true" ? "running" : "stopped";
      } catch {
        return "unknown";
      }
    },
    async stop(taskRef) {
      await run("docker", ["rm", "-f", taskRef]).catch(() => null);
    },
  };
}

export function evalLauncher(): EvalLauncher {
  return loadConfig().evalSessionLauncher === "ecs" ? ecsLauncher() : dockerLauncher();
}
