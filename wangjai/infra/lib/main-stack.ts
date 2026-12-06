// Main stack (ap-southeast-7, Bangkok): static site (S3 + CloudFront), HTTP API + Lambda,
// DynamoDB, Secrets Manager, Bedrock guardrail, EventBridge schedules, alarms.
import { Stack, StackProps, Duration, RemovalPolicy, CfnOutput, SecretValue, Fn } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { NagSuppressions } from 'cdk-nag';
import { Brand, bedrockModelArns, webDist } from './config.js';
import { nodeFn, lineAgentGuardrail, agentNames, FnOptions } from './shared.js';
import ANALYTICS_SCHEMA from '../../backend/src/scheduler/analytics-schema.json' with { type: 'json' };

interface AnalyticsTable { daily: boolean; columns: Record<string, string> }

export interface MainStackProps extends StackProps {
  name: string;          // lower-case resource prefix, e.g. "wangjai"
  brand: Brand;
  webAclArn: string;
  certificate?: acm.ICertificate;
  domainName?: string;
  alertEmail?: string;
  bedrockModelId: string;
  /** Second model for the reviewer agent (a different model catches different mistakes). Defaults to bedrockModelId. */
  bedrockReviewerModelId?: string;
  /** Region of the agents stack (AgentCore). Unset: the agent team runs inside the Lambdas (direct mode). */
  agentCoreRegion?: string;
  /** Glue database + Athena workgroup over the analytics export (for Amazon Quick). Default true. */
  analyticsCatalog?: boolean;
  /** Amazon Connect instance ARN for Assure voice calls (context connectInstanceArn). Unset: no call permission. */
  connectInstanceArn?: string;
}

export const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://api.omise.co https://cdn.omise.co; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

