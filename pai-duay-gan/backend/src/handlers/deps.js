// Dependencies for the Lambda functions (created once per container).
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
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
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const secrets = awsSecrets(new SecretsManagerClient({}), GetSecretValueCommand, env);
  const lambda = env.AGENT_FUNCTION_NAME ? new LambdaClient({}) : null;
  cached = (async () => ({
    env, brand, secrets,
    repo: dynamoRepo(doc, env.TABLE_NAME, { prefix: brand.bookingPrefix }),
    line: lineClient({ getToken: async () => (await secrets.line()).CHANNEL_ACCESS_TOKEN }),
    providers: makeProviders({ secrets }),
    bedrock: env.BEDROCK_MODEL_ID ? bedrockClient(new BedrockRuntimeClient({ region: env.BEDROCK_REGION || env.AWS_REGION }), ConverseCommand) : unavailableBedrock(),
    rateSalt: (await secrets.origin()).value || 'rl',
    siteUrl: env.SITE_URL || '',
    now: () => Date.now(),
    /** LINE webhook: hand the events to the agent function asynchronously and return 200 at once. */
    async runInBackground(_localFactory, payload) {
      if (!lambda) throw new Error('AGENT_FUNCTION_NAME not set');
      await lambda.send(new InvokeCommand({ FunctionName: env.AGENT_FUNCTION_NAME, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ kind: 'line-events', ...payload })) }));
    },
  }))();
  return cached;
}
