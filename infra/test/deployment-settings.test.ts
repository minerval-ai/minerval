/**
 * The eval session worker is given the deployment's settings as the API is
 * (lib/deployment-settings.ts). The worker tells a session's copy of
 * Minerval the settings it runs with, models first, so a setting the API has
 * and the worker lacks is a session told the code's default instead of what
 * production runs. Synths both stacks as bin/app.ts wires them and compares
 * the two containers. Run with `npm test` in infra/.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { NetworkStack } from "../lib/network-stack";
import { DatabaseStack } from "../lib/database-stack";
import { QueueStack } from "../lib/queue-stack";
import { SecretsStack } from "../lib/secrets-stack";
import { LeanCheckerStack } from "../lib/lean-checker-stack";
import { ApiStack } from "../lib/api-stack";
import { EvalSessionStack } from "../lib/eval-session-stack";
import { DEPLOYMENT_SETTINGS } from "../lib/deployment-settings";

/**
 * What the API's environment has and the worker's need not: facts about the
 * API task's own machine and the services only it reaches, none of them a
 * setting a session's copy of Minerval should run with.
 */
const API_ONLY_ENVIRONMENT: Record<string, string> = {
  PORT: "the API's listener",
  HOST: "the API's listener",
  SQL_DB_HOST: "the read replica the API's read-only SQL runs on",
  SQL_DB_PORT: "the read replica the API's read-only SQL runs on",
  SQS_URL_EXTRACTION_QUEUE: "the ingestion queue the API drains; the worker drains none",
  SQS_CLAIM_PIPELINE_QUEUE: "the ingestion queue the API drains; the worker drains none",
  LEAN_CHECKER_COLD_CLUSTER_ARN: "reserved for the API's own cold-lane launches",
  LEAN_CHECKER_COLD_TASK_DEFINITION_ARN: "reserved for the API's own cold-lane launches",
  LEAN_CHECKER_COLD_SUBNET_IDS: "reserved for the API's own cold-lane launches",
  LEAN_CHECKER_COLD_SECURITY_GROUP_ID: "reserved for the API's own cold-lane launches",
  MIRROR_PUBLISH:
    "the public graph's mirror feed: on, a process refuses to start without the signing key, which only the API and its publisher hold; a session's copy publishes no feed",
  MIRROR_PUBLISHER_WORKER: "which process cuts the mirror feed's batches",
};

/**
 * The API's secrets the worker is not given (eval-session-stack.ts says
 * why): nothing the worker runs reads them, and a session's calls never
 * reach them. The outside services' credentials (Elicit, Pangram where the
 * API has it, the Lean checker) are not among them: the gateway relays
 * those services to a session's copy of Minerval, so the copy has the same
 * tools the deployment's agents do.
 */
const API_ONLY_SECRETS: Record<string, string> = {
  SQL_AGENT_DB_USERNAME: "the read-only SQL login, on the replica",
  SQL_AGENT_DB_PASSWORD: "the read-only SQL login, on the replica",
  SQL_CALLER_DB_USERNAME: "the read-only SQL login, on the replica",
  SQL_CALLER_DB_PASSWORD: "the read-only SQL login, on the replica",
  MINERVAL_OPERATOR_KEY: "the operator key, which moves money",
  STRIPE_SECRET_KEY: "payments",
  STRIPE_WEBHOOK_SECRET: "payments",
  COMMON_NOTES_NOTEWRITER_KEY: "writing notes to Common Notes",
  MIRROR_SIGNING_KEY: "the mirror feed's signing key",
};

interface Container {
  Name: string;
  Command?: string[];
  Environment?: { Name: string; Value: unknown }[];
  Secrets?: { Name: string }[];
}

function container(template: Template, match: (c: Container) => boolean): Container {
  for (const def of Object.values(template.findResources("AWS::ECS::TaskDefinition"))) {
    for (const c of def.Properties.ContainerDefinitions as Container[]) if (match(c)) return c;
  }
  throw new Error("no such container");
}

