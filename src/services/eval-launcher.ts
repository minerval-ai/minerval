/**
 * Starting and stopping an eval session's container (docs/eval-sessions.md).
 *
 * Two launchers, chosen by EVAL_SESSION_LAUNCHER: `ecs`, one Fargate task
 * per session started with RunTask from the task definition the eval
 * session stack makes (infra/lib/eval-session-stack.ts), as the Lean
 * checker's cold lane was designed; and `docker`, a container on the
 * worker's own machine through the Docker CLI, for a packaged deployment
 * and for trying it by hand. Either way the container is given three things
 * in its environment, none of them a production credential: where the
 * gateway is, the session's id, and the session's gateway token. Everything
 * else (the brief, the commit, the graph's address) it asks the gateway for.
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
}

export type TaskState = "running" | "stopped" | "unknown";

export interface EvalLauncher {
  readonly name: "ecs" | "docker";
  /** Start the session's container; returns what identifies it (a task ARN, a container id). */
  start(spec: LaunchSpec): Promise<string>;
  state(taskRef: string): Promise<TaskState>;
  stop(taskRef: string, reason: string): Promise<void>;
}

/** The container's environment: the three things it is given. */
export function containerEnvironment(spec: LaunchSpec): Record<string, string> {
  return {
    EVAL_GATEWAY_URL: spec.gatewayUrl,
    EVAL_SESSION_ID: spec.sessionId,
    EVAL_SESSION_TOKEN: spec.token,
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
        // The gateway runs on this machine when the worker does.
        "--add-host",
        "host.docker.internal:host-gateway",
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
