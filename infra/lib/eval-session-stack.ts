import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as rds from "aws-cdk-lib/aws-rds";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as servicediscovery from "aws-cdk-lib/aws-servicediscovery";
import { Construct } from "constructs";
import { DEPLOYMENT_SETTINGS } from "./deployment-settings";

/**
 * Eval sessions (docs/eval-sessions.md, #1183): the worker that runs them
 * and the task definition each one is started from.
 *
 * - The worker: one Fargate service running `npm run worker:eval`, which
 *   takes `eval_session` rows from the ledger, starts one task per session
 *   with RunTask, and serves the model gateway the sessions call. It has a
 *   private name (eval-gateway.<namespace>) so a session's task reaches the
 *   gateway, and the same secrets as the API: it relays model calls with the
 *   deployment's provider keys and pushes a session's branch with its GitHub
 *   credential.
 * - The session's task definition: the image built from eval-session/, with
 *   room for a checkout, a Postgres and a build. Its task role holds no
 *   permission and it is given no secret: what it is told is the gateway's
 *   address, its session's id and its session's token.
 * - The network (docs/eval-sessions.md, "Its network"). With
 *   `-c evalSessionEgress=allowlist`, the default, a session's task is
 *   placed in the isolated subnets with no public address, and its group
 *   reaches the gateway's port and the VPC endpoints its image and logs
 *   come through, and nothing else: the gateway is its only way out, and
 *   the gateway tunnels only to the hosts on EVAL_SESSION_ALLOWED_HOSTS.
 *   With `-c evalSessionEgress=open` it is placed as before the list
 *   existed: public subnets, a public address and HTTPS to anywhere.
 *
 * Off unless the deploy says otherwise: `cdk deploy -c evalSessions=true`.
 */
export interface EvalSessionStackProps extends cdk.StackProps {
  vpc: ec2.Vpc;
  apiSg: ec2.SecurityGroup;
  dbInstance: rds.DatabaseInstance;
  dbSecret: rds.DatabaseSecret;
  anthropicApiKeySecret: secretsmanager.ISecret;
  // The copy of Minerval a session runs calls the deployment's other
  // providers through the gateway, which relays them with these keys.
  openaiApiKeySecret: secretsmanager.ISecret;
  openrouterApiKeySecret: secretsmanager.ISecret;
  apiKeysSecret: secretsmanager.ISecret;
  githubTokenSecret: secretsmanager.ISecret;
  githubAppPrivateKeySecret: secretsmanager.ISecret;
  // The deployment's outside services the gateway relays to a session's
  // copy of Minerval with the worker's own credentials, so the copy has the
  // tools the deployment's agents have: Elicit, and the Lean checker where
  // the API is given one (its address and token, as the API is).
  elicitApiKeySecret: secretsmanager.ISecret;
  leanChecker?: { url: string; tokenSecret: secretsmanager.ISecret };
  /** "true" to run sessions; anything else keeps the worker idle. */
  enabled?: string;
  /** "allowlist" (the default): sessions reach only the gateway; "open": HTTPS anywhere. */
  egress?: string;
  /**
   * The VPC endpoints a task in the isolated subnets pulls its image and
   * writes its logs through (the Lean checker stack's). Needed for
   * "allowlist".
   */
  endpoints?: { securityGroup: ec2.ISecurityGroup; s3PrefixListId: string };
}

/** The port the gateway listens on (EVAL_GATEWAY_PORT's default). */
export const EVAL_GATEWAY_PORT = 8790;

