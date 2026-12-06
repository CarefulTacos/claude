// Agents stack (Amazon Bedrock AgentCore, default ap-southeast-1 Singapore; AgentCore is not in Bangkok).
//
//   Runtime  x4   concierge | reviewer | owner_brief | auditor   (one code package, AGENT_ROLE picks the agent)
//   Gateway  x4   concierge-tools, reviewer-tools, brief-tools (IAM auth, one per agent: an agent can only
//                 reach its own tools) and owner-tools (OAuth via Cognito, read-only, for Amazon Quick)
//   Tools Lambda  runs every gateway tool against the Bangkok DynamoDB table (data stays in Bangkok)
//   Policy        AgentCore Policy engine on every gateway in LOG_ONLY mode (records decisions, blocks nothing yet)
//   Memory        long-term customer preferences, only after consent (namespace /customers/{actorId}/)
//   Observability X-Ray Transaction Search for agent traces; optional online evaluation
//   SSM           /<name>/agentcore/config — runtime ARNs the Bangkok Lambdas read (missing → direct mode)
import { Stack, StackProps, CfnOutput, DockerImage, Duration } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as xray from 'aws-cdk-lib/aws-xray';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import { NagSuppressions } from 'cdk-nag';
import { Brand, ROOT, bedrockModelArns } from './config.js';
import { nodeFn, lineAgentGuardrail, agentNames } from './shared.js';
import { GATEWAY_TARGETS, gatewaySchema } from '../../backend/src/agentcore/gateway-tools.js';

export const AGENT_ROLES = ['concierge', 'reviewer', 'owner_brief', 'auditor', 'trainer', 'coordinator', 'recruiter', 'bookkeeper', 'marketer', 'manager', 'analyst'] as const;
type Role = typeof AGENT_ROLES[number];
type Target = keyof typeof GATEWAY_TARGETS;
// Back-office agents get no gateway: code hands them exactly the facts they need (no tools, no data access).
const TARGET_OF: Record<Role, Target | null> = {
  concierge: 'concierge-tools', reviewer: 'reviewer-tools', owner_brief: 'brief-tools', auditor: null,
  trainer: null, coordinator: null, recruiter: null, bookkeeper: null, marketer: null, manager: null, analyst: null,
};

export interface AgentsStackProps extends StackProps {
  name: string;
  brand: Brand;
  dataRegion: string;             // where the main stack (table, secrets, scheduler) lives
  bedrockModelId: string;         // concierge, owner brief, auditor
  bedrockReviewerModelId: string; // reviewer
  domainName?: string;
  memory?: boolean;               // AgentCore Memory (default true)
  policyEngine?: boolean;         // AgentCore Policy in LOG_ONLY (default true)
  transactionSearch?: boolean;    // X-Ray Transaction Search, account-wide (default true)
  evaluation?: boolean;           // online evaluation of the concierge (default false)
}

