// Assertions on the synthesized templates (bundling skipped for speed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template, Match, Annotations } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/build-app.js';
import { bedrockModelArns } from '../lib/config.js';

function synth(context: Record<string, unknown> = {}) {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [], bedrockModelId: 'apac.example-model-v1:0', alertEmail: 'owner@example.com', ...context } });
  const { edge, main, agents } = buildApp(app);
  return { app, edge, main, agents, t: Template.fromStack(main), e: Template.fromStack(edge), a: agents ? Template.fromStack(agents) : undefined };
}
const { main, agents, t, e, a: aMaybe } = synth({ bedrockReviewerModelId: 'apac.other-model-v2:0' });
const a = aMaybe!;

test('site bucket is private, encrypted, TLS-only; CloudFront uses OAC', () => {
  t.hasResourceProperties('AWS::S3::Bucket', {
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    BucketEncryption: Match.anyValue(), VersioningConfiguration: { Status: 'Enabled' },
  });
  for (const b of Object.values(t.findResources('AWS::S3::Bucket'))) {
    assert.equal(b.Properties.PublicAccessBlockConfiguration.RestrictPublicBuckets, true);
    assert.equal(b.Properties.WebsiteConfiguration, undefined, 'no public website hosting');
  }
  t.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
  const policies = Object.values(t.findResources('AWS::S3::BucketPolicy')).map((p) => JSON.stringify(p.Properties.PolicyDocument));
  assert.ok(policies.some((p) => p.includes('cloudfront.amazonaws.com') && p.includes('AWS:SourceArn')), 'bucket readable only by this distribution');
  assert.ok(policies.every((p) => !p.includes('"Principal":"*","Action":"s3:GetObject"')));
});

test('CloudFront routes /api/*, /webhooks/*, /admin/* and attaches the WAF', () => {
  const d = Object.values(t.findResources('AWS::CloudFront::Distribution'))[0].Properties.DistributionConfig;
  assert.deepEqual(d.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern).sort(), ['/admin/*', '/api/*', '/webhooks/*']);
  assert.ok(d.WebACLId, 'WAF attached');
  const api = d.Origins.find((o: { OriginCustomHeaders?: unknown[] }) => o.OriginCustomHeaders);
  assert.match(JSON.stringify(api.OriginCustomHeaders), /X-Origin-Verify.*resolve:secretsmanager/);
});

test('DynamoDB: on-demand, PITR, TTL, encryption, GSIs, retained', () => {
  t.hasResource('AWS::DynamoDB::Table', {
    Properties: {
      BillingMode: 'PAY_PER_REQUEST', PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true }, SSESpecification: { SSEEnabled: true },
      DeletionProtectionEnabled: true, GlobalSecondaryIndexes: Match.arrayWith([Match.objectLike({ IndexName: 'GSI1' }), Match.objectLike({ IndexName: 'GSI2' })]),
    },
    DeletionPolicy: 'Retain',
  });
});

test('Bedrock guardrail: medical-advice topic denied, PII masked in outputs only, content filters', () => {
  t.hasResourceProperties('AWS::Bedrock::Guardrail', {
    TopicPolicyConfig: { TopicsConfig: [Match.objectLike({ Name: 'MedicalAdvice', Type: 'DENY', OutputEnabled: true })] },
    SensitiveInformationPolicyConfig: {
      PiiEntitiesConfig: Match.arrayWith([Match.objectLike({ Type: 'PHONE', OutputAction: 'ANONYMIZE', InputEnabled: false }), Match.objectLike({ Type: 'EMAIL', OutputAction: 'ANONYMIZE' })]),
      RegexesConfig: [Match.objectLike({ Name: 'ThaiNationalId', OutputAction: 'ANONYMIZE' })],
    },
    ContentPolicyConfig: { FiltersConfig: Match.arrayWith([Match.objectLike({ Type: 'PROMPT_ATTACK' })]) },
  });
  t.resourceCountIs('AWS::Bedrock::GuardrailVersion', 1);
});

const rolePolicies = (fnPrefix: string) => Object.entries(t.findResources('AWS::IAM::Policy'))
  .filter(([id]) => id.startsWith(fnPrefix)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement);

