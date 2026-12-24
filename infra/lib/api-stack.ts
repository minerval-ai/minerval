import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as iam from "aws-cdk-lib/aws-iam";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";
import { DEPLOYMENT_SETTINGS } from "./deployment-settings";

/**
 * What the API needs to talk to the Lean checker (docs/mathematics.md 5.3):
 * the warm lane's private URL and bearer token, and enough to launch and
 * poll cold-lane tasks with RunTask. All optional: without it the API
 * deploys with no LEAN_CHECKER_URL and the Steward's lean_* tools stay off.
 */
export interface LeanCheckerWiring {
  url: string;
  tokenSecret: secretsmanager.ISecret;
  cluster: ecs.ICluster;
  coldTaskDefinition: ecs.FargateTaskDefinition;
  securityGroup: ec2.ISecurityGroup;
  subnetIds: string[];
}

export interface ApiStackProps extends cdk.StackProps {
  vpc: ec2.Vpc;
  albSg: ec2.SecurityGroup;
  apiSg: ec2.SecurityGroup;
  dbInstance: rds.DatabaseInstance;
  dbSecret: rds.DatabaseSecret;
  /** Where read-only SQL runs (sql-service.ts), and the two login roles it runs as. */
  dbReadReplica: rds.DatabaseInstanceReadReplica;
  sqlAgentSecret: rds.DatabaseSecret;
  sqlCallerSecret: rds.DatabaseSecret;
  urlExtractionQueue: sqs.Queue;
  claimPipelineQueue: sqs.Queue;
  openaiApiKeySecret: secretsmanager.Secret;
  openrouterApiKeySecret: secretsmanager.Secret;
  anthropicApiKeySecret: secretsmanager.Secret;
  apiKeysSecret: secretsmanager.Secret;
  elicitApiKeySecret: secretsmanager.Secret;
  commonNotesNotewriterKeySecret: secretsmanager.ISecret;
  stripeSecretKeySecret: secretsmanager.Secret;
  stripeWebhookSecretSecret: secretsmanager.Secret;
  githubTokenSecret: secretsmanager.Secret;
  githubAppPrivateKeySecret: secretsmanager.ISecret;
  operatorKeySecret: secretsmanager.ISecret;
  leanChecker?: LeanCheckerWiring;
  /**
   * Publish the mirror feed (docs/mirror.md): signed batches of every public
   * row, which a private deployment applies to hold a copy of the public
   * graph. Off unless the context flag is "true" (cdk.json); on, the API
   * reads the signing key from episteme/mirror-signing-key, which the
   * operator creates by hand first (docs/infrastructure.md, "The mirror
   * feed"), since the API refuses to start with the feed on and no key.
   */
  mirrorPublish?: boolean;
}

/**
 * API tasks always running. Two, so that one busy task does not take the
 * site down: scaling out on CPU takes about five minutes, longer than most
 * bursts last.
 */
const API_MIN_TASKS = 2;

export class ApiStack extends cdk.Stack {
  public readonly albDnsName: string;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const cluster = new ecs.Cluster(this, "EpistemeCluster", {
      vpc: props.vpc,
      // containerInsightsV2 is supported at runtime but types lag behind
      containerInsightsV2: ecs.ContainerInsights.ENHANCED,
    } as ecs.ClusterProps);

    // One CPU, because each task answers requests and works the agent queues
    // in one Node process (src/index.ts, startWork): at half a CPU a burst
    // held it at 100% and requests waited minutes (2026-12-23 and -24).
    const taskDef = new ecs.FargateTaskDefinition(this, "ApiTaskDef", {
      cpu: 1024,
      memoryLimitMiB: 2048,
    });