function synth(): { api: Container; worker: Container } {
  const app = new cdk.App();
  const env = { account: "111111111111", region: "us-east-1" };
  const network = new NetworkStack(app, "Net", { env });
  const database = new DatabaseStack(app, "Db", { env, vpc: network.vpc, dbSg: network.dbSg });
  const queues = new QueueStack(app, "Queues", { env });
  const secrets = new SecretsStack(app, "Secrets", { env });
  const leanChecker = new LeanCheckerStack(app, "Checker", {
    env,
    vpc: network.vpc,
    apiSg: network.apiSg,
    albSg: network.albSg,
    imageDigest: "sha256:deadbeef",
  });
  const api = new ApiStack(app, "Api", {
    env,
    vpc: network.vpc,
    albSg: network.albSg,
    apiSg: network.apiSg,
    dbInstance: database.dbInstance,
    dbSecret: database.dbSecret,
    dbReadReplica: database.readReplica,
    sqlAgentSecret: database.sqlAgentSecret,
    sqlCallerSecret: database.sqlCallerSecret,
    urlExtractionQueue: queues.urlExtractionQueue,
    claimPipelineQueue: queues.claimPipelineQueue,
    openaiApiKeySecret: secrets.openaiApiKeySecret,
    openrouterApiKeySecret: secrets.openrouterApiKeySecret,
    anthropicApiKeySecret: secrets.anthropicApiKeySecret,
    apiKeysSecret: secrets.apiKeysSecret,
    elicitApiKeySecret: secrets.elicitApiKeySecret,
    commonNotesNotewriterKeySecret: secrets.commonNotesNotewriterKeySecret,
    stripeSecretKeySecret: secrets.stripeSecretKeySecret,
    stripeWebhookSecretSecret: secrets.stripeWebhookSecretSecret,
    githubTokenSecret: secrets.githubTokenSecret,
    githubAppPrivateKeySecret: secrets.githubAppPrivateKeySecret,
    operatorKeySecret: secrets.operatorKeySecret,
    leanChecker: {
      url: leanChecker.serviceUrl,
      tokenSecret: leanChecker.tokenSecret,
      cluster: leanChecker.cluster,
      coldTaskDefinition: leanChecker.coldTaskDefinition,
      securityGroup: leanChecker.checkerSg,
      subnetIds: leanChecker.coldSubnetIds,
    },
    // As infra/cdk.json has it, so the mirror's variables are present.
    mirrorPublish: true,
  });
  const evalSessions = new EvalSessionStack(app, "Eval", {
    env,
    vpc: network.vpc,
    apiSg: network.apiSg,
    dbInstance: database.dbInstance,
    dbSecret: database.dbSecret,
    anthropicApiKeySecret: secrets.anthropicApiKeySecret,
    openaiApiKeySecret: secrets.openaiApiKeySecret,
    openrouterApiKeySecret: secrets.openrouterApiKeySecret,
    apiKeysSecret: secrets.apiKeysSecret,
    githubTokenSecret: secrets.githubTokenSecret,
    githubAppPrivateKeySecret: secrets.githubAppPrivateKeySecret,
    elicitApiKeySecret: secrets.elicitApiKeySecret,
    leanChecker: { url: leanChecker.serviceUrl, tokenSecret: leanChecker.tokenSecret },
    endpoints: { securityGroup: leanChecker.endpointSg, s3PrefixListId: leanChecker.s3PrefixListId },
  });
  return {
    api: container(Template.fromStack(api), (c) => c.Name === "api"),
    worker: container(Template.fromStack(evalSessions), (c) => (c.Command ?? []).includes("worker:eval")),
    workerReachesChecker: evalSessions.workerService.connections.securityGroups.includes(network.apiSg),
  };
}

const { api, worker, workerReachesChecker } = synth();
const environment = (c: Container) => new Map((c.Environment ?? []).map((e) => [e.Name, JSON.stringify(e.Value)]));
const secretNames = (c: Container) => new Set((c.Secrets ?? []).map((s) => s.Name));

test("the eval worker has every setting the API has, with the same value, but for the listed exceptions", () => {
  const apiEnv = environment(api);
  const workerEnv = environment(worker);
  const missing: string[] = [];
  for (const [name, value] of apiEnv) {
    if (name in API_ONLY_ENVIRONMENT) continue;
    if (workerEnv.get(name) !== value) missing.push(`${name}: the API has ${value}, the worker ${workerEnv.get(name) ?? "nothing"}`);
  }
  assert.deepEqual(missing, [], "give the worker the API's setting, or list it in API_ONLY_ENVIRONMENT with the reason");
});

test("the eval worker holds every secret the API holds but for the listed exceptions", () => {
  const workerSecrets = secretNames(worker);
  const missing = [...secretNames(api)].filter((name) => !(name in API_ONLY_SECRETS) && !workerSecrets.has(name));
  assert.deepEqual(missing, [], "give the worker the API's secret, or list it in API_ONLY_SECRETS with the reason");
});

test("every exception names something the API has, and the worker is not given it", () => {
  const apiEnv = environment(api);
  const workerEnv = environment(worker);
  for (const name of Object.keys(API_ONLY_ENVIRONMENT)) {
    assert.ok(apiEnv.has(name), `${name} is listed as the API's alone, and the API no longer has it: drop it from the list`);
    assert.ok(!workerEnv.has(name), `${name} is listed as the API's alone, and the worker has it: drop it from the list`);
  }
  const apiSecrets = secretNames(api);
  const workerSecrets = secretNames(worker);
  for (const name of Object.keys(API_ONLY_SECRETS)) {
    assert.ok(apiSecrets.has(name), `${name} is listed as the API's alone, and the API no longer holds it: drop it from the list`);
    assert.ok(!workerSecrets.has(name), `${name} is listed as the API's alone, and the worker holds it: drop it from the list`);
  }
});

test("the eval worker reaches the Lean checker as the API does, through the group the checker admits", () => {
  // The gateway relays the checker to a session's copy of Minerval; the
  // checker's group admits the API's group (lean-checker-stack.ts).
  assert.ok(workerReachesChecker, "the worker's service is in the API's security group");
});

test("the deployment's settings are none of the exceptions, and the API has every one", () => {
  const apiEnv = environment(api);
  for (const [name, value] of Object.entries(DEPLOYMENT_SETTINGS)) {
    assert.ok(!(name in API_ONLY_ENVIRONMENT), `${name} is a deployment setting, so every process is given it`);
    assert.equal(apiEnv.get(name), JSON.stringify(value), `the API is given ${name}`);
  }
});