test('IAM: only the public API (staff portal), the LINE agent and the scheduler call Bedrock, only the configured models + guardrail', () => {
  const all = Object.entries(t.findResources('AWS::IAM::Policy'));
  const bedrockUsers = all.filter(([, p]) => /"bedrock:/.test(JSON.stringify(p.Properties.PolicyDocument))).map(([id]) => id.replace(/ServiceRole.*/, ''));
  assert.deepEqual(bedrockUsers.sort(), ['ApiFn', 'LineAgentFn', 'SchedulerFn']);
  const st = rolePolicies('LineAgentFn');
  const invoke = st.find((s: { Sid?: string }) => s.Sid === 'BedrockConverseConfiguredModelOnly');
  assert.equal(invoke.Action, 'bedrock:InvokeModel');
  assert.match(JSON.stringify(invoke.Resource), /inference-profile\/apac\.example-model-v1:0/);
  assert.match(JSON.stringify(invoke.Resource), /foundation-model\/example-model-v1:0/);
  assert.ok(!JSON.stringify(invoke.Resource).includes('foundation-model/*'));
  const gr = st.find((s: { Sid?: string }) => s.Sid === 'BedrockGuardrail');
  assert.equal(gr.Action, 'bedrock:ApplyGuardrail');
  assert.match(JSON.stringify(gr.Resource), /GuardrailArn/);
});

test('IAM: LINE webhook cannot touch the table or the admin/Opn secrets; only the admin function reads the admin secret', () => {
  const hook = JSON.stringify(rolePolicies('LineWebhookFn'));
  assert.ok(!hook.includes('dynamodb:'), 'no table access');
  assert.ok(hook.includes('lambda:InvokeFunction'));
  assert.ok(!hook.includes('AdminSecret') && !hook.includes('OpnSecret'));
  const readers = Object.entries(t.findResources('AWS::IAM::Policy')).filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes('AdminSecret')).map(([id]) => id);
  assert.deepEqual(readers.map((id) => id.replace(/ServiceRole.*/, '')), ['AdminFn']);
  assert.ok(!JSON.stringify(rolePolicies('ApiFn')).includes('OpnSecret'));
});

test('Lambdas: Node.js 22, arm64, 30-day logs, alarms on errors', () => {
  const fns = Object.values(t.findResources('AWS::Lambda::Function')).filter((f) => f.Properties.Runtime === 'nodejs22.x');
  assert.equal(fns.length, 6);
  for (const f of fns) assert.deepEqual(f.Properties.Architectures, ['arm64']);
  for (const lg of Object.values(t.findResources('AWS::Logs::LogGroup'))) assert.equal(lg.Properties.RetentionInDays, 30);
  assert.ok(Object.keys(t.findResources('AWS::CloudWatch::Alarm')).length >= 7);
  t.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'owner@example.com' });
});

test('Schedules in Asia/Bangkok: 19:00 reminders, 07:00 digest, payment expiry, post-visit, follow-ups, approval reminders', () => {
  const s = Object.values(t.findResources('AWS::Scheduler::Schedule')).map((x) => x.Properties);
  const by = Object.fromEntries(s.map((p) => [JSON.parse(p.Target.Input).job, p]));
  assert.equal(by.reminders.ScheduleExpression, 'cron(0 19 * * ? *)');
  assert.equal(by.digest.ScheduleExpression, 'cron(0 7 * * ? *)');
  assert.ok(by['payment-expiry'] && by['post-visit'] && by.followups && by.approvals);
  for (const p of s) assert.equal(p.ScheduleExpressionTimezone, 'Asia/Bangkok');
});

