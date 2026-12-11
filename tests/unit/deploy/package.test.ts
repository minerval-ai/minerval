/**
 * The packaged private deployment (deploy/compose.yml, deploy/env.example,
 * docs/self-hosting.md): what can be held from the files alone.
 *
 *   - No secret is in a file: every setting env.example leaves active is
 *     empty, and the Compose file names no value for one.
 *   - Every setting the Compose file takes from the deployment is named in
 *     env.example, with a comment, and every setting env.example names is
 *     one the Compose file takes.
 *   - Every setting the Compose file hands the API is one the API reads.
 *   - The sandbox is on one network that has no route out and publishes no
 *     port, and the database publishes none.
 *   - The deployment is a members-only one and nothing in it names a kind
 *     of organization.
 *   - The eval and experiment session workers are in files of their own,
 *     added where a deployment names one: their sessions reach the worker's
 *     gateway and nothing else, and the worker is given the Docker socket
 *     only where sessions run on the same machine.
 */
import { settingByEnv } from "../../../src/settings-registry.js";
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..", "..");
const compose = readFileSync(join(ROOT, "deploy", "compose.yml"), "utf8");
const example = readFileSync(join(ROOT, "deploy", "env.example"), "utf8");
const evalLocal = readFileSync(join(ROOT, "deploy", "eval-sessions.yml"), "utf8");
const evalRemote = readFileSync(join(ROOT, "deploy", "eval-sessions-remote.yml"), "utf8");
const experimentLocal = readFileSync(join(ROOT, "deploy", "experiment-sessions.yml"), "utf8");

