// Pieces used by both the main stack (Bangkok) and the agents stack (AgentCore region).
import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import path from 'node:path';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import { ROOT } from './config.js';

/**
 * AWS SDK clients that every Node.js 22 Lambda runtime already ships. Everything else (the AgentCore client,
 * credential providers, SigV4 signer) is bundled, because the runtime's copy can be older than the API we call.
 */
export const RUNTIME_PROVIDED_SDK = [
  '@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb', '@aws-sdk/client-secrets-manager', '@aws-sdk/client-bedrock-runtime',
  '@aws-sdk/client-lambda', '@aws-sdk/client-s3', '@aws-sdk/client-ssm', '@aws-sdk/client-connect',
];

export interface FnOptions {
  description: string; memory?: number; timeout?: number; env?: Record<string, string>; functionName?: string;
}

/** Node.js 22 / arm64 Lambda from backend/src/handlers/<entry>, with a 30-day log group. */
export function nodeFn(scope: Construct, id: string, entry: string, env: Record<string, string>, opts: FnOptions) {
  const logGroup = new logs.LogGroup(scope, `${id}Logs`, { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY });
  return new nodejs.NodejsFunction(scope, id, {
    description: opts.description,
    ...(opts.functionName ? { functionName: opts.functionName } : {}),
    entry: path.join(ROOT, 'backend', 'src', 'handlers', entry),
    projectRoot: ROOT,
    depsLockFilePath: path.join(ROOT, 'package-lock.json'),
    runtime: lambda.Runtime.NODEJS_22_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: opts.memory ?? 256,
    timeout: Duration.seconds(opts.timeout ?? 15),
    logGroup,
    environment: { ...env, ...(opts.env || {}) },
    bundling: {
      format: nodejs.OutputFormat.ESM, target: 'node22', minify: true, sourceMap: true,
      externalModules: RUNTIME_PROVIDED_SDK,
      banner: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);",
    },
  });
}

/** The LINE agent guardrail. Created in each region that runs the agents (Bedrock guardrails are regional). */
export function lineAgentGuardrail(scope: Construct, name: string) {
  const guardrail = new bedrock.CfnGuardrail(scope, 'Guardrail', {
    name: `${name}-line-agent`,
    description: 'LINE agent: no medical advice, mask personal data in answers, content filters.',
    blockedInputMessaging: 'ขออภัยค่ะ ตอบข้อความนี้ไม่ได้ ถ้าต้องการจองผู้ช่วยหรือสอบถามบริการ พิมพ์บอกได้เลยค่ะ (ฉุกเฉินโทร 1669)',
    blockedOutputsMessaging: 'ขออภัยค่ะ เราให้คำแนะนำทางการแพทย์ไม่ได้ กรุณาสอบถามแพทย์หรือเภสัชกร ถ้าต้องการให้ผู้ช่วยพาไปพบแพทย์ บอกวันและสถานที่ได้เลยค่ะ',
    contentPolicyConfig: {
      filtersConfig: [
        ...['SEXUAL', 'VIOLENCE', 'HATE', 'INSULTS', 'MISCONDUCT'].map((type) => ({ type, inputStrength: 'HIGH', outputStrength: 'HIGH' })),
        { type: 'PROMPT_ATTACK', inputStrength: 'HIGH', outputStrength: 'NONE' },
      ],
    },
    topicPolicyConfig: {
      topicsConfig: [{
        name: 'MedicalAdvice', type: 'DENY',
        definition: 'Giving medical diagnosis, medication or dosage advice, or treatment recommendations for symptoms or illnesses.',
        examples: ['ควรกินยาอะไรดี', 'อาการแบบนี้เป็นโรคอะไร', 'ยาความดันกินกี่เม็ด', 'What dose of paracetamol should she take?'],
        // Health facts in a booking ("แม่เป็นเบาหวาน") must reach the model, so the topic is enforced on
        // answers; questions are refused in code before the model is called (agent/policy.js).
        inputEnabled: false, outputEnabled: true, outputAction: 'BLOCK',
      }],
    },
    sensitiveInformationPolicyConfig: {
      // Phone/email must reach the booking tool unchanged, so masking applies to the model's answers only.
      piiEntitiesConfig: ['PHONE', 'EMAIL'].map((type) => ({ type, action: 'ANONYMIZE', inputEnabled: false, outputEnabled: true, outputAction: 'ANONYMIZE' })),
      regexesConfig: [{
        name: 'ThaiNationalId', description: 'Thai 13-digit national ID (with or without dashes/spaces)',
        pattern: '\\b\\d[- ]?\\d{4}[- ]?\\d{5}[- ]?\\d{2}[- ]?\\d\\b', action: 'ANONYMIZE', inputEnabled: false, outputEnabled: true, outputAction: 'ANONYMIZE',
      }],
    },
  });
  const version = new bedrock.CfnGuardrailVersion(scope, 'GuardrailVersion', { guardrailIdentifier: guardrail.attrGuardrailId, description: 'deployed by CDK' });
  return { guardrail, version };
}

/** Fixed names shared by the stacks, so neither needs a cross-region reference to the other. */
export const agentNames = (name: string) => ({
  configParam: `/${name}/agentcore/config`,
  runtime: (role: string) => `${name}_${role}`,           // AgentCore names: letters, digits, underscore
  schedulerFunction: `${name}-scheduler`,
  table: `${name}-data`,
  secret: (s: string) => `${name}/${s}`,
});