test('edge stack (us-east-1): CloudFront WAF with managed rules + rate limits, $20/$50 budget alerts', () => {
  e.hasResourceProperties('AWS::WAFv2::WebACL', {
    Scope: 'CLOUDFRONT',
    Rules: Match.arrayWith([
      Match.objectLike({ Name: 'RateLimitBookings', Statement: { RateBasedStatement: Match.objectLike({ AggregateKeyType: 'IP' }) } }),
      Match.objectLike({ Name: 'RateLimitWebhooks' }),
      Match.objectLike({ Name: 'AWSManagedRulesCommonRuleSet' }),
    ]),
  });
  const b = Object.values(e.findResources('AWS::Budgets::Budget'))[0].Properties;
  assert.equal(b.Budget.BudgetLimit.Amount, 50);
  assert.deepEqual(b.NotificationsWithSubscribers.map((n: { Notification: { Threshold: number } }) => n.Notification.Threshold).sort((x: number, y: number) => x - y), [40, 100, 100]);
});

test('cdk-nag AwsSolutions: no unsuppressed errors', () => {
  const errors = Annotations.fromStack(main).findError('*', Match.stringLikeRegexp('AwsSolutions-.*'));
  assert.deepEqual(errors.map((x) => x.entry.data), []);
});

test('bedrockModelArns handles profiles and plain model ids', () => {
  assert.deepEqual(bedrockModelArns('global.vendor.model-x', 'ap-southeast-7', '123'), ['arn:aws:bedrock:ap-southeast-7:123:inference-profile/global.vendor.model-x', 'arn:aws:bedrock:*::foundation-model/vendor.model-x']);
  assert.equal(bedrockModelArns('vendor.model-y', 'ap-southeast-7', '123')[0], 'arn:aws:bedrock:ap-southeast-7::foundation-model/vendor.model-y');
});

// ---------- agent team, AgentCore, Amazon Quick prep ----------

test('main stack: agent team env, AgentCore config read + runtime invoke (own runtimes only), owner brief queue', () => {
  const env = (id: string) => Object.entries(t.findResources('AWS::Lambda::Function')).find(([k]) => k.startsWith(id))![1].Properties.Environment.Variables;
  for (const id of ['ApiFn', 'LineAgentFn', 'SchedulerFn']) {
    const v = env(id);
    assert.equal(v.AGENTCORE_CONFIG_PARAM, '/wangjai/agentcore/config');
    assert.equal(v.AGENTCORE_REGION, 'ap-southeast-1');
    assert.equal(v.BEDROCK_REVIEWER_MODEL_ID, 'apac.other-model-v2:0');
    const st = JSON.stringify(rolePolicies(id));
    assert.match(st, /bedrock-agentcore:InvokeAgentRuntime/);
    assert.match(st, /runtime\/wangjai_\*/);
    assert.match(st, /parameter\/wangjai\/agentcore\/config/);
    assert.match(st, /inference-profile\/apac\.other-model-v2:0/, 'reviewer model allowed');
  }
  assert.match(env('SchedulerFn').ANALYTICS_BUCKET.Ref, /AnalyticsBucket/);
  assert.equal(Object.values(t.findResources('AWS::Lambda::Function')).filter((f) => f.Properties.FunctionName === 'wangjai-scheduler').length, 1);
  for (const id of ['ApiFn', 'AdminFn', 'LineAgentFn', 'PaymentWebhookFn']) {
    assert.match(JSON.stringify(env(id).SCHEDULER_FUNCTION_ARN), /function:wangjai-scheduler/);
    assert.match(JSON.stringify(rolePolicies(id)), /QueueOwnerBrief/);
  }
  assert.ok(!JSON.stringify(rolePolicies('LineWebhookFn')).includes('bedrock-agentcore'));
});

test('schedules: nightly audit 02:30 and analytics export 03:00', () => {
  const by = Object.fromEntries(Object.values(t.findResources('AWS::Scheduler::Schedule')).map((x) => [JSON.parse(x.Properties.Target.Input).job, x.Properties]));
  assert.equal(by.audit.ScheduleExpression, 'cron(30 2 * * ? *)');
  assert.equal(by.coordinate.ScheduleExpression, 'rate(15 minutes)');
  assert.equal(by.payroll.ScheduleExpression, 'cron(0 8 ? * MON *)');
  assert.equal(by.analyst.ScheduleExpression, 'cron(0 9 ? * WED *)');
  assert.equal(by.marketing.ScheduleExpression, 'cron(0 10 ? * THU *)');
  assert.equal(by['manager-check'].ScheduleExpression, 'rate(1 hour)');
  assert.equal(by.manager.ScheduleExpression, 'cron(10 7 * * ? *)');
  assert.equal(by['analytics-export'].ScheduleExpression, 'cron(0 3 * * ? *)');
  assert.equal(by.assure.ScheduleExpression, 'rate(15 minutes)');
  assert.equal(by.tiers.ScheduleExpression, 'cron(40 1 * * ? *)');
});