/** One service's block of the Compose file, as text. */
function service(name: string): string {
  const services = compose.slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nvolumes:\n"));
  const start = services.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no service ${name}`);
  const rest = services.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/** The settings env.example names: active ones with their values, and commented ones. */
function exampleSettings(): { active: Map<string, string>; commented: Set<string>; uncommentedLines: string[] } {
  const active = new Map<string, string>();
  const commented = new Set<string>();
  const uncommentedLines: string[] = [];
  for (const line of example.split("\n")) {
    const on = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    const off = /^# ([A-Z][A-Z0-9_]*)=/.exec(line);
    if (on) active.set(on[1]!, on[2]!);
    else if (off) commented.add(off[1]!);
    if (line.trim() && !line.startsWith("#")) uncommentedLines.push(line);
  }
  return { active, commented, uncommentedLines };
}

/** Settings a Compose file takes from the deployment: interpolated, or passed through by name. */
function takenFromDeployment(text = compose): { interpolated: Set<string>; required: Set<string>; passedThrough: Set<string> } {
  const interpolated = new Set<string>();
  const required = new Set<string>();
  for (const m of text.matchAll(/\$\{([A-Z][A-Z0-9_]*)(:\?|:-)?/g)) {
    interpolated.add(m[1]!);
    if (m[2] === ":?") required.add(m[1]!);
  }
  const passedThrough = new Set<string>();
  for (const m of text.matchAll(/^      - ([A-Z][A-Z0-9_]*)$/gm)) passedThrough.add(m[1]!);
  return { interpolated, required, passedThrough };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === ".next" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mjs|py)$/.test(entry.name) ? [path] : [];
  });
}

describe("no secret is in a file", () => {
  it("every setting env.example leaves active has no value", () => {
    const { active, uncommentedLines } = exampleSettings();
    expect([...active].filter(([, value]) => value !== "")).toEqual([]);
    // And nothing else in the file is anything but a comment.
    expect(uncommentedLines.filter((line) => !/^[A-Z][A-Z0-9_]*=$/.test(line))).toEqual([]);
  });

  it("the Compose files give no secret a value of their own", () => {
    const given: string[] = [];
    for (const line of [compose, evalLocal, evalRemote].join("\n").split("\n")) {
      const setting = /^\s*(?:- )?([A-Z][A-Z0-9_]*)\s*[:=]\s*(.*)$/.exec(line);
      if (!setting || !/(PASSWORD|SECRET|TOKEN|_KEY|API_KEYS)/.test(setting[1]!)) continue;
      // Taken from .env by name, or nothing at all.
      if (setting[2] !== "" && !setting[2]!.startsWith("${")) given.push(line.trim());
    }
    expect(given).toEqual([]);
  });
});

describe("the settings a deployment gives", () => {
  const { active, commented } = exampleSettings();
  const named = new Set([...active.keys(), ...commented]);
  const { interpolated, required, passedThrough } = takenFromDeployment();
  // The eval session files' settings are named in env.example too, commented
  // out: they are needed only where a deployment adds one of those files.
  const evalTaken = [evalLocal, evalRemote, experimentLocal].map((text) => takenFromDeployment(text));
  const evalNames = new Set(evalTaken.flatMap((t) => [...t.interpolated, ...t.passedThrough]));

  it("are each named in env.example", () => {
    // The commit is stamped by whoever builds the image, not chosen by the deployment.
    const taken = [...new Set([...interpolated, ...passedThrough, ...evalNames])].filter(
      (name) => name !== "GIT_SHA" && name !== "MINERVAL_COMMIT"
    );
    // A setting the administrators set in the app has no line in env.example
    // (docs/settings.md): the Compose file still passes it through, so that a
    // deployment that fixed it in .env before the app could set it keeps it.
    const setInTheApp = (name: string) => {
      const row = settingByEnv(name);
      return row !== undefined && row.where !== "machine";
    };
    expect(taken.filter((name) => !named.has(name) && !setInTheApp(name)).sort()).toEqual([]);
    // And env.example is cut to what stays on the machine: it names no setting of the app's, but for the one a
    // private deployment's package starts differently from the code (the run log's mode).
    expect([...named].filter(setInTheApp).sort()).toEqual(["RUN_LOG_MODE"]);
  });

  it("and env.example names none the Compose files do not take", () => {
    // COMPOSE_FILE is read by Compose itself: it names the files that are used.
    const taken = new Set([...interpolated, ...passedThrough, ...evalNames, "COMPOSE_FILE"]);
    expect([...named].filter((name) => !taken.has(name)).sort()).toEqual([]);
  });

  it("the ones with no starting value are the active lines, and Compose stops on each while it is empty", () => {
    expect([...active.keys()].sort()).toEqual([...required].sort());
  });

  it("the eval session files' are commented out, since only a deployment that adds one needs them", () => {
    expect([...evalNames].filter((name) => active.has(name))).toEqual([]);
    expect(commented.has("COMPOSE_FILE")).toBe(true);
  });

  it("each has a comment above it", () => {
    const lines = example.split("\n");
    const bare: string[] = [];
    lines.forEach((line, i) => {
      const setting = /^(?:# )?([A-Z][A-Z0-9_]*)=/.exec(line);
      if (!setting) return;
      // The line above is a sentence of comment, or another setting that shares one.
      const above = lines[i - 1] ?? "";
      if (!/^# \S/.test(above)) bare.push(setting[1]!);
    });
    expect(bare).toEqual([]);
  });

  it("every setting handed to the API or the web app is one its code reads", () => {
    const read = new Set<string>();
    for (const dir of ["src", "web/app", "web/lib", "web/components"]) {
      for (const file of sourceFiles(join(ROOT, dir))) {
        for (const m of readFileSync(file, "utf8").matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) read.add(m[1]!);
      }
    }
    for (const file of ["web/auth.ts", "web/next.config.mjs", "web/instrumentation.ts", "sandbox/server.py"]) {
      for (const m of readFileSync(join(ROOT, file), "utf8").matchAll(/(?:process\.env\.|["'])([A-Z][A-Z0-9_]{3,})/g)) read.add(m[1]!);
    }
    // The config schema reads the layered environment it is handed (buildConfig in src/config.ts).
    for (const m of readFileSync(join(ROOT, "src", "config.ts"), "utf8").matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)) read.add(m[1]!);
    // Auth.js reads its own address itself.
    read.add("AUTH_URL");
    const handed = new Set<string>();
    for (const name of ["api", "web", "sandbox"]) {
      for (const m of service(name).matchAll(/^      - ([A-Z][A-Z0-9_]*)(?:=|$)/gm)) handed.add(m[1]!);
    }
    expect([...handed].filter((name) => !read.has(name)).sort()).toEqual([]);
  });
});

describe("what each service may reach", () => {
  it("the sandbox is on the one network with no route out, and publishes nothing", () => {
    const sandbox = service("sandbox");
    expect(sandbox).toContain("networks: [sandbox]");
    expect(sandbox).not.toMatch(/\n    ports:/);
    expect(sandbox).toContain("read_only: true");
    expect(sandbox).toContain("cap_drop: [ALL]");
    expect(sandbox).toMatch(/file_sets:\/sets:ro/);
    expect(sandbox).toMatch(/:\/registered:ro/);
    expect(compose).toMatch(/\n  sandbox:\n    internal: true\n/);
  });

  it("the database is on a network with no route out, and publishes nothing", () => {
    const postgres = service("postgres");
    expect(postgres).toContain("networks: [data]");
    expect(postgres).not.toMatch(/\n    ports:/);
    expect(compose).toMatch(/\n  data:\n    internal: true\n/);
  });

  it("the API is not given the database superuser's password", () => {
    expect(service("api")).not.toContain("POSTGRES_PASSWORD");
    expect(service("web")).not.toContain("POSTGRES_PASSWORD");
    expect(service("web")).not.toContain("DB_OWNER_PASSWORD");
  });
});

describe("the settings file", () => {
  // .env holds every secret of the deployment. A plain `cp` gives it the
  // umask's mode, readable by every account on the machine (#1155).
  const places = [
    ["deploy/compose.yml", compose],
    ["deploy/env.example", example],
    ["docs/self-hosting.md", readFileSync(join(ROOT, "docs", "self-hosting.md"), "utf8")],
    ["web/app/docs/self-hosting/page.tsx", readFileSync(join(ROOT, "web", "app", "docs", "self-hosting", "page.tsx"), "utf8")],
  ] as const;

  it.each(places)("is made readable by its owner alone in %s", (_name, text) => {
    expect(text).toContain("install -m 600 env.example .env");
    expect(text).not.toMatch(/\bcp\s+env\.example\s+\.env\b/);
  });
});

describe("one kind of deployment", () => {
  it("is members-only, in the API and in the web app as built and as run", () => {
    expect(service("api")).toContain("- READS=members");
    expect(service("web")).toContain("- READS=members");
    expect(service("web")).toMatch(/args:\n\s+READS: members/);
  });

  it("names no kind of organization and has no profile", () => {
    for (const text of [compose, example, readFileSync(join(ROOT, "docs", "self-hosting.md"), "utf8")]) {
      // "profile" is also the name of an OpenID Connect scope, which is not what is meant.
      expect(text.replace(/openid profile email/g, "")).not.toMatch(/\bprofiles?\b|evaluator|enterprise|dogfood/i);
    }
  });
});

describe("the eval session worker", () => {
  /** One service's block of a file that has no `volumes:` section after it. */
  const worker = (text: string) => text.slice(text.indexOf("\n  worker-eval:\n"), text.indexOf("\nnetworks:\n") > 0 ? text.indexOf("\nnetworks:\n") : undefined);

  it("is not in the main Compose file, which mounts no Docker socket", () => {
    expect(compose).not.toContain("worker-eval");
    expect(compose).not.toContain("docker.sock");
  });

  it("is not given the database superuser's password, in either file", () => {
    for (const text of [evalLocal, evalRemote]) expect(worker(text)).not.toContain("POSTGRES_PASSWORD");
  });

  it("on this machine: sessions' network has no route out and a fixed name, and the worker publishes nothing", () => {
    expect(evalLocal).toMatch(/\n  eval:\n    name: minerval_eval\n    internal: true\n/);
    const w = worker(evalLocal);
    expect(w).toContain("networks: !override [data, outside, eval]");
    expect(w).toContain("- EVAL_SESSION_DOCKER_NETWORK=minerval_eval");
    expect(w).toContain("- EVAL_GATEWAY_URL=http://worker-eval:8790");
    expect(w).toContain("ports: !reset []");
    expect(w).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(w).toMatch(/\$\{DOCKER_GID:\?/);
  });

  it("on a machine of their own: no socket, Docker over TLS, and the gateway on a private address the deployment names", () => {
    const w = worker(evalRemote);
    expect(w).not.toContain("docker.sock");
    expect(w).toContain("- DOCKER_TLS_VERIFY=1");
    expect(w).toMatch(/- DOCKER_HOST=tcp:\/\/\$\{EVAL_DOCKER_HOST:\?[^}]*\}:2376/);
    // Published on the address given, never on every address by default.
    expect(w).toMatch(/- "\$\{EVAL_GATEWAY_BIND:\?[^}]*\}:8790:8790"/);
    expect(w).toContain("networks: !override [data, outside]");
    expect(w).toContain("- EVAL_SESSION_DOCKER_NETWORK=minerval_eval");
  });

  it("the session machine's script makes the sessions' network internal and keeps no CA key", () => {
    const script = readFileSync(join(ROOT, "deploy", "eval-sessions", "session-machine.sh"), "utf8");
    expect(script).toContain("docker network create --internal minerval_eval");
    expect(script).toContain("--tlsverify");
    expect(script).toMatch(/rm -f ca-key\.pem/);
  });
});

describe("the experiment session worker", () => {
  const worker = experimentLocal.slice(experimentLocal.indexOf("\n  worker-experiment:\n"), experimentLocal.indexOf("\nnetworks:\n"));

  it("is not in the main Compose file", () => {
    expect(compose).not.toContain("worker-experiment");
  });

  it("is not given the database superuser's password", () => {
    expect(worker).not.toContain("POSTGRES_PASSWORD");
  });

  it("on this machine: sessions' network has no route out and a fixed name, and the worker publishes nothing", () => {
    expect(experimentLocal).toMatch(/\n  experiment:\n    name: minerval_experiment\n    internal: true\n/);
    expect(worker).toContain("networks: !override [data, outside, experiment]");
    expect(worker).toContain("- EXPERIMENT_SESSION_DOCKER_NETWORK=minerval_experiment");
    expect(worker).toContain("- EXPERIMENT_GATEWAY_URL=http://worker-experiment:8791");
    expect(worker).toContain("ports: !reset []");
    expect(worker).toMatch(/\$\{DOCKER_GID:\?/);
  });
});
