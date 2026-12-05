// Assertions on the synthesized templates (bundling skipped for speed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template, Match, Annotations } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/build-app.js';
import { bedrockModelArns } from '../lib/config.js';

function synth(context: Record<string, unknown> = {}) {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [], bedrockModelId: 'apac.example-model-v1:0', alertEmail: 'owner@example.com', ...context } });
  const { edge, main } = buildApp(app);
  return { app, edge, main, t: Template.fromStack(main), e: Template.fromStack(edge) };
}
const { main, t, e } = synth();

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

test('IAM: only the agent may call Bedrock, and only the configured model + guardrail', () => {
  const all = Object.entries(t.findResources('AWS::IAM::Policy'));
  const bedrockUsers = all.filter(([, p]) => JSON.stringify(p.Properties.PolicyDocument).includes('bedrock:')).map(([id]) => id);
  assert.equal(bedrockUsers.length, 1);
  assert.match(bedrockUsers[0], /^LineAgentFn/);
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