test('CloudFront: portal/tracking token header reaches the API; only our own pages may ask for location', () => {
  const orp = Object.values(t.findResources('AWS::CloudFront::OriginRequestPolicy'))[0].Properties.OriginRequestPolicyConfig;
  assert.ok(orp.HeadersConfig.Headers.includes('X-Access-Token'));
  const pols = Object.values(t.findResources('AWS::CloudFront::ResponseHeadersPolicy')).map((x) => JSON.stringify(x.Properties));
  for (const p of pols) assert.match(p, /geolocation=\(self\)/);
});

test('CloudFront: /staff and /track (family tracking page) redirect to their folder pages', () => {
  const code = JSON.stringify(Object.values(t.findResources('AWS::CloudFront::Function')).map((x) => x.Properties.FunctionCode));
  assert.match(code, /'\/staff'/);
  assert.match(code, /'\/track'/);
});

test('Amazon Quick prep: private analytics bucket, Glue tables match the export schema, Athena workgroup', async () => {
  const schema = (await import('../../backend/src/scheduler/analytics-schema.json', { with: { type: 'json' } })).default as unknown as Record<string, { daily: boolean; columns: Record<string, string> }>;
  const tables = Object.values(t.findResources('AWS::Glue::Table')).map((x) => x.Properties.TableInput);
  assert.deepEqual(tables.map((x) => x.Name).sort(), ['approvals', 'audit', 'bookings', 'chats']);
  for (const tb of tables) {
    assert.deepEqual(tb.StorageDescriptor.Columns.map((c: { Name: string }) => c.Name), Object.keys(schema[tb.Name].columns));
    assert.equal(tb.PartitionKeys.length, schema[tb.Name].daily ? 1 : 0);
  }
  const cols = JSON.stringify(tables);
  for (const pii of ['booker_name', 'booker_phone', 'pickup_address', 'health_notes', 'line_user_id', 'elder_name']) assert.ok(!cols.includes(pii), pii);
  t.hasResourceProperties('AWS::Athena::WorkGroup', { WorkGroupConfiguration: Match.objectLike({ EnforceWorkGroupConfiguration: true }) });
  const sched = rolePolicies('SchedulerFn');
  assert.ok(sched.some((x: { Action: string | string[] }) => JSON.stringify(x.Action).includes('s3:PutObject')));
  assert.ok(!sched.some((x: { Action: string | string[] }) => JSON.stringify(x.Action).includes('s3:GetObject')), 'scheduler only writes the export');
});