export class EvalSessionStack extends cdk.Stack {
  public readonly cluster: ecs.Cluster;
  public readonly sessionTaskDefinition: ecs.FargateTaskDefinition;
  public readonly workerService: ecs.FargateService;
  public readonly sessionSg: ec2.SecurityGroup;
  public readonly gatewaySg: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: EvalSessionStackProps) {
    super(scope, id, props);

    this.cluster = new ecs.Cluster(this, "EvalCluster", {
      vpc: props.vpc,
      defaultCloudMapNamespace: { name: "minerval-eval.internal", vpc: props.vpc },
    });

    const egress = props.egress === "open" ? "open" : "allowlist";
    if (egress === "allowlist" && !props.endpoints) {
      throw new Error(
        "Eval sessions held to a list of hosts (evalSessionEgress=allowlist) run in the isolated subnets and " +
          "need the VPC endpoints for their image and logs: pass `endpoints`, or deploy with -c evalSessionEgress=open."
      );
    }

    // ---- the sessions ----
    this.sessionSg = new ec2.SecurityGroup(this, "SessionSg", {
      vpc: props.vpc,
      description:
        egress === "allowlist"
          ? "Eval session tasks: the gateway and the VPC endpoints only"
          : "Eval session tasks: the gateway, the API and HTTPS out",
      allowAllOutbound: false,
    });
    this.gatewaySg = new ec2.SecurityGroup(this, "GatewaySg", {
      vpc: props.vpc,
      description: "The eval session worker's gateway, reached by session tasks",
      allowAllOutbound: true,
    });
    this.gatewaySg.addIngressRule(this.sessionSg, ec2.Port.tcp(EVAL_GATEWAY_PORT), "sessions call the gateway");
    this.sessionSg.addEgressRule(this.gatewaySg, ec2.Port.tcp(EVAL_GATEWAY_PORT), "the model gateway");
    if (egress === "allowlist") {
      // No rule to any CIDR: the gateway is the only way out, and
      // infra/test asserts the absence.
      this.sessionSg.addEgressRule(props.endpoints!.securityGroup, ec2.Port.tcp(443), "ECR and Logs endpoints");
      this.sessionSg.addEgressRule(ec2.Peer.prefixList(props.endpoints!.s3PrefixListId), ec2.Port.tcp(443), "S3 gateway endpoint (image layers)");
    } else {
      this.sessionSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "package registries and the API (HTTPS)");
      this.sessionSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.udp(53), "DNS");
    }

    const sessionTask = new ecs.FargateTaskDefinition(this, "SessionTaskDef", {
      cpu: 2048,
      memoryLimitMiB: 8192,
      ephemeralStorageGiB: 60,
    });
    this.sessionTaskDefinition = sessionTask;
    sessionTask.addContainer("session", {
      containerName: "session",
      image: ecs.ContainerImage.fromAsset("../eval-session", { platform: cdk.aws_ecr_assets.Platform.LINUX_AMD64 }),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "minerval-eval-session" }),
    });

    // ---- the worker and its gateway ----
    const workerTask = new ecs.FargateTaskDefinition(this, "WorkerTaskDef", { cpu: 1024, memoryLimitMiB: 2048 });
    props.dbSecret.grantRead(workerTask.taskRole);
    props.anthropicApiKeySecret.grantRead(workerTask.taskRole);
    props.openaiApiKeySecret.grantRead(workerTask.taskRole);
    props.openrouterApiKeySecret.grantRead(workerTask.taskRole);
    props.apiKeysSecret.grantRead(workerTask.taskRole);
    props.githubTokenSecret.grantRead(workerTask.taskRole);
    props.githubAppPrivateKeySecret.grantRead(workerTask.taskRole);
    props.elicitApiKeySecret.grantRead(workerTask.taskRole);
    props.leanChecker?.tokenSecret.grantRead(workerTask.taskRole);
    // Start, watch and stop session tasks, and hand them their roles.
    workerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["ecs:RunTask"],
        resources: [sessionTask.taskDefinitionArn.replace(/:\d+$/, ":*"), sessionTask.taskDefinitionArn],
      })
    );
    workerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["ecs:DescribeTasks", "ecs:StopTask"],
        resources: ["*"],
        conditions: { ArnEquals: { "ecs:cluster": this.cluster.clusterArn } },
      })
    );
    workerTask.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["iam:PassRole"],
        resources: [sessionTask.taskRole.roleArn, sessionTask.obtainExecutionRole().roleArn],
      })
    );

    const sessionSubnets = props.vpc.selectSubnets({
      subnetType: egress === "allowlist" ? ec2.SubnetType.PRIVATE_ISOLATED : ec2.SubnetType.PUBLIC,
    }).subnetIds;
    workerTask.addContainer("worker", {
      image: ecs.ContainerImage.fromAsset("..", {
        platform: cdk.aws_ecr_assets.Platform.LINUX_AMD64,
        buildArgs: { MINERVAL_COMMIT: process.env.GITHUB_SHA ?? "" },
      }),
      command: ["npm", "run", "worker:eval"],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "minerval-eval-worker" }),
      portMappings: [{ containerPort: EVAL_GATEWAY_PORT }],
      environment: {
        ENVIRONMENT: "production",
        ...DEPLOYMENT_SETTINGS,
        DB_HOST: props.dbInstance.dbInstanceEndpointAddress,
        DB_PORT: props.dbInstance.dbInstanceEndpointPort,
        DB_NAME: "episteme",
        EVAL_SESSIONS_ENABLED: props.enabled ?? "false",
        EVAL_SESSION_LAUNCHER: "ecs",
        EVAL_GATEWAY_PORT: String(EVAL_GATEWAY_PORT),
        EVAL_GATEWAY_URL: `http://eval-gateway.minerval-eval.internal:${EVAL_GATEWAY_PORT}`,
        EVAL_SESSION_ECS_CLUSTER: this.cluster.clusterName,
        EVAL_SESSION_ECS_TASK_DEFINITION: sessionTask.taskDefinitionArn,
        EVAL_SESSION_ECS_SUBNETS: sessionSubnets.join(","),
        EVAL_SESSION_ECS_SECURITY_GROUPS: this.sessionSg.securityGroupId,
        // Held to the list, a session has no public address and its only
        // way out is the gateway. Open, the VPC has no NAT, so a session
        // reaches the registries through the internet gateway.
        EVAL_SESSION_ECS_PUBLIC_IP: egress === "allowlist" ? "false" : "true",
        EVAL_SESSION_EGRESS: egress,
        // The checker's private address. The worker reaches it as the API
        // does: its service is in the API's group, which is the one the
        // checker's group admits (lean-checker-stack.ts).
        ...(props.leanChecker ? { LEAN_CHECKER_URL: props.leanChecker.url } : {}),
      },
      // The API's secrets the worker needs: the database, the provider keys
      // the gateway relays with (whether it holds the OpenAI and OpenRouter
      // keys is also what the session is told it may call), the service
      // keys, the GitHub credentials it pushes a session's branch with, and
      // the outside services' credentials (Elicit, the Lean checker): the
      // gateway relays those services to a session's copy of Minerval, so
      // the copy has the same tools the deployment's agents do.
      // The API's others are left out, since nothing the worker runs reads
      // them and a session's calls never reach them: the read-only SQL
      // logins, the operator key (moves money), Stripe's keys, Common
      // Notes' notewriter key and the mirror feed's signing key.
      // infra/test/deployment-settings.test.ts lists them.
      secrets: {
        DB_USERNAME: ecs.Secret.fromSecretsManager(props.dbSecret, "username"),
        DB_PASSWORD: ecs.Secret.fromSecretsManager(props.dbSecret, "password"),
        ANTHROPIC_API_KEY: ecs.Secret.fromSecretsManager(props.anthropicApiKeySecret),
        OPENAI_API_KEY: ecs.Secret.fromSecretsManager(props.openaiApiKeySecret),
        OPENROUTER_API_KEY: ecs.Secret.fromSecretsManager(props.openrouterApiKeySecret),
        API_KEYS: ecs.Secret.fromSecretsManager(props.apiKeysSecret),
        GITHUB_TOKEN: ecs.Secret.fromSecretsManager(props.githubTokenSecret),
        GITHUB_APP_PRIVATE_KEY: ecs.Secret.fromSecretsManager(props.githubAppPrivateKeySecret),
        ELICIT_API_KEY: ecs.Secret.fromSecretsManager(props.elicitApiKeySecret),
        ...(props.leanChecker ? { LEAN_CHECKER_TOKEN: ecs.Secret.fromSecretsManager(props.leanChecker.tokenSecret) } : {}),
      },
    });

    this.workerService = new ecs.FargateService(this, "WorkerService", {
      cluster: this.cluster,
      taskDefinition: workerTask,
      desiredCount: 1,
      assignPublicIp: true,
      securityGroups: [props.apiSg, this.gatewaySg],
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      cloudMapOptions: { name: "eval-gateway", dnsRecordType: servicediscovery.DnsRecordType.A },
      // A deploy replaces the one task; the sessions it was serving are
      // closed as orphaned by the next one, their spend already metered.
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
    });

    new cdk.CfnOutput(this, "EvalWorkerServiceName", { value: this.workerService.serviceName });
    new cdk.CfnOutput(this, "EvalSessionTaskDefinition", { value: sessionTask.taskDefinitionArn });
  }
}
