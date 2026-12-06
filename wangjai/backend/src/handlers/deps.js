// Dependencies for the Lambda functions (created once per container).
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { directAgents } from '../agent/team.js';
import { instrumentAgents } from '../lib/agent-health.js';
import { agentCoreBrain } from '../agentcore/brain.js';
import { agentCoreAgents, runtimeInvoker, loadAgentCoreConfig } from '../agentcore/client.js';
import { dynamoRepo } from '../repo/dynamo.js';
import { awsSecrets } from '../lib/secrets.js';
import { lineClient } from '../lib/line.js';
import { brandFromEnv } from '../lib/brand.js';
import { makeProviders } from '../payments/index.js';
import { bedrockClient, unavailableBedrock } from '../agent/bedrock.js';

let cached;
export function awsDeps() {
  if (cached) return cached;
  const env = process.env;
  const brand = brandFromEnv(env);
  // DATA_REGION: the gateway tools Lambda runs in the AgentCore region but reads the main region's data.
  const dataRegion = env.DATA_REGION ? { region: env.DATA_REGION } : {};
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient(dataRegion), { marshallOptions: { removeUndefinedValues: true } });
  const secrets = awsSecrets(new SecretsManagerClient(dataRegion), GetSecretValueCommand, env);
  const lambda = env.AGENT_FUNCTION_NAME ? new LambdaClient({}) : null;
  const schedulerLambda = env.SCHEDULER_FUNCTION_ARN ? new LambdaClient(dataRegion) : null;
  const bedrock = env.BEDROCK_MODEL_ID ? bedrockClient(new BedrockRuntimeClient({ region: env.BEDROCK_REGION || env.AWS_REGION }), ConverseCommand) : unavailableBedrock();
  const guardrail = env.BEDROCK_GUARDRAIL_ID ? { id: env.BEDROCK_GUARDRAIL_ID, version: env.BEDROCK_GUARDRAIL_VERSION } : null;
  const queueJob = schedulerLambda ? async (job, payload = {}) => {
    await schedulerLambda.send(new InvokeCommand({ FunctionName: env.SCHEDULER_FUNCTION_ARN, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ ...payload, job })) }));
  } : null;
  cached = (async () => {
    // Agent team: on AgentCore when the agents stack published its config, otherwise inside this Lambda.
    const ac = env.AGENTCORE_CONFIG_PARAM
      ? await loadAgentCoreConfig(new SSMClient({ region: env.AGENTCORE_REGION || env.AWS_REGION }), GetParameterCommand, env.AGENTCORE_CONFIG_PARAM)
      : null;
    const invoke = ac ? runtimeInvoker(new BedrockAgentCoreClient({ region: ac.region || env.AGENTCORE_REGION }), InvokeAgentRuntimeCommand) : null;
    const direct = env.BEDROCK_MODEL_ID ? directAgents({ bedrock, brand, modelId: env.BEDROCK_MODEL_ID, reviewerModelId: env.BEDROCK_REVIEWER_MODEL_ID, guardrail }) : null;
    const repo = dynamoRepo(doc, env.TABLE_NAME, { prefix: brand.bookingPrefix });
    // Every agent call is counted for the manager agent (lib/agent-health.js).
    const agents = instrumentAgents(ac ? agentCoreAgents({ invoke, arns: ac }) : direct, repo);
    const slipReader = direct ? instrumentAgents(direct, repo) : null;
    const s3 = env.ANALYTICS_BUCKET ? new S3Client(env.ANALYTICS_REGION ? { region: env.ANALYTICS_REGION } : {}) : null;
    return {
    env, brand, secrets, agents, repo,
    ...(ac && env.AGENTCORE_CONCIERGE !== 'off' ? { brain: agentCoreBrain({ invoke, arn: ac.concierge }) } : {}),
    // Payment slip images are read in this region only (never sent to AgentCore, never stored).
    ...(slipReader ? { readSlip: (image) => slipReader.staff('bookkeeper', 'slip', { image }) } : {}),
    /** Background jobs (owner brief, family report, applicant screening) run in the scheduler Lambda, asynchronously. */
    ...(queueJob ? { queueJob, queueOwnerBrief: (approvalId) => queueJob('owner-brief', { approvalId }) } : {}),
    ...(s3 ? { analytics: { put: (key, body) => s3.send(new PutObjectCommand({ Bucket: env.ANALYTICS_BUCKET, Key: `${env.ANALYTICS_PREFIX || 'wangjai'}/${key}`, Body: body, ContentType: 'application/x-ndjson', ServerSideEncryption: 'AES256' })) } } : {}),
    line: lineClient({ getToken: async () => (await secrets.line()).CHANNEL_ACCESS_TOKEN }),
    providers: makeProviders({ secrets }),
    bedrock,
    rateSalt: (await secrets.origin()).value || 'rl',
    siteUrl: env.SITE_URL || '',
    now: () => Date.now(),
    /** Assure voice calls (settings.assure_caller = 'connect'). The SDK ships with the Lambda runtime; loaded only when used. */
    connectStart: async (params) => {
      const { ConnectClient, StartOutboundVoiceContactCommand } = await import('@aws-sdk/client-connect');
      return new ConnectClient(env.CONNECT_REGION ? { region: env.CONNECT_REGION } : {}).send(new StartOutboundVoiceContactCommand(params));
    },
    /** LINE webhook: hand the events to the agent function asynchronously and return 200 at once. */
    async runInBackground(_localFactory, payload) {
      if (!lambda) throw new Error('AGENT_FUNCTION_NAME not set');
      await lambda.send(new InvokeCommand({ FunctionName: env.AGENT_FUNCTION_NAME, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ kind: 'line-events', ...payload })) }));
    },
    };
  })();
  return cached;
}