test('agents stack: 11 NODE_22 runtimes, each with its own role and only its own gateway', () => {
  assert.equal(agents!.region, 'ap-southeast-1');
  const rts = Object.values(a.findResources('AWS::BedrockAgentCore::Runtime')).map((x) => x.Properties);
  assert.deepEqual(rts.map((r) => r.EnvironmentVariables.AGENT_ROLE).sort(), ['analyst', 'auditor', 'bookkeeper', 'concierge', 'coordinator', 'manager', 'marketer', 'owner_brief', 'recruiter', 'reviewer', 'trainer']);
  for (const r of rts) {
    assert.equal(r.AgentRuntimeArtifact.CodeConfiguration.Runtime, 'NODE_22');
    assert.deepEqual(r.AgentRuntimeArtifact.CodeConfiguration.EntryPoint, ['main.mjs']);
    assert.match(r.AgentRuntimeName, /^wangjai_[a-z_]+$/);
  }
  const byRole = Object.fromEntries(rts.map((r) => [r.EnvironmentVariables.AGENT_ROLE, r]));
  assert.equal(byRole.reviewer.EnvironmentVariables.MODEL_ID, 'apac.other-model-v2:0', 'reviewer runs on a different model');
  assert.equal(byRole.concierge.EnvironmentVariables.MODEL_ID, 'apac.example-model-v1:0');
  assert.ok(byRole.concierge.EnvironmentVariables.MEMORY_ID, 'concierge has memory');
  assert.equal(byRole.reviewer.EnvironmentVariables.MEMORY_ID, undefined);
  assert.equal(byRole.auditor.EnvironmentVariables.GATEWAY_URL, undefined, 'auditor has no tools');
  const pol = Object.entries(a.findResources('AWS::IAM::Policy'));
  const gwOf = (role: string) => pol.filter(([id]) => id.startsWith(role)).flatMap(([, p]) => p.Properties.PolicyDocument.Statement).filter((x: { Sid?: string }) => x.Sid === 'OwnGatewayOnly');
  assert.match(JSON.stringify(gwOf('ReviewerRuntimeRole')), /ReviewerToolsGateway/);
  assert.ok(!JSON.stringify(gwOf('ReviewerRuntimeRole')).includes('ConciergeToolsGateway'));
  assert.equal(gwOf('AuditorRuntimeRole').length, 0);
  for (const role of ['trainer', 'coordinator', 'recruiter', 'bookkeeper', 'marketer', 'manager', 'analyst']) assert.equal(byRole[role].EnvironmentVariables.GATEWAY_URL, undefined, `${role} has no tools`);
  for (const id of ['TrainerRuntimeRole', 'ManagerRuntimeRole']) assert.equal(gwOf(id).length, 0);
  assert.ok(!JSON.stringify(pol).includes('"bedrock-agentcore:*"'));
});

test('agents stack: gateways (IAM for agents, Cognito OAuth for Quick), tool lists per role, policy engine LOG_ONLY', () => {
  const gws = Object.values(a.findResources('AWS::BedrockAgentCore::Gateway')).map((x) => x.Properties);
  const byName = Object.fromEntries(gws.map((g) => [g.Name, g]));
  assert.deepEqual(Object.keys(byName).sort(), ['wangjai-brief-tools', 'wangjai-concierge-tools', 'wangjai-owner-tools', 'wangjai-reviewer-tools']);
  for (const n of ['wangjai-brief-tools', 'wangjai-concierge-tools', 'wangjai-reviewer-tools']) assert.equal(byName[n].AuthorizerType, 'AWS_IAM');
  assert.equal(byName['wangjai-owner-tools'].AuthorizerType, 'CUSTOM_JWT');
  assert.match(JSON.stringify(byName['wangjai-owner-tools'].AuthorizerConfiguration), /cognito-idp.*openid-configuration/);
  for (const g of gws) assert.equal(g.PolicyEngineConfiguration.Mode, 'LOG_ONLY');
  const targets = Object.fromEntries(Object.values(a.findResources('AWS::BedrockAgentCore::GatewayTarget')).map((x) => [x.Properties.Name, x.Properties]));
  const toolNames = (n: string) => targets[n].TargetConfiguration.Mcp.Lambda.ToolSchema.InlinePayload.map((x: { Name: string }) => x.Name);
  assert.ok(toolNames('concierge-tools').includes('create_booking'));
  for (const n of ['reviewer-tools', 'brief-tools', 'owner-tools']) {
    for (const w of ['create_booking', 'cancel_booking', 'reschedule_booking', 'create_payment', 'link_booking']) assert.ok(!toolNames(n).includes(w), `${n} must not have ${w}`);
  }
  assert.ok(toolNames('owner-tools').every((x: string) => x.startsWith('owner_')));
  const schemas = JSON.stringify(targets);
  assert.ok(!schemas.includes('"Enum"') && !schemas.includes('AdditionalProperties'), 'gateway schema subset');
  a.hasResourceProperties('AWS::Cognito::UserPoolClient', { AllowedOAuthFlows: ['client_credentials'], GenerateSecret: true });
  a.resourceCountIs('AWS::BedrockAgentCore::PolicyEngine', 1);
  a.resourceCountIs('AWS::BedrockAgentCore::Evaluator', 0);
});