    // IAM permissions
    props.urlExtractionQueue.grantSendMessages(taskDef.taskRole);
    props.urlExtractionQueue.grantConsumeMessages(taskDef.taskRole);
    props.claimPipelineQueue.grantSendMessages(taskDef.taskRole);
    props.claimPipelineQueue.grantConsumeMessages(taskDef.taskRole);
    props.dbSecret.grantRead(taskDef.taskRole);
    props.sqlAgentSecret.grantRead(taskDef.taskRole);
    props.sqlCallerSecret.grantRead(taskDef.taskRole);
    props.openaiApiKeySecret.grantRead(taskDef.taskRole);
    props.openrouterApiKeySecret.grantRead(taskDef.taskRole);
    props.anthropicApiKeySecret.grantRead(taskDef.taskRole);
    props.apiKeysSecret.grantRead(taskDef.taskRole);
    props.elicitApiKeySecret.grantRead(taskDef.taskRole);
    props.commonNotesNotewriterKeySecret.grantRead(taskDef.taskRole);
    props.stripeSecretKeySecret.grantRead(taskDef.taskRole);
    props.githubTokenSecret.grantRead(taskDef.taskRole);
    props.githubAppPrivateKeySecret.grantRead(taskDef.taskRole);
    props.operatorKeySecret.grantRead(taskDef.taskRole);
    props.stripeWebhookSecretSecret.grantRead(taskDef.taskRole);
    // Imported, not created, like the operator key: its value is an Ed25519
    // private key the operator makes with `npx tsx scripts/mirror.ts keygen`,
    // and it never passes through CloudFormation.
    const mirrorSigningKeySecret = props.mirrorPublish
      ? secretsmanager.Secret.fromSecretNameV2(this, "MirrorSigningKeySecret", "episteme/mirror-signing-key")
      : undefined;
    mirrorSigningKeySecret?.grantRead(taskDef.taskRole);

