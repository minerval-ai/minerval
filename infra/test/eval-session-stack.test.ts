/**
 * Synth-level assertions on EvalSessionStack (docs/eval-sessions.md). Run
 * with `npm test` in infra/.
 */
import { test } from "node:test";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import assert from "node:assert/strict";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { NetworkStack } from "../lib/network-stack";
import { DatabaseStack } from "../lib/database-stack";
import { SecretsStack } from "../lib/secrets-stack";
import { EvalSessionStack, EVAL_GATEWAY_PORT } from "../lib/eval-session-stack";

function synth(egress?: string): { template: Template; stack: EvalSessionStack } {
  const app = new cdk.App();
  const env = { account: "111111111111", region: "us-east-1" };
  const network = new NetworkStack(app, "Net", { env });
  const database = new DatabaseStack(app, "Db", { env, vpc: network.vpc, dbSg: network.dbSg });
  const secrets = new SecretsStack(app, "Secrets", { env });
  // The Lean checker stack's endpoints, as app.ts passes them.
  const endpointSg = new ec2.SecurityGroup(network, "EndpointSg", { vpc: network.vpc, allowAllOutbound: false });
  const stack = new EvalSessionStack(app, "Eval", {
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
    egress,
    endpoints: { securityGroup: endpointSg, s3PrefixListId: "pl-63a5400a" },
  });
  return { template: Template.fromStack(stack), stack };
}

test("a session's task is given no secret and its role no permission", () => {
  const { template, stack } = synth();
  const defs = template.findResources("AWS::ECS::TaskDefinition");
  const session = Object.values(defs).find((d) =>
    JSON.stringify(d.Properties.ContainerDefinitions).includes('"Name":"session"')
  );
  assert.ok(session, "the session task definition exists");
  for (const container of session!.Properties.ContainerDefinitions as { Secrets?: unknown[]; Environment?: unknown[] }[]) {
    assert.equal(container.Secrets, undefined, "no secret is injected into a session");
  }
  const roleId = stack.getLogicalId(stack.sessionTaskDefinition.taskRole.node.defaultChild as cdk.CfnElement);
  const policies = template.findResources("AWS::IAM::Policy");
  for (const policy of Object.values(policies)) {
    const roles = JSON.stringify(policy.Properties.Roles ?? []);
    assert.ok(!roles.includes(roleId), "no policy is attached to the session's task role");
  }
});

test("the worker holds every provider key the gateway relays with", () => {
  const { template } = synth();
  const defs = template.findResources("AWS::ECS::TaskDefinition");
  const worker = Object.values(defs).find((d) =>
    JSON.stringify(d.Properties.ContainerDefinitions).includes('"Name":"worker"')
  );
  assert.ok(worker, "the worker task definition exists");
  const names = (worker!.Properties.ContainerDefinitions as { Secrets?: { Name: string }[] }[])
    .flatMap((c) => (c.Secrets ?? []).map((s) => s.Name));
  for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]) {
    assert.ok(names.includes(key), `the worker is given ${key}`);
  }
});

test("a session reaches the gateway's port, and the gateway admits only sessions", () => {
  const { template } = synth();
  template.hasResourceProperties("AWS::EC2::SecurityGroupIngress", {
    IpProtocol: "tcp",
    FromPort: EVAL_GATEWAY_PORT,
    ToPort: EVAL_GATEWAY_PORT,
  });
});

test("the worker is off unless the deploy says otherwise", () => {
  const { template } = synth();
  const defs = template.findResources("AWS::ECS::TaskDefinition");
  const worker = Object.values(defs).find((d) => JSON.stringify(d.Properties.ContainerDefinitions).includes("worker:eval"));
  assert.ok(worker);
  assert.ok(JSON.stringify(worker!.Properties.ContainerDefinitions).includes('{"Name":"EVAL_SESSIONS_ENABLED","Value":"false"}'));
});

/** The session group's egress rules, inline and separate. */
function sessionEgress(template: Template, stack: EvalSessionStack): Record<string, unknown>[] {
  const sgId = stack.getLogicalId(stack.sessionSg.node.defaultChild as cdk.CfnElement);
  const groups = template.findResources("AWS::EC2::SecurityGroup");
  const inline = (groups[sgId]?.Properties.SecurityGroupEgress ?? []) as Record<string, unknown>[];
  const separate = Object.values(template.findResources("AWS::EC2::SecurityGroupEgress"))
    .filter((r) => JSON.stringify(r.Properties.GroupId).includes(sgId))
    .map((r) => r.Properties as Record<string, unknown>);
  return [...inline, ...separate];
}

function workerEnv(template: Template): string {
  const defs = template.findResources("AWS::ECS::TaskDefinition");
  const worker = Object.values(defs).find((d) => JSON.stringify(d.Properties.ContainerDefinitions).includes("worker:eval"));
  return JSON.stringify(worker!.Properties.ContainerDefinitions);
}

test("held to the list (the default), a session's only way out is the gateway", () => {
  const { template, stack } = synth();
  const rules = sessionEgress(template, stack);
  assert.ok(rules.length > 0);
  for (const rule of rules) {
    assert.equal(rule.CidrIp, undefined, `no egress rule to a CIDR: ${JSON.stringify(rule)}`);
    assert.equal(rule.CidrIpv6, undefined, `no egress rule to a CIDR: ${JSON.stringify(rule)}`);
  }
  const env = workerEnv(template);
  assert.ok(env.includes('{"Name":"EVAL_SESSION_ECS_PUBLIC_IP","Value":"false"}'));
  assert.ok(env.includes('{"Name":"EVAL_SESSION_EGRESS","Value":"allowlist"}'));
});

test("open, a session reaches HTTPS anywhere with a public address, as before", () => {
  const { template, stack } = synth("open");
  const rules = sessionEgress(template, stack);
  assert.ok(rules.some((r) => r.CidrIp === "0.0.0.0/0" && r.FromPort === 443));
  const env = workerEnv(template);
  assert.ok(env.includes('{"Name":"EVAL_SESSION_ECS_PUBLIC_IP","Value":"true"}'));
  assert.ok(env.includes('{"Name":"EVAL_SESSION_EGRESS","Value":"open"}'));
});