export class MainStack extends Stack {
  constructor(scope: Construct, id: string, props: MainStackProps) {
    super(scope, id, props);
    const { name, brand } = props;

    // ---------- data ----------
    const table = new dynamodb.Table(this, 'Table', {
      tableName: `${name}-data`,
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'ttl',
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    for (const g of ['GSI1', 'GSI2']) {
      table.addGlobalSecondaryIndex({
        indexName: g, partitionKey: { name: `${g}PK`, type: dynamodb.AttributeType.STRING }, sortKey: { name: `${g}SK`, type: dynamodb.AttributeType.STRING },
      });
    }

    // ---------- secrets (values are filled in by the owner in the console; see docs/DEPLOY-AWS.md) ----------
    const adminSecret = new secretsmanager.Secret(this, 'AdminSecret', {
      secretName: `${name}/admin`,
      description: 'Back office login. ADMIN_PASSWORD_HASH: output of `npm run hash-password`. SESSION_SECRET: generated, change it to log everyone out.',
      generateSecretString: { secretStringTemplate: JSON.stringify({ ADMIN_PASSWORD_HASH: '' }), generateStringKey: 'SESSION_SECRET', passwordLength: 48, excludePunctuation: true },
    });
    const lineSecret = new secretsmanager.Secret(this, 'LineSecret', {
      secretName: `${name}/line`,
      description: 'LINE Messaging API: CHANNEL_SECRET (Basic settings) and CHANNEL_ACCESS_TOKEN (long-lived, Messaging API tab).',
      secretObjectValue: { CHANNEL_SECRET: SecretValue.unsafePlainText(''), CHANNEL_ACCESS_TOKEN: SecretValue.unsafePlainText('') },
    });
    const opnSecret = new secretsmanager.Secret(this, 'OpnSecret', {
      secretName: `${name}/opn`,
      description: 'Opn Payments (Omise) keys: SECRET_KEY (skey_...) and PUBLIC_KEY (pkey_...). Only needed when payment_provider = opn.',
      secretObjectValue: { SECRET_KEY: SecretValue.unsafePlainText(''), PUBLIC_KEY: SecretValue.unsafePlainText('') },
    });
    const originSecret = new secretsmanager.Secret(this, 'OriginVerifySecret', {
      secretName: `${name}/origin-verify`,
      description: 'Random value CloudFront sends as X-Origin-Verify so the API only answers requests that came through CloudFront (and the WAF). Generated; no action needed.',
      generateSecretString: { secretStringTemplate: '{}', generateStringKey: 'value', passwordLength: 40, excludePunctuation: true },
    });

    // ---------- Bedrock guardrail ----------
    const { guardrail, version: guardrailVersion } = lineAgentGuardrail(this, name);
    const names = agentNames(name);
    const reviewerModelId = props.bedrockReviewerModelId || props.bedrockModelId;

    // ---------- analytics export (PII-minimised JSON Lines for Amazon Quick / Athena) ----------
    const logBucket = new s3.Bucket(this, 'LogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED,
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER, // CloudFront standard logs need ACLs
      lifecycleRules: [{ expiration: Duration.days(90) }], removalPolicy: RemovalPolicy.RETAIN,
    });
    const analyticsBucket = new s3.Bucket(this, 'AnalyticsBucket', {
      serverAccessLogsBucket: logBucket, serverAccessLogsPrefix: 's3-analytics/',
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: false, lifecycleRules: [{ prefix: 'athena-results/', expiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---------- Lambda functions ----------
    const common: Record<string, string> = {
      TABLE_NAME: table.tableName,
      ADMIN_SECRET_ID: adminSecret.secretArn, LINE_SECRET_ID: lineSecret.secretArn, OPN_SECRET_ID: opnSecret.secretArn, ORIGIN_SECRET_ID: originSecret.secretArn,
      BRAND_TH: brand.brandTh, BRAND_EN: brand.brandEn, BRAND_LINE_ID: brand.lineId, BRAND_LINE_URL: brand.lineUrl, BRAND_WEBSITE: brand.website,
      BRAND_OWNER_PHONE: brand.ownerPhone, BRAND_BOOKING_PREFIX: brand.bookingPrefix,
      REQUIRE_ORIGIN_VERIFY: '1', NODE_OPTIONS: '--enable-source-maps',
      ...(props.domainName ? { SITE_URL: `https://${props.domainName}` } : {}),
    };
    const fns: Record<string, nodejs.NodejsFunction> = {};
    const fn = (id: string, entry: string, opts: FnOptions) => (fns[id] = nodeFn(this, id, entry, common, opts));
    // Agent team settings shared by every function that can trigger an agent.
    const teamEnv: Record<string, string> = {
      BEDROCK_MODEL_ID: props.bedrockModelId, BEDROCK_REVIEWER_MODEL_ID: reviewerModelId,
      BEDROCK_GUARDRAIL_ID: guardrail.attrGuardrailId, BEDROCK_GUARDRAIL_VERSION: guardrailVersion.attrVersion,
      ...(props.agentCoreRegion ? { AGENTCORE_CONFIG_PARAM: names.configParam, AGENTCORE_REGION: props.agentCoreRegion } : {}),
    };
    // Constructed, not referenced: the scheduler's own role would otherwise depend on itself.
    const schedulerArn = `arn:aws:lambda:${this.region}:${this.account}:function:${names.schedulerFunction}`;
    common.SCHEDULER_FUNCTION_ARN = schedulerArn;
    const api = fn('ApiFn', 'api.mjs', { description: 'Public API: config, availability, bookings, payment page, job applications, staff portal (trainer agent)', timeout: 29, env: teamEnv });
    const admin = fn('AdminFn', 'admin.mjs', { description: 'Back office API (/api/admin/*)', timeout: 29 });
    const agent = fn('LineAgentFn', 'line-agent.mjs', {
      description: 'LINE agent: concierge (Bedrock or AgentCore) + reviewer checks', memory: 512, timeout: 120, env: teamEnv,
    });
    const lineWebhook = fn('LineWebhookFn', 'line-webhook.mjs', { description: 'LINE webhook: verify signature, hand off to the agent', env: { AGENT_FUNCTION_NAME: agent.functionName } });
    const payWebhook = fn('PaymentWebhookFn', 'payment-webhook.mjs', { description: 'Opn Payments webhook (re-fetches the charge)' });
    const jobs = fn('SchedulerFn', 'scheduler.mjs', {
      description: 'Scheduled jobs: reminders, payments, digest, follow-ups, agent team, back-office agents, manager, analytics export',
      timeout: 600, memory: 512, functionName: names.schedulerFunction,
      env: { ...teamEnv, ANALYTICS_BUCKET: analyticsBucket.bucketName, ANALYTICS_PREFIX: name },
    });

    // Least privilege: each function gets only the secrets it reads.
    for (const f of Object.values(fns)) originSecret.grantRead(f);
    for (const f of [api, admin, agent, payWebhook, jobs]) table.grantReadWriteData(f); // the LINE webhook only verifies + hands off
    adminSecret.grantRead(admin);
    for (const f of [api, admin, agent, lineWebhook, payWebhook, jobs]) lineSecret.grantRead(f);
    for (const f of [admin, agent, payWebhook, jobs]) opnSecret.grantRead(f);
    agent.grantInvoke(lineWebhook);
    // Bedrock: the LINE agent (concierge + reviewer + slip reading), the scheduler (owner brief, auditor, back-office
    // agents, manager) and the public API (trainer + reviewer grading in the staff portal).
    const modelArns = [...new Set([props.bedrockModelId, reviewerModelId].flatMap((m) => bedrockModelArns(m, this.region, this.account)))];
    for (const f of [api, agent, jobs]) {
      f.addToRolePolicy(new iam.PolicyStatement({
        sid: 'BedrockConverseConfiguredModelOnly',
        actions: ['bedrock:InvokeModel'], // Converse is authorised as bedrock:InvokeModel
        resources: modelArns,
      }));
      f.addToRolePolicy(new iam.PolicyStatement({ sid: 'BedrockGuardrail', actions: ['bedrock:ApplyGuardrail'], resources: [guardrail.attrGuardrailArn] }));
    }
    // Any function that can open an owner approval queues the owner brief (async invoke of the scheduler).
    for (const f of [api, admin, agent, payWebhook, jobs]) {
      f.addToRolePolicy(new iam.PolicyStatement({ sid: 'QueueOwnerBrief', actions: ['lambda:InvokeFunction'], resources: [schedulerArn] }));
    }
    analyticsBucket.grantPut(jobs, `${name}/*`);
    // Wangjai Assure voice calls: only the scheduler, only the Connect instance named at deploy time.
    if (props.connectInstanceArn) {
      jobs.addToRolePolicy(new iam.PolicyStatement({
        sid: 'AssureOutboundCalls', actions: ['connect:StartOutboundVoiceContact'],
        resources: [props.connectInstanceArn, `${props.connectInstanceArn}/contact/*`],
      }));
      jobs.addEnvironment('CONNECT_REGION', props.connectInstanceArn.split(':')[3] || this.region);
    }
    if (props.agentCoreRegion) {
      const acRegion = props.agentCoreRegion;
      for (const f of [api, agent, jobs]) {
        f.addToRolePolicy(new iam.PolicyStatement({
          sid: 'ReadAgentCoreConfig', actions: ['ssm:GetParameter'],
          resources: [`arn:aws:ssm:${acRegion}:${this.account}:parameter${names.configParam}`],
        }));
        f.addToRolePolicy(new iam.PolicyStatement({
          sid: 'InvokeOwnAgents', actions: ['bedrock-agentcore:InvokeAgentRuntime'],
          resources: [`arn:aws:bedrock-agentcore:${acRegion}:${this.account}:runtime/${names.runtime('*')}`],
        }));
      }
    }

    // ---------- HTTP API ----------
    const accessLogs = new logs.LogGroup(this, 'ApiAccessLogs', { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
    const httpApi = new apigw.HttpApi(this, 'HttpApi', { apiName: `${name}-api`, createDefaultStage: true });
    const stage = httpApi.defaultStage!.node.defaultChild as apigw.CfnStage;
    stage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({ requestId: '$context.requestId', ip: '$context.identity.sourceIp', method: '$context.httpMethod', path: '$context.path', status: '$context.status', latency: '$context.responseLatency', error: '$context.integrationErrorMessage' }),
    };
    stage.defaultRouteSettings = { throttlingBurstLimit: 50, throttlingRateLimit: 25 };
    const route = (p: string, methods: apigw.HttpMethod[], f: lambda.IFunction, id: string) =>
      httpApi.addRoutes({ path: p, methods, integration: new HttpLambdaIntegration(id, f) });
    route('/api/{proxy+}', [apigw.HttpMethod.ANY], api, 'ApiInt');
    route('/api/admin/{proxy+}', [apigw.HttpMethod.ANY], admin, 'AdminInt');
    route('/webhooks/line', [apigw.HttpMethod.POST], lineWebhook, 'LineInt');
    route('/webhooks/payment', [apigw.HttpMethod.POST], payWebhook, 'PayInt');

    // ---------- static site ----------
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true, lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(30) }],
      serverAccessLogsBucket: logBucket, serverAccessLogsPrefix: 's3/', removalPolicy: RemovalPolicy.RETAIN,
    });

    const indexRewrite = new cloudfront.Function(this, 'IndexRewrite', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Directory URLs -> index.html',
      code: cloudfront.FunctionCode.fromInline(`function handler(event) { var r = event.request; if (r.uri.endsWith('/')) r.uri += 'index.html'; else if (r.uri === '/admin' || r.uri === '/staff' || r.uri === '/track') { return { statusCode: 301, statusDescription: 'Moved', headers: { location: { value: r.uri + '/' } } }; } return r; }`),
    });
    const forwardHost = new cloudfront.Function(this, 'ForwardHost', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'Pass the viewer Host to the API as X-Site-Host (same-origin checks, links)',
      code: cloudfront.FunctionCode.fromInline(`function handler(event) { var r = event.request; r.headers['x-site-host'] = { value: r.headers.host ? r.headers.host.value : '' }; return r; }`),
    });
    const securityHeaders = (id: string, extra: cloudfront.ResponseCustomHeader[] = []) => new cloudfront.ResponseHeadersPolicy(this, id, {
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentSecurityPolicy: { contentSecurityPolicy: CSP, override: true },
      },
      customHeadersBehavior: { customHeaders: [{ header: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)', override: true }, ...extra] },
    });
    const siteHeaders = securityHeaders('SiteHeaders');
    const adminHeaders = securityHeaders('AdminHeaders', [{ header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true }, { header: 'Cache-Control', value: 'no-store', override: false }]);

    const apiHost = Fn.select(2, Fn.split('/', httpApi.apiEndpoint));
    const apiOrigin = new origins.HttpOrigin(apiHost, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      customHeaders: { 'X-Origin-Verify': originSecret.secretValueFromJson('value').unsafeUnwrap() },
    });
    const apiRequestPolicy = new cloudfront.OriginRequestPolicy(this, 'ApiRequestPolicy', {
      comment: 'API: forward what the handlers read, never the Host header',
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(
        'Origin', 'Sec-Fetch-Site', 'Content-Type', 'Accept', 'User-Agent', 'X-Line-Signature', 'X-Site-Host', 'CloudFront-Viewer-Address',
        'X-Access-Token', // staff portal + family tracking token (Authorization is not forwarded with caching disabled)
      ),
      cookieBehavior: cloudfront.OriginRequestCookieBehavior.all(),
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
    });
    const s3Origin = origins.S3BucketOrigin.withOriginAccessControl(siteBucket);
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: apiRequestPolicy,
      responseHeadersPolicy: siteHeaders,
      functionAssociations: [{ function: forwardHost, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
    };

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `${brand.brandEn} site + API`,
      defaultRootObject: 'index.html',
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200, // includes Asia edge locations
      webAclId: props.webAclArn,
      enableLogging: true, logBucket, logFilePrefix: 'cloudfront/',
      ...(props.certificate && props.domainName ? { certificate: props.certificate, domainNames: [props.domainName, `www.${props.domainName}`], minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 } : {}),
      defaultBehavior: {
        origin: s3Origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: siteHeaders,
        functionAssociations: [{ function: indexRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        '/api/*': apiBehavior,
        '/webhooks/*': apiBehavior,
        '/admin/*': {
          origin: s3Origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          responseHeadersPolicy: adminHeaders,
          functionAssociations: [{ function: indexRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        },
      },
      errorResponses: [{ httpStatus: 403, responseHttpStatus: 404, responsePagePath: '/index.html', ttl: Duration.minutes(1) }],
    });

    new s3deploy.BucketDeployment(this, 'DeployWeb', {
      sources: [s3deploy.Source.asset(webDist())],
      destinationBucket: siteBucket,
      distribution, distributionPaths: ['/*'],
      memoryLimit: 256,
      prune: true,
    });

    // ---------- schedules (Asia/Bangkok) ----------
    const schedRole = new iam.Role(this, 'SchedulerRole', { assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'), description: 'EventBridge Scheduler invokes the scheduler Lambda' });
    jobs.grantInvoke(schedRole);
    const schedule = (id: string, expr: string, job: string) => new scheduler.CfnSchedule(this, id, {
      name: `${name}-${job}`, description: `${job} (Asia/Bangkok)`,
      scheduleExpression: expr, scheduleExpressionTimezone: 'Asia/Bangkok', flexibleTimeWindow: { mode: 'OFF' },
      target: { arn: jobs.functionArn, roleArn: schedRole.roleArn, input: JSON.stringify({ job }), retryPolicy: { maximumRetryAttempts: 2 } },
    });
    schedule('NightBeforeReminders', 'cron(0 19 * * ? *)', 'reminders');
    schedule('OwnerDigest', 'cron(0 7 * * ? *)', 'digest');
    schedule('FollowUps', 'cron(0 10 * * ? *)', 'followups');
    schedule('PaymentExpiry', 'rate(15 minutes)', 'payment-expiry');
    schedule('PostVisit', 'rate(30 minutes)', 'post-visit');
    schedule('ApprovalReminders', 'rate(30 minutes)', 'approvals'); // owner reminders 07:00-21:00 every 2 h, <24 h auto-decline
    schedule('NightlyAudit', 'cron(30 2 * * ? *)', 'audit');        // auditor agent reads yesterday's masked chats; result in the 07:00 digest
    schedule('AnalyticsExport', 'cron(0 3 * * ? *)', 'analytics-export');
    // Back-office agents and the manager (see backend/src/scheduler/staff-jobs.js, manager-jobs.js).
    schedule('Coordinate', 'rate(15 minutes)', 'coordinate');           // unconfirmed (20:00) / late check-in alerts, family report catch-up
    schedule('Payroll', 'cron(0 8 ? * MON *)', 'payroll');              // last week's assistant pay summary
    schedule('MarketingDrafts', 'cron(0 10 ? * THU *)', 'marketing');   // 3 draft posts for the owner
    schedule('AnalystWeekly', 'cron(0 9 ? * WED *)', 'analyst');       // market-opportunity report (only if the owner turned it on)
    schedule('ManagerCheck', 'rate(1 hour)', 'manager-check');          // may pause a broken agent, alerts once a day
    schedule('ManagerReport', 'cron(10 7 * * ? *)', 'manager');         // morning report on every agent and job
    schedule('AssureCheckins', 'rate(15 minutes)', 'assure');           // Wangjai Assure: daily check-ins, reminders, calls, contacts, dispatch requests
    schedule('TierReview', 'cron(40 1 * * ? *)', 'tiers');              // assistants who reached the next tier → owner approval (never automatic)

    // ---------- analytics catalog: Glue tables + Athena workgroup (data source for Amazon Quick) ----------
    if (props.analyticsCatalog !== false) this.analyticsCatalog(name, analyticsBucket);

    // ---------- alarms ----------
    const topic = new sns.Topic(this, 'AlarmTopic', { topicName: `${name}-alarms`, enforceSSL: true });
    if (props.alertEmail) topic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    for (const [id, f] of Object.entries(fns)) {
      const alarm = new cloudwatch.Alarm(this, `${id}Errors`, {
        alarmDescription: `${id} returned errors`, metric: f.metricErrors({ period: Duration.minutes(5), statistic: 'Sum' }),
        threshold: 1, evaluationPeriods: 1, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(new cwActions.SnsAction(topic));
    }
    const api5xx = new cloudwatch.Alarm(this, 'Api5xx', {
      alarmDescription: 'HTTP API 5xx responses',
      metric: new cloudwatch.Metric({ namespace: 'AWS/ApiGateway', metricName: '5xx', dimensionsMap: { ApiId: httpApi.apiId }, period: Duration.minutes(5), statistic: 'Sum' }),
      threshold: 5, evaluationPeriods: 1, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    api5xx.addAlarmAction(new cwActions.SnsAction(topic));

    // ---------- outputs ----------
    const site = props.domainName ? `https://${props.domainName}` : `https://${distribution.distributionDomainName}`;
    new CfnOutput(this, 'SiteUrl', { value: site });
    new CfnOutput(this, 'LineWebhookUrl', { value: `${site}/webhooks/line`, description: 'LINE Developers → Messaging API → Webhook URL' });
    new CfnOutput(this, 'PaymentWebhookUrl', { value: `${site}/webhooks/payment`, description: 'Opn dashboard → Webhooks' });
    new CfnOutput(this, 'DistributionDomain', { value: distribution.distributionDomainName });
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'AdminSecretName', { value: `${name}/admin` });
    new CfnOutput(this, 'LineSecretName', { value: `${name}/line` });
    new CfnOutput(this, 'OpnSecretName', { value: `${name}/opn` });
    new CfnOutput(this, 'GuardrailId', { value: guardrail.attrGuardrailId });
    new CfnOutput(this, 'AnalyticsBucketName', { value: analyticsBucket.bucketName, description: 'PII-minimised nightly export for Amazon Quick (docs/QUICK-SETUP.md)' });

    this.nag(fns);
  }

  /** Glue database + tables over the JSON Lines export, and an Athena workgroup Amazon Quick can query. */
  private analyticsCatalog(name: string, bucket: s3.Bucket) {
    const db = `${name}_analytics`;
    const database = new glue.CfnDatabase(this, 'AnalyticsDb', {
      catalogId: this.account, databaseInput: { name: db, description: 'วางใจ: export รายคืน ไม่มีชื่อ เบอร์ ที่อยู่ (สำหรับ Amazon Quick)' },
    });
    const tables = Object.fromEntries(Object.entries(ANALYTICS_SCHEMA).filter(([k]) => !k.startsWith('_'))
      .map(([k, v]) => [k, { daily: (v as AnalyticsTable).daily, cols: Object.entries((v as AnalyticsTable).columns).map(([n, type]) => ({ name: n, type })) }]));
    const col = (n: string, type = 'string') => ({ name: n, type });
    for (const [t, def] of Object.entries(tables)) {
      const table = new glue.CfnTable(this, `Analytics${t[0].toUpperCase()}${t.slice(1)}`, {
        catalogId: this.account, databaseName: db,
        tableInput: {
          name: t, tableType: 'EXTERNAL_TABLE',
          parameters: {
            classification: 'json',
            ...(def.daily ? {
              'projection.enabled': 'true', 'projection.dt.type': 'date', 'projection.dt.format': 'yyyy-MM-dd',
              'projection.dt.range': '2026-01-01,NOW', 'storage.location.template': `s3://${bucket.bucketName}/${name}/${t}/dt=\${dt}/`,
            } : {}),
          },
          partitionKeys: def.daily ? [col('dt')] : [],
          storageDescriptor: {
            columns: def.cols, location: `s3://${bucket.bucketName}/${name}/${t}/`,
            inputFormat: 'org.apache.hadoop.mapred.TextInputFormat', outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
            serdeInfo: { serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe', parameters: { 'ignore.malformed.json': 'true' } },
          },
        },
      });
      table.addDependency(database);
    }
    new athena.CfnWorkGroup(this, 'AnalyticsWorkGroup', {
      name: `${name}-analytics`, description: 'Amazon Quick / Athena queries over the analytics export', recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true, publishCloudWatchMetricsEnabled: true, bytesScannedCutoffPerQuery: 1_000_000_000,
        resultConfiguration: { outputLocation: `s3://${bucket.bucketName}/athena-results/`, encryptionConfiguration: { encryptionOption: 'SSE_S3' } },
      },
    });
    new CfnOutput(this, 'AnalyticsDatabase', { value: db });
    new CfnOutput(this, 'AnalyticsWorkGroupName', { value: `${name}-analytics` });
  }

  /** cdk-nag AwsSolutions findings we accept, each with the reason. */
  private nag(fns: Record<string, nodejs.NodejsFunction>) {
    NagSuppressions.addStackSuppressions(this, [
      { id: 'AwsSolutions-IAM4', reason: 'Lambda roles use the AWS managed AWSLambdaBasicExecutionRole (CloudWatch Logs write only); BucketDeployment custom resource uses it too.' },
      { id: 'AwsSolutions-SMG4', reason: 'Secrets hold third-party credentials (LINE, Opn) and an owner password hash that cannot be rotated by a Lambda; the owner rotates them by hand (docs/DEPLOY-AWS.md).' },
      { id: 'AwsSolutions-APIG4', reason: 'Authorisation is in the Lambda: admin routes need the signed session cookie, webhooks verify LINE signatures / re-fetch Opn charges, public routes are public by design. All routes also require the CloudFront X-Origin-Verify header.' },
      { id: 'AwsSolutions-CFR1', reason: 'No geo restriction: Thai families abroad book for their parents.' },
      { id: 'AwsSolutions-SNS2', reason: 'Alarm topic carries no customer data; CloudWatch alarms cannot publish to topics encrypted with the AWS managed SNS key, and a customer managed key costs more than the whole stack.' },
      { id: 'AwsSolutions-L1', reason: 'Functions use Node.js 22 explicitly; the BucketDeployment provider runtime is managed by CDK.' },
    ]);
    if (!this.node.tryGetContext('domainName')) {
      NagSuppressions.addResourceSuppressionsByPath(this, `/${this.stackName}/Distribution/Resource`, [
        { id: 'AwsSolutions-CFR4', reason: 'Default *.cloudfront.net certificate until a custom domain is configured (context domainName); with a domain the viewer minimum protocol is TLSv1.2_2021.' },
      ]);
    }
    NagSuppressions.addStackSuppressions(this, [
      { id: 'AwsSolutions-IAM5', reason: 'Wildcards come from CDK grants scoped to this stack: DynamoDB <table>/index/* (GSI queries), Lambda <function>:* (invoke versions), BucketDeployment S3 object keys + CloudFront invalidation (CDK-managed), and bedrock foundation-model in every region a cross-region inference profile can route to.' },
    ]);
    void fns;
  }
}