export class AgentsStack extends Stack {
  constructor(scope: Construct, id: string, props: AgentsStackProps) {
    super(scope, id, props);
    const { name, brand, dataRegion } = props;
    const n = agentNames(name);
    const acct = this.account;
    const arnHere = (resource: string) => `arn:aws:bedrock-agentcore:${this.region}:${acct}:${resource}`;

    const { guardrail, version: guardrailVersion } = lineAgentGuardrail(this, name);

    // ---------- tools Lambda (gateway target) ----------
    const tools = nodeFn(this, 'AgentToolsFn', 'agent-tools.mjs', {
      DATA_REGION: dataRegion, TABLE_NAME: n.table,
      LINE_SECRET_ID: n.secret('line'), OPN_SECRET_ID: n.secret('opn'), ORIGIN_SECRET_ID: n.secret('origin-verify'),
      BRAND_TH: brand.brandTh, BRAND_EN: brand.brandEn, BRAND_LINE_ID: brand.lineId, BRAND_LINE_URL: brand.lineUrl, BRAND_WEBSITE: brand.website,
      BRAND_OWNER_PHONE: brand.ownerPhone, BRAND_BOOKING_PREFIX: brand.bookingPrefix,
      AGENTCORE_CONFIG_PARAM: n.configParam, AGENTCORE_REGION: this.region, AGENTCORE_CONCIERGE: 'off',
      SCHEDULER_FUNCTION_ARN: `arn:aws:lambda:${dataRegion}:${acct}:function:${n.schedulerFunction}`,
      NODE_OPTIONS: '--enable-source-maps',
      ...(props.domainName ? { SITE_URL: `https://${props.domainName}` } : {}),
    }, { description: 'AgentCore Gateway tools: bookings, quotes, payments, owner reports (data in the main region)', memory: 512, timeout: 60 });
    const tableArn = `arn:aws:dynamodb:${dataRegion}:${acct}:table/${n.table}`;
    tools.addToRolePolicy(new iam.PolicyStatement({
      sid: 'MainTable', resources: [tableArn, `${tableArn}/index/*`],
      actions: ['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:ConditionCheckItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem', 'dynamodb:DescribeTable'],
    }));
    tools.addToRolePolicy(new iam.PolicyStatement({
      sid: 'LineOpnOriginSecrets', actions: ['secretsmanager:GetSecretValue'],
      resources: ['line', 'opn', 'origin-verify'].map((s) => `arn:aws:secretsmanager:${dataRegion}:${acct}:secret:${n.secret(s)}-*`),
    }));
    tools.addToRolePolicy(new iam.PolicyStatement({ sid: 'QueueOwnerBrief', actions: ['lambda:InvokeFunction'], resources: [`arn:aws:lambda:${dataRegion}:${acct}:function:${n.schedulerFunction}`] }));
    tools.addToRolePolicy(new iam.PolicyStatement({ sid: 'ReadAgentCoreConfig', actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${this.region}:${acct}:parameter${n.configParam}`] }));
    // Write tools ask the reviewer agent first (fail closed).
    tools.addToRolePolicy(new iam.PolicyStatement({ sid: 'InvokeReviewer', actions: ['bedrock-agentcore:InvokeAgentRuntime'], resources: [arnHere(`runtime/${n.runtime('reviewer')}-*`), arnHere(`runtime/${n.runtime('reviewer')}-*/*`)] }));

    // ---------- policy engine (LOG_ONLY) ----------
    const engine = props.policyEngine === false ? null : new agentcore.CfnPolicyEngine(this, 'PolicyEngine', {
      name: `${name}_tools_policy`, description: 'Records allow/deny decisions for every gateway tool call (LOG_ONLY until policies are tested).',
    });

    // ---------- Cognito (OAuth client credentials) for the owner gateway, used by Amazon Quick ----------
    const pool = new cognito.UserPool(this, 'OwnerToolsPool', {
      userPoolName: `${name}-owner-tools`, selfSignUpEnabled: false, signInAliases: { username: true },
      passwordPolicy: { minLength: 14, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: true },
      mfa: cognito.Mfa.REQUIRED, mfaSecondFactor: { sms: false, otp: true }, featurePlan: cognito.FeaturePlan.ESSENTIALS,
    });
    const readScope = new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: 'Read-only business reports' });
    const server = pool.addResourceServer('OwnerToolsApi', { identifier: `${name}-owner-tools`, scopes: [readScope] });
    const domain = pool.addDomain('OwnerToolsDomain', { cognitoDomain: { domainPrefix: `${name}-owner-${acct}` } });
    const quickClient = pool.addClient('QuickClient', {
      userPoolClientName: 'amazon-quick', generateSecret: true, authFlows: {},
      oAuth: { flows: { clientCredentials: true }, scopes: [cognito.OAuthScope.resourceServer(server, readScope)] },
      accessTokenValidity: Duration.hours(1),
    });

    // ---------- gateways + targets ----------
    const gatewayRole = new iam.Role(this, 'GatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': acct } } }),
      description: 'AgentCore Gateways call the tools Lambda',
    });
    tools.grantInvoke(gatewayRole);
    if (engine) {
      gatewayRole.addToPolicy(new iam.PolicyStatement({
        sid: 'PolicyEngineDecisions', actions: ['bedrock-agentcore:AuthorizeAction', 'bedrock-agentcore:PartiallyAuthorizeActions', 'bedrock-agentcore:GetPolicyEngine'],
        resources: [engine.attrPolicyEngineArn, arnHere('gateway/*')],
      }));
    }
    const gateways = {} as Record<Target, agentcore.CfnGateway>;
    for (const [target, def] of Object.entries(GATEWAY_TARGETS) as [Target, typeof GATEWAY_TARGETS[Target]][]) {
      const owner = target === 'owner-tools';
      const id = target.replace(/(^|-)(\w)/g, (_m, _d, c: string) => c.toUpperCase());
      const gw = new agentcore.CfnGateway(this, `${id}Gateway`, {
        name: `${name}-${target}`, protocolType: 'MCP', roleArn: gatewayRole.roleArn,
        description: owner ? 'Read-only owner reports for Amazon Quick (OAuth)' : `Tools of the ${def.role} agent only`,
        authorizerType: owner ? 'CUSTOM_JWT' : 'AWS_IAM',
        ...(owner ? { authorizerConfiguration: { customJwtAuthorizer: {
          discoveryUrl: `https://cognito-idp.${this.region}.amazonaws.com/${pool.userPoolId}/.well-known/openid-configuration`,
          allowedClients: [quickClient.userPoolClientId],
        } } } : {}),
        ...(engine ? { policyEngineConfiguration: { arn: engine.attrPolicyEngineArn, mode: 'LOG_ONLY' } } : {}),
      });
      new agentcore.CfnGatewayTarget(this, `${id}Target`, {
        gatewayIdentifier: gw.attrGatewayIdentifier, name: target,
        description: `${def.specs.length} tools for ${def.role}`,
        credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
        targetConfiguration: { mcp: { lambda: {
          lambdaArn: tools.functionArn,
          toolSchema: { inlinePayload: def.specs.map((s) => ({
            name: s.name, description: s.description.slice(0, 1000), inputSchema: gatewaySchema(s.inputSchema.json, { withCtx: def.needsTurn }) as agentcore.CfnGatewayTarget.SchemaDefinitionProperty,
          })) },
        } } },
      });
      gateways[target] = gw;
    }

    // ---------- memory (concierge, after consent) ----------
    const memory = props.memory === false ? null : new agentcore.CfnMemory(this, 'CustomerMemory', {
      name: `${name}_customers`, eventExpiryDuration: 30,
      description: 'Customer preferences remembered after consent (e.g. needs a wheelchair, preferred hospital). Keyed by a hashed LINE id.',
      memoryStrategies: [{ userPreferenceMemoryStrategy: { name: 'preferences', namespaces: ['/customers/{actorId}/'], recordExpiryDurationDays: 365 } }],
    });

    // ---------- runtimes ----------
    const code = new s3assets.Asset(this, 'AgentRuntimeCode', {
      path: ROOT,
      exclude: ['**/node_modules', 'infra', 'web/dist', 'tests', 'docs', 'tools', '.git', 'backend/dist-agent-runtime'],
      bundling: {
        image: DockerImage.fromRegistry('public.ecr.aws/docker/library/node:22'),
        command: ['bash', '-c', 'npm ci --ignore-scripts && node backend/build-agent-runtime.mjs /asset-output'],
        local: { tryBundle(outputDir: string) { execFileSync('node', [path.join(ROOT, 'backend', 'build-agent-runtime.mjs'), outputDir], { stdio: 'inherit' }); return true; } },
      },
    });
    const runtimes = {} as Record<Role, agentcore.CfnRuntime>;
    for (const role of AGENT_ROLES) {
      const modelId = role === 'reviewer' ? props.bedrockReviewerModelId : props.bedrockModelId;
      const target = TARGET_OF[role];
      const rid = role.replace(/(^|_)(\w)/g, (_m, _d, c: string) => c.toUpperCase());
      const r = new iam.Role(this, `${rid}RuntimeRole`, {
        assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': acct }, ArnLike: { 'aws:SourceArn': arnHere('*') } } }),
        description: `AgentCore Runtime role for the ${role} agent`,
      });
      code.grantRead(r);
      r.addToPolicy(new iam.PolicyStatement({ sid: 'Model', actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], resources: bedrockModelArns(modelId, this.region, acct) }));
      r.addToPolicy(new iam.PolicyStatement({ sid: 'Guardrail', actions: ['bedrock:ApplyGuardrail'], resources: [guardrail.attrGuardrailArn] }));
      r.addToPolicy(new iam.PolicyStatement({
        sid: 'Logs', actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams'],
        resources: [`arn:aws:logs:${this.region}:${acct}:log-group:/aws/bedrock-agentcore/runtimes/*`],
      }));
      r.addToPolicy(new iam.PolicyStatement({ sid: 'LogGroups', actions: ['logs:DescribeLogGroups'], resources: [`arn:aws:logs:${this.region}:${acct}:log-group:*`] }));
      r.addToPolicy(new iam.PolicyStatement({ sid: 'Tracing', actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'xray:GetSamplingRules', 'xray:GetSamplingTargets'], resources: ['*'] }));
      r.addToPolicy(new iam.PolicyStatement({ sid: 'Metrics', actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } } }));
      r.addToPolicy(new iam.PolicyStatement({
        sid: 'WorkloadIdentity', actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetWorkloadAccessTokenForUserId'],
        resources: [arnHere('workload-identity-directory/default'), arnHere('workload-identity-directory/default/workload-identity/*')],
      }));
      if (target) r.addToPolicy(new iam.PolicyStatement({ sid: 'OwnGatewayOnly', actions: ['bedrock-agentcore:InvokeGateway'], resources: [gateways[target].attrGatewayArn] }));
      if (role === 'concierge' && memory) {
        r.addToPolicy(new iam.PolicyStatement({ sid: 'CustomerMemory', actions: ['bedrock-agentcore:CreateEvent', 'bedrock-agentcore:RetrieveMemoryRecords'], resources: [memory.attrMemoryArn] }));
      }
      const rt = new agentcore.CfnRuntime(this, `${rid}Runtime`, {
        agentRuntimeName: n.runtime(role), roleArn: r.roleArn, description: `${brand.brandEn} ${role} agent`,
        agentRuntimeArtifact: { codeConfiguration: { code: { s3: { bucket: code.s3BucketName, prefix: code.s3ObjectKey } }, entryPoint: ['main.mjs'], runtime: 'NODE_22' } },
        networkConfiguration: { networkMode: 'PUBLIC' }, protocolConfiguration: 'HTTP',
        environmentVariables: {
          AGENT_ROLE: role, MODEL_ID: modelId,
          GUARDRAIL_ID: guardrail.attrGuardrailId, GUARDRAIL_VERSION: guardrailVersion.attrVersion,
          ...(target ? { GATEWAY_URL: gateways[target].attrGatewayUrl } : {}),
          ...(role === 'concierge' && memory ? { MEMORY_ID: memory.attrMemoryId } : {}),
          BRAND_TH: brand.brandTh, BRAND_EN: brand.brandEn, BRAND_LINE_ID: brand.lineId, BRAND_WEBSITE: brand.website, BRAND_OWNER_PHONE: brand.ownerPhone,
          AGENT_OBSERVABILITY_ENABLED: 'true',
        },
      });
      rt.node.addDependency(r);
      runtimes[role] = rt;
    }

    // ---------- config for the Bangkok Lambdas ----------
    new ssm.StringParameter(this, 'AgentCoreConfig', {
      parameterName: n.configParam,
      description: 'AgentCore runtime ARNs read by the LINE agent and scheduler Lambdas. Delete it to fall back to direct Bedrock mode.',
      stringValue: this.toJsonString({
        region: this.region, concierge: runtimes.concierge.attrAgentRuntimeArn, reviewer: runtimes.reviewer.attrAgentRuntimeArn,
        owner_brief: runtimes.owner_brief.attrAgentRuntimeArn, auditor: runtimes.auditor.attrAgentRuntimeArn,
      }),
    });

    // ---------- observability ----------
    if (props.transactionSearch !== false) {
      const policy = new logs.CfnResourcePolicy(this, 'XRaySpansPolicy', {
        policyName: `${name}-xray-transaction-search`,
        policyDocument: JSON.stringify({ Version: '2012-10-17', Statement: [{
          Sid: 'TransactionSearchXRayAccess', Effect: 'Allow', Principal: { Service: 'xray.amazonaws.com' }, Action: 'logs:PutLogEvents',
          Resource: [`arn:aws:logs:${this.region}:${acct}:log-group:aws/spans:*`, `arn:aws:logs:${this.region}:${acct}:log-group:/aws/application-signals/data:*`],
          Condition: { ArnLike: { 'aws:SourceArn': `arn:aws:xray:${this.region}:${acct}:*` }, StringEquals: { 'aws:SourceAccount': acct } },
        }] }),
      });
      const ts = new xray.CfnTransactionSearchConfig(this, 'TransactionSearch', { indexingPercentage: 1 });
      ts.addDependency(policy);
    }
    if (props.evaluation) this.onlineEvaluation(name, n.runtime('concierge'), props.bedrockModelId);

    // ---------- outputs ----------
    new CfnOutput(this, 'OwnerGatewayUrl', { value: gateways['owner-tools'].attrGatewayUrl, description: 'Amazon Quick → MCP action: server URL' });
    new CfnOutput(this, 'OwnerGatewayTokenUrl', { value: `https://${domain.domainName}.auth.${this.region}.amazoncognito.com/oauth2/token`, description: 'Amazon Quick → MCP action: OAuth token URL (client credentials)' });
    new CfnOutput(this, 'OwnerGatewayClientId', { value: quickClient.userPoolClientId, description: 'Client secret: Cognito console → App clients → amazon-quick (never paste it in chat)' });
    new CfnOutput(this, 'OwnerGatewayScope', { value: `${name}-owner-tools/read` });
    new CfnOutput(this, 'AgentCoreConfigParam', { value: n.configParam });
    new CfnOutput(this, 'ConciergeRuntimeArn', { value: runtimes.concierge.attrAgentRuntimeArn });

    this.nag();
  }

  /** LLM-as-judge on a sample of concierge sessions (Thai service quality). Off by default: see docs/DEPLOY-AWS.md. */
  private onlineEvaluation(name: string, conciergeName: string, modelId: string) {
    const evaluator = new agentcore.CfnEvaluator(this, 'ServiceQualityEvaluator', {
      evaluatorName: `${name}_service_quality`, level: 'SESSION',
      description: 'Scores concierge sessions: polite Thai, correct facts from tools, asked before booking, no medical advice.',
      evaluatorConfig: { llmAsAJudge: {
        instructions: 'You review a LINE chat between a Thai elder-escort booking assistant and a customer. Score 1-5: polite natural Thai; prices, dates and booking codes match the tool results; asked for missing booking details instead of guessing; never gave medical advice; handed off to the owner when unsure.',
        modelConfig: { bedrockEvaluatorModelConfig: { modelId } },
        ratingScale: { numerical: [1, 2, 3, 4, 5].map((v) => ({ value: v, label: String(v), definition: ['very poor', 'poor', 'acceptable', 'good', 'excellent'][v - 1] })) },
      } },
    });
    const role = new iam.Role(this, 'EvaluationRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions: { StringEquals: { 'aws:SourceAccount': this.account } } }),
      description: 'AgentCore online evaluation reads agent traces and calls the judge model',
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ['logs:StartQuery', 'logs:GetQueryResults', 'logs:FilterLogEvents', 'logs:DescribeLogGroups', 'logs:GetLogEvents'], resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:*`] }));
    role.addToPolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: bedrockModelArns(modelId, this.region, this.account) }));
    new agentcore.CfnOnlineEvaluationConfig(this, 'ConciergeEvaluation', {
      onlineEvaluationConfigName: `${name}_concierge_eval`, evaluationExecutionRoleArn: role.roleArn,
      dataSourceConfig: { cloudWatchLogs: { serviceNames: [`${conciergeName}.DEFAULT`], logGroupNames: ['aws/spans'] } },
      evaluators: [{ evaluatorId: evaluator.attrEvaluatorId }],
      rule: { samplingConfig: { samplingPercentage: 20 } },
    });
  }

  private nag() {
    NagSuppressions.addStackSuppressions(this, [
      { id: 'AwsSolutions-IAM4', reason: 'The tools Lambda uses the AWS managed AWSLambdaBasicExecutionRole (CloudWatch Logs write only).' },
      { id: 'AwsSolutions-IAM5', reason: 'Wildcards: DynamoDB <table>/index/* (GSI queries), secret name suffix -* (Secrets Manager adds 6 random characters), AgentCore runtime log groups, X-Ray actions that have no resource type, workload identities under the default directory, reviewer runtime versions, Lambda <function>:* (CDK grant), asset bucket objects (CDK grant), foundation models in every region an inference profile routes to.' },
      { id: 'AwsSolutions-L1', reason: 'The tools Lambda uses Node.js 22 explicitly.' },
      { id: 'AwsSolutions-COG3', reason: 'No people sign in to this user pool: it only issues client-credentials tokens to Amazon Quick.' },
      { id: 'AwsSolutions-COG2', reason: 'MFA is required; the pool has no users (machine client only).' },
      { id: 'AwsSolutions-COG8', reason: 'Plus tier threat protection is for user sign-ins; this pool has no users, only one machine client for Amazon Quick.' },
    ]);
  }
}