test('agents stack: tools Lambda reads the Bangkok table/secrets, publishes config, memory only for consenting customers', () => {
  const fn = Object.values(a.findResources('AWS::Lambda::Function')).find((f) => f.Properties.Runtime === 'nodejs22.x')!.Properties;
  assert.equal(fn.Environment.Variables.DATA_REGION, 'ap-southeast-7');
  assert.equal(fn.Environment.Variables.TABLE_NAME, 'wangjai-data');
  const st = JSON.stringify(Object.entries(a.findResources('AWS::IAM::Policy')).filter(([id]) => id.startsWith('AgentToolsFn')).map(([, p]) => p.Properties.PolicyDocument));
  assert.match(st, /dynamodb:ap-southeast-7:.*table\/wangjai-data/);
  assert.match(st, /secret:wangjai\/line-\*/);
  assert.ok(!st.includes('wangjai/admin'), 'no admin secret');
  const p = Object.values(a.findResources('AWS::SSM::Parameter'))[0].Properties;
  assert.equal(p.Name, '/wangjai/agentcore/config');
  for (const k of ['concierge', 'reviewer', 'owner_brief', 'auditor']) assert.match(JSON.stringify(p.Value), new RegExp(`\\\\"${k}\\\\"`));
  a.hasResourceProperties('AWS::BedrockAgentCore::Memory', { MemoryStrategies: [{ UserPreferenceMemoryStrategy: Match.objectLike({ Namespaces: ['/customers/{actorId}/'] }) }] });
  a.resourceCountIs('AWS::Bedrock::Guardrail', 1);
  a.resourceCountIs('AWS::XRay::TransactionSearchConfig', 1);
});

test('agents stack: cdk-nag clean; optional parts switch off; enableAgentCore=false keeps everything in direct mode', () => {
  const errors = Annotations.fromStack(agents!).findError('*', Match.stringLikeRegexp('AwsSolutions-.*'));
  assert.deepEqual(errors.map((x) => x.entry.data), []);
  const on = synth({ agentCoreEvaluation: 'true', agentCorePolicy: 'false', agentCoreMemory: 'false', transactionSearch: 'false', nag: 'false' }).a!;
  on.resourceCountIs('AWS::BedrockAgentCore::Evaluator', 1);
  on.resourceCountIs('AWS::BedrockAgentCore::OnlineEvaluationConfig', 1);
  on.resourceCountIs('AWS::BedrockAgentCore::PolicyEngine', 0);
  on.resourceCountIs('AWS::BedrockAgentCore::Memory', 0);
  on.resourceCountIs('AWS::XRay::TransactionSearchConfig', 0);
  const off = synth({ enableAgentCore: 'false', nag: 'false' });
  assert.equal(off.agents, undefined);
  const v = Object.entries(off.t.findResources('AWS::Lambda::Function')).find(([k]) => k.startsWith('LineAgentFn'))![1].Properties.Environment.Variables;
  assert.equal(v.AGENTCORE_CONFIG_PARAM, undefined);
  assert.ok(!JSON.stringify(off.t.findResources('AWS::IAM::Policy')).includes('bedrock-agentcore'));
});

test('Assure calls: no Connect permission by default; with connectInstanceArn only the scheduler may call, on that instance', () => {
  assert.ok(!JSON.stringify(t.findResources('AWS::IAM::Policy')).includes('connect:StartOutboundVoiceContact'));
  const arn = 'arn:aws:connect:ap-southeast-1:123456789012:instance/11111111-2222-3333-4444-555555555555';
  const w = synth({ connectInstanceArn: arn, nag: 'false' }).t;
  const users = Object.entries(w.findResources('AWS::IAM::Policy')).filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes('connect:StartOutboundVoiceContact'));
  assert.deepEqual(users.map(([id]) => id.replace(/ServiceRole.*/, '')), ['SchedulerFn']);
  assert.ok(JSON.stringify(users[0][1].Properties.PolicyDocument).includes(arn + '/contact/*'));
});