    // Lean checker (docs/mathematics.md 5.3): the API reaches the checker's
    // service over private DNS, and the checker's own queue runs the cold
    // lane today; prize checks are submitted to POST /v1/check and polled.
    // The LEAN_CHECKER_COLD_* variables and the RunTask grant are RESERVED
    // for a future path in which the API launches one cold-lane Fargate
    // task per prize check itself: nothing in src/ reads them yet. RunTask
    // needs the task definition, the cluster, and PassRole on the task's two
    // roles; DescribeTasks and StopTask cover polling for the task's private
    // address and cancelling a runaway. The checker never calls back.
    const leanCheckerEnvironment: Record<string, string> = {};
    if (props.leanChecker) {
      const lc = props.leanChecker;
      lc.tokenSecret.grantRead(taskDef.taskRole);
      Object.assign(leanCheckerEnvironment, {
        LEAN_CHECKER_URL: lc.url,
        // Reserved for the RunTask path above; unread by src/ today.
        LEAN_CHECKER_COLD_CLUSTER_ARN: lc.cluster.clusterArn,
        LEAN_CHECKER_COLD_TASK_DEFINITION_ARN: lc.coldTaskDefinition.taskDefinitionArn,
        LEAN_CHECKER_COLD_SUBNET_IDS: lc.subnetIds.join(","),
        LEAN_CHECKER_COLD_SECURITY_GROUP_ID: lc.securityGroup.securityGroupId,
      });
      taskDef.taskRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["ecs:RunTask"],
          resources: [lc.coldTaskDefinition.taskDefinitionArn],
          conditions: { ArnEquals: { "ecs:cluster": lc.cluster.clusterArn } },
        })
      );
      taskDef.taskRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["ecs:DescribeTasks", "ecs:StopTask"],
          resources: ["*"],
          conditions: { ArnEquals: { "ecs:cluster": lc.cluster.clusterArn } },
        })
      );
      taskDef.taskRole.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["iam:PassRole"],
          resources: [
            lc.coldTaskDefinition.taskRole.roleArn,
            lc.coldTaskDefinition.obtainExecutionRole().roleArn,
          ],
          conditions: { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } },
        })
      );
    }

    const image = ecs.ContainerImage.fromAsset("..", {
      platform: cdk.aws_ecr_assets.Platform.LINUX_AMD64,
      // The deployed commit, stamped on agent runs and setup parts.
      buildArgs: { MINERVAL_COMMIT: process.env.GITHUB_SHA ?? "" },
    });

    // What the API process is configured with: the deployment's settings,
    // shared with every process that runs for it (deployment-settings.ts),
    // and the facts of this task's machine. The mirror publisher worker
    // below starts from the same environment, so that loadConfig() sees the
    // same deployment (it refuses production without every model named).
    const environment: Record<string, string> = {
      ENVIRONMENT: "production",
      ...DEPLOYMENT_SETTINGS,
      PORT: "3000",
      HOST: "0.0.0.0",
      DB_HOST: props.dbInstance.dbInstanceEndpointAddress,
      DB_PORT: props.dbInstance.dbInstanceEndpointPort,
      DB_NAME: "episteme",
      // Read-only SQL over the public views runs on the replica, never
      // the primary (src/services/sql-service.ts).
      SQL_DB_HOST: props.dbReadReplica.dbInstanceEndpointAddress,
      SQL_DB_PORT: props.dbReadReplica.dbInstanceEndpointPort,
      // Only the ingestion queues use SQS. The Steward is a DB-backed,
      // importance-prioritized drain (claims.steward_state) run in-process by
      // the local runner, so it needs no queue here — and the Curator + other
      // in-memory queues are now drained in prod too (see index.ts).
      SQS_URL_EXTRACTION_QUEUE: props.urlExtractionQueue.queueUrl,
      SQS_CLAIM_PIPELINE_QUEUE: props.claimPipelineQueue.queueUrl,
      ...leanCheckerEnvironment,
    };

    const secrets: Record<string, ecs.Secret> = {
      DB_USERNAME: ecs.Secret.fromSecretsManager(props.dbSecret, "username"),
      DB_PASSWORD: ecs.Secret.fromSecretsManager(props.dbSecret, "password"),
      SQL_AGENT_DB_USERNAME: ecs.Secret.fromSecretsManager(props.sqlAgentSecret, "username"),
      SQL_AGENT_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.sqlAgentSecret, "password"),
      SQL_CALLER_DB_USERNAME: ecs.Secret.fromSecretsManager(props.sqlCallerSecret, "username"),
      SQL_CALLER_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.sqlCallerSecret, "password"),
      OPENAI_API_KEY: ecs.Secret.fromSecretsManager(
        props.openaiApiKeySecret
      ),
      // OpenRouter (#257): holds a placeholder until manually populated;
      // inert unless an agent's *_MODEL is pointed at a vendor/model ID.
      OPENROUTER_API_KEY: ecs.Secret.fromSecretsManager(
        props.openrouterApiKeySecret
      ),
      // Operator/service keys (#70) — the API fails closed in production
      // without them. The web frontend's MINERVAL_API_KEY must be one of
      // these entries.
      API_KEYS: ecs.Secret.fromSecretsManager(props.apiKeysSecret),
      // The operator key (#529): without it every operator route is
      // closed. Its own secret, never part of API_KEYS, because the
      // service key acts for any user and so cannot move money.
      MINERVAL_OPERATOR_KEY: ecs.Secret.fromSecretsManager(
        props.operatorKeySecret
      ),
      ANTHROPIC_API_KEY: ecs.Secret.fromSecretsManager(
        props.anthropicApiKeySecret
      ),
      // Elicit connector (#299): opt-in; an invalid/placeholder key
      // degrades to the tools being omitted from Steward runs.
      ELICIT_API_KEY: ecs.Secret.fromSecretsManager(
        props.elicitApiKeySecret
      ),
      // Common Notes' notewriter key (docs/common-notes.md), imported by
      // name from Secrets Manager.
      COMMON_NOTES_NOTEWRITER_KEY: ecs.Secret.fromSecretsManager(
        props.commonNotesNotewriterKeySecret
      ),
      // Stripe (#309): placeholder values keep payments disabled (the
      // provider only activates on a real "sk_…" key).
      STRIPE_SECRET_KEY: ecs.Secret.fromSecretsManager(
        props.stripeSecretKeySecret
      ),
      GITHUB_TOKEN: ecs.Secret.fromSecretsManager(props.githubTokenSecret),
      // The minerval-agents GitHub App's key; its ids are settings
      // (deployment-settings.ts).
      GITHUB_APP_PRIVATE_KEY: ecs.Secret.fromSecretsManager(
        props.githubAppPrivateKeySecret
      ),
      STRIPE_WEBHOOK_SECRET: ecs.Secret.fromSecretsManager(
        props.stripeWebhookSecretSecret
      ),
      // Lean checker bearer token (docs/mathematics.md 5.3), generated in
      // LeanCheckerStack and shared with the checker tasks.
      ...(props.leanChecker
        ? { LEAN_CHECKER_TOKEN: ecs.Secret.fromSecretsManager(props.leanChecker.tokenSecret) }
        : {}),
      ...(mirrorSigningKeySecret
        ? { MIRROR_SIGNING_KEY: ecs.Secret.fromSecretsManager(mirrorSigningKeySecret) }
        : {}),
    };

    // The mirror feed (docs/mirror.md). The API serves /mirror/feed and
    // never cuts: a snapshot cut holds the batch it is building and the one
    // before it, and at 24 MB batches it peaked at 972 MB on its own, which a
    // 1 GB API task already serving requests could not hold (it was killed
    // for memory on every start). Cuts run in their own service below.
    const mirrorEnvironment: Record<string, string> = mirrorSigningKeySecret
      ? { MIRROR_PUBLISH: "true", MIRROR_PUBLISHER_WORKER: "true" }
      : {};

    const container = taskDef.addContainer("api", {
      image,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: "episteme-api" }),
      environment: { ...environment, ...mirrorEnvironment },
      secrets,

    });

    container.addPortMappings({ containerPort: 3000 });

    const service = new ecs.FargateService(this, "ApiService", {
      cluster,
      taskDefinition: taskDef,
      // Each deploy sets the count back to this, so it matches minCapacity.
      desiredCount: API_MIN_TASKS,
      // A deploy starts the new tasks before it stops the old ones.
      minHealthyPercent: 100,
      assignPublicIp: true,
      securityGroups: [props.apiSg],
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    // The mirror feed's publisher (docs/mirror.md, "The publisher"): its own
    // one-task service, so a cut can never take the API's memory. Measured on
    // a copy of production (256,153 rows, 472 MB of batches): a snapshot cut
    // peaked at 544 MB at 8 MB batches, an ordinary cut at 141 MB; 2 GB leaves
    // room for the graph to grow. It needs the database and the signing key,
    // and nothing else of the API's secrets. Two cuts cannot interleave (a cut
    // locks the batches table), so a deploy may overlap the old task freely.
    if (mirrorSigningKeySecret) {
      const publisherTaskDef = new ecs.FargateTaskDefinition(this, "MirrorPublisherTaskDef", {
        cpu: 512,
        memoryLimitMiB: 2048,
      });
      props.dbSecret.grantRead(publisherTaskDef.taskRole);
      mirrorSigningKeySecret.grantRead(publisherTaskDef.taskRole);
      publisherTaskDef.addContainer("mirror-publisher", {
        image,
        command: ["npm", "run", "worker:mirror-publisher"],
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: "episteme-mirror-publisher" }),
        environment: { ...environment, ...mirrorEnvironment },
        secrets: {
          DB_USERNAME: secrets.DB_USERNAME!,
          DB_PASSWORD: secrets.DB_PASSWORD!,
          MIRROR_SIGNING_KEY: secrets.MIRROR_SIGNING_KEY!,
        },
      });
      new ecs.FargateService(this, "MirrorPublisherService", {
        cluster,
        taskDefinition: publisherTaskDef,
        desiredCount: 1,
        assignPublicIp: true,
        securityGroups: [props.apiSg],
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        minHealthyPercent: 0,
        maxHealthyPercent: 100,
      });
    }

    // ALB
    const alb = new elbv2.ApplicationLoadBalancer(this, "ApiAlb", {
      vpc: props.vpc,
      internetFacing: true,
      securityGroup: props.albSg,
      // Extension analyze/chat are long synchronous LLM requests; the 60s
      // default idle timeout 504'd real page analyses while the API kept
      // working (#91). 300s covers a capped analyze; #93 makes it async.
      idleTimeout: cdk.Duration.seconds(300),
    });

    // Per-IP rate limit on read-only SQL (POST /sql): the first line
    // against a flood, before the per-caller allowance and the role's
    // connection limit inside the app (sql-service.ts) are even reached.
    // A caller's own allowance is the real bound; this only keeps one
    // address from spending everyone's capacity being refused.
    const webAcl = new wafv2.CfnWebACL(this, "ApiWebAcl", {
      scope: "REGIONAL",
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: "episteme-api",
        sampledRequestsEnabled: true,
      },
      rules: [
        {
          name: "sql-per-ip",
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              // Requests per 5-minute window from one address.
              limit: 300,
              aggregateKeyType: "IP",
              scopeDownStatement: {
                byteMatchStatement: {
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: "ENDS_WITH",
                  searchString: "/sql",
                  textTransformations: [{ priority: 0, type: "LOWERCASE" }],
                },
              },
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: "episteme-api-sql-per-ip",
            sampledRequestsEnabled: true,
          },
        },
      ],
    });
    new wafv2.CfnWebACLAssociation(this, "ApiWebAclAssociation", {
      resourceArn: alb.loadBalancerArn,
      webAclArn: webAcl.attrArn,
    });

    const listener = alb.addListener("HttpListener", {
      port: 80,
    });

    listener.addTargets("ApiTarget", {
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      healthCheck: {
        path: "/health",
        interval: cdk.Duration.seconds(30),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    // HTTPS:443 listener fronting api.claimgraph.io (the public hostname the
    // Vercel app calls server-to-server). The ACM certificate was provisioned
    // with DNS validation through Cloudflare and is referenced by ARN: the
    // claimgraph.io zone lives on Cloudflare, not Route 53, so CDK cannot
    // DNS-validate a certificate itself here.
    //
    // RECONCILIATION NOTE: this listener was first created out-of-band via the
    // AWS CLI to bring api.claimgraph.io online before this code existed, so
    // CloudFormation does not yet own it. The next `cdk deploy` will fail with
    // "a listener already exists on this port (443)" until the manual listener
    // is removed once:
    //   aws elbv2 describe-listeners --load-balancer-arn <alb-arn> \
    //     --query "Listeners[?Port==\`443\`].ListenerArn" --output text
    //   aws elbv2 delete-listener --listener-arn <that-arn>
    // After that one-time cleanup CDK creates and owns the listener. There is a
    // brief api.claimgraph.io HTTPS gap between delete and deploy; set Cloudflare
    // SSL/TLS to Flexible during the window or run it in a low-traffic period.
    // See docs/infrastructure.md.
    const apiCertificate = acm.Certificate.fromCertificateArn(
      this,
      "ApiCertificate",
      "arn:aws:acm:us-east-1:702111526219:certificate/49ad38f0-d695-468b-9424-f69bd3c8769b"
    );

    const httpsListener = alb.addListener("HttpsListener", {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [apiCertificate],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
    });

    httpsListener.addTargets("ApiTargetHttps", {
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      healthCheck: {
        path: "/health",
        interval: cdk.Duration.seconds(30),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    // Auto-scaling
    const scaling = service.autoScaleTaskCount({
      minCapacity: API_MIN_TASKS,
      maxCapacity: 4,
    });

    scaling.scaleOnCpuUtilization("CpuScaling", {
      targetUtilizationPercent: 70,
    });

    this.albDnsName = alb.loadBalancerDnsName;

    new cdk.CfnOutput(this, "AlbDnsName", {
      value: alb.loadBalancerDnsName,
      description: "ALB DNS name",
    });
  }
}
