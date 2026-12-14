/**
 * Starting and stopping a session's container: the launcher the container
 * session instruments share (docs/eval-sessions.md, docs/experiment-sessions.md).
 * Each instrument passes its own settings; nothing here belongs to one of them.
 *
 * Two launchers: `ecs`, one Fargate task per session started with RunTask
 * from the instrument's task definition, and `docker`, a container on the
 * worker's own machine through the Docker CLI, for a packaged deployment and
 * for trying it by hand. Either way the container is given four things in its
 * environment, none of them a production credential: where the gateway is,
 * the session's id, the session's gateway token, and whether it is held to
 * the list of hosts (so its runner probes its network and reaches out only
 * through the gateway). Everything else it asks the gateway for.
 *
 * Where sessions are held to the list, each launcher first checks what it can
 * of the container's network, and refuses to start a container it can see
 * would reach more than the gateway (EgressNotConfinedError). What it cannot
 * see (a subnet's routes, a host's firewall) the runner's probe finds once the
 * container is up, before it is told anything.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * One instrument's container settings, read when they are used so an
 * administrator's change applies to the next container started.
 */
export interface ContainerSettings {
  /** Short and lower-case: names the container ("minerval-<kind>-<id>") and the ECS task's startedBy. */
  kind: string;
  /** What the instrument's sessions are called in a refusal: "Eval sessions", "Experiment sessions". */
  noun: string;
  /** The prefix of the four variables the container is given: <prefix>_GATEWAY_URL, _SESSION_ID, _SESSION_TOKEN, _EGRESS. */
  envPrefix: string;
  /** The environment variables of the settings a refusal names, so it can say which to change. */
  names: {
    egress: string;
    gatewayUrl: string;
    ecsCluster: string;
    ecsTaskDefinition: string;
    ecsPublicIp: string;
    dockerNetwork: string;
  };
  /** The doc whose "Its network" section says how to set the network up. */
  doc: string;
  launcher: "ecs" | "docker";
  ecs: { cluster: string; taskDefinition: string; subnets: string[]; securityGroups: string[]; publicIp: boolean };
  docker: { network: string; memory: string; cpus: string };
}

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

function turnOff(s: ContainerSettings): string {
  return (
    `To run sessions with open egress instead, set ${s.names.egress}=open; ` +
    `${s.doc}, "Its network", says what each choice means.`
  );
}

export type TaskState = "running" | "stopped" | "unknown";

export interface SessionLauncher {
  readonly name: "ecs" | "docker";
  /** Refuse, with EgressNotConfinedError, where this launcher can see a container would reach more than the gateway. */
  assertConfined(): Promise<void>;
  /** Start the session's container; returns what identifies it (a task ARN, a container id). */
  start(spec: LaunchSpec): Promise<string>;
  state(taskRef: string): Promise<TaskState>;
  stop(taskRef: string, reason: string): Promise<void>;
}

/** The container's environment: the four things it is given, named with the instrument's prefix. */
export function containerEnvironment(spec: LaunchSpec, envPrefix: string): Record<string, string> {
  return {
    [`${envPrefix}_GATEWAY_URL`]: spec.gatewayUrl,
    [`${envPrefix}_SESSION_ID`]: spec.sessionId,
    [`${envPrefix}_SESSION_TOKEN`]: spec.token,
    [`${envPrefix}_EGRESS`]: spec.egress,
  };
}

export function ecsLauncher(settings: () => ContainerSettings): SessionLauncher {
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
      const s = settings();
      if (s.ecs.publicIp) {
        throw new EgressNotConfinedError(
          `${s.noun} are held to a list of hosts, but ${s.names.ecsPublicIp} gives each session's task a ` +
            "public address, through which it would reach the internet without the gateway. Place sessions in " +
            "subnets with no route out and no public address. " + turnOff(s)
        );
      }
    },
    async start(spec) {
      const s = settings();
      if (!s.ecs.cluster || !s.ecs.taskDefinition) {
        throw new Error(`${s.names.ecsCluster} and ${s.names.ecsTaskDefinition} must be set for the ecs launcher.`);
      }
      const { mod, client } = await ecs();
      const out = await client.send(
        new mod.RunTaskCommand({
          cluster: s.ecs.cluster,
          taskDefinition: s.ecs.taskDefinition,
          launchType: "FARGATE",
          count: 1,
          startedBy: `${s.kind}-${spec.sessionId}`.slice(0, 36),
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: s.ecs.subnets,
              securityGroups: s.ecs.securityGroups,
              assignPublicIp: s.ecs.publicIp ? "ENABLED" : "DISABLED",
            },
          },
          overrides: {
            containerOverrides: [
              {
                name: "session",
                environment: Object.entries(containerEnvironment(spec, s.envPrefix)).map(([name, value]) => ({ name, value })),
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
      const out = await client.send(new mod.DescribeTasksCommand({ cluster: settings().ecs.cluster, tasks: [taskRef] }));
      const status = out.tasks?.[0]?.lastStatus;
      if (!status) return "unknown";
      return status === "STOPPED" || status === "DEPROVISIONING" ? "stopped" : "running";
    },
    async stop(taskRef, reason) {
      const { mod, client } = await ecs();
      await client.send(new mod.StopTaskCommand({ cluster: settings().ecs.cluster, task: taskRef, reason: reason.slice(0, 255) }));
    },
  };
}

export function dockerLauncher(settings: () => ContainerSettings): SessionLauncher {
  return {
    name: "docker",
    async assertConfined() {
      const s = settings();
      const network = s.docker.network;
      if (!network) {
        throw new EgressNotConfinedError(
          `${s.noun} are held to a list of hosts, but ${s.names.dockerNetwork} is not set, so a session's ` +
            "container would join Docker's default network and reach the internet without the gateway. Give it an " +
            "internal network (docker network create --internal ...) that the worker also joins, and set " +
            `${s.names.gatewayUrl} to the worker's name on it. ` + turnOff(s)
        );
      }
      let internal: string;
      try {
        internal = (await run("docker", ["network", "inspect", "-f", "{{.Internal}}", network])).stdout.trim();
      } catch (err) {
        throw new EgressNotConfinedError(
          `${s.noun} are held to a list of hosts, and the network ${s.names.dockerNetwork} names (${network}) ` +
            `could not be inspected: ${err instanceof Error ? err.message : String(err)}. ` + turnOff(s)
        );
      }
      if (internal !== "true") {
        throw new EgressNotConfinedError(
          `${s.noun} are held to a list of hosts, but the network ${network} is not internal, so a session's ` +
            `container would reach the internet without the gateway. Use a network made with --internal that the ` +
            `worker also joins. ` + turnOff(s)
        );
      }
    },
    async start(spec) {
      const s = settings();
      const env = Object.entries(containerEnvironment(spec, s.envPrefix)).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const args = [
        "run",
        "-d",
        "--name",
        `minerval-${s.kind}-${spec.sessionId}`,
        "--label",
        `minerval.${s.kind}_session=${spec.sessionId}`,
        ...(s.docker.network ? ["--network", s.docker.network] : []),
        // The container's size, as the ECS launcher's task definition sets
        // it. Swap is held to the same figure, so a session past its memory
        // is stopped rather than slowing the machine it shares.
        ...(s.docker.memory ? ["--memory", s.docker.memory, "--memory-swap", s.docker.memory] : []),
        ...(s.docker.cpus ? ["--cpus", s.docker.cpus] : []),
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

/** The launcher an instrument's settings name. */
export function sessionLauncher(settings: () => ContainerSettings): SessionLauncher {
  return settings().launcher === "ecs" ? ecsLauncher(settings) : dockerLauncher(settings);
}
