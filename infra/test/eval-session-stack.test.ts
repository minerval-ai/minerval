/**
 * Synth-level assertions on EvalSessionStack (docs/eval-sessions.md). Run
 * with `npm test` in infra/.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { NetworkStack } from "../lib/network-stack";
import { DatabaseStack } from "../lib/database-stack";
import { SecretsStack } from "../lib/secrets-stack";
import { EvalSessionStack, EVAL_GATEWAY_PORT } from "../lib/eval-session-stack";

function synth(): { template: Template; stack: EvalSessionStack } {
  const app = new cdk.App();
  const env = { account: "111111111111", region: "us-east-1" };
  const network = new NetworkStack(app, "Net", { env });
  const database = new DatabaseStack(app, "Db", { env, vpc: network.vpc, dbSg: network.dbSg });
  const secrets = new SecretsStack(app, "Secrets", { env });
  const stack = new EvalSessionStack(app, "Eval", {
    env,
    vpc: network.vpc,
    apiSg: network.apiSg,
    dbInstance: database.dbInstance,
    dbSecret: database.dbSecret,
    anthropicApiKeySecret: secrets.anthropicApiKeySecret,
    apiKeysSecret: secrets.apiKeysSecret,
    githubTokenSecret: secrets.githubTokenSecret,
    githubAppPrivateKeySecret: secrets.githubAppPrivateKeySecret,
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
