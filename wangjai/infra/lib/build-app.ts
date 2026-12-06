import { App, Aspects, Tags } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { EdgeStack } from './edge-stack.js';
import { MainStack } from './main-stack.js';
import { AgentsStack } from './agents-stack.js';
import { loadBrand, stackBase } from './config.js';

/**
 * Context (cdk.json or -c): alertEmail, domainName, bedrockModelId, bedrockReviewerModelId, nag (true/false),
 * enableAgentCore (default true), agentCoreRegion (default ap-southeast-1), agentCoreMemory / agentCorePolicy /
 * transactionSearch (default true), agentCoreEvaluation (default false), analyticsCatalog (default true),
 * connectInstanceArn (Amazon Connect instance for Wangjai Assure calls; optional).
 */
export function buildApp(app: App) {
  const brand = loadBrand();
  const base = stackBase(brand);                     // "Wangjai"
  const name = base.toLowerCase();                   // "wangjai"
  const ctx = (k: string) => (app.node.tryGetContext(k) as string | undefined) || undefined;
  const flag = (k: string, dflt: boolean) => { const v = ctx(k); return v === undefined ? dflt : v !== 'false'; };
  const account = process.env.CDK_DEFAULT_ACCOUNT;
  const region = brand.region || 'ap-southeast-7';
  const bedrockModelId = ctx('bedrockModelId') || 'REPLACE_WITH_BEDROCK_INFERENCE_PROFILE_ID';
  const bedrockReviewerModelId = ctx('bedrockReviewerModelId') || bedrockModelId;
  const agentCoreRegion = flag('enableAgentCore', true) ? (ctx('agentCoreRegion') || 'ap-southeast-1') : undefined;

  const edge = new EdgeStack(app, `${base}Edge`, {
    env: { account, region: 'us-east-1' }, crossRegionReferences: true,
    name, domainName: ctx('domainName'), alertEmail: ctx('alertEmail'),
    description: `${brand.brandEn}: CloudFront WAF, certificate, budget (us-east-1)`,
  });
  const main = new MainStack(app, base, {
    env: { account, region }, crossRegionReferences: true,
    name, brand, webAclArn: edge.webAclArn, certificate: edge.certificate, domainName: ctx('domainName'), alertEmail: ctx('alertEmail'),
    bedrockModelId, bedrockReviewerModelId, agentCoreRegion, analyticsCatalog: flag('analyticsCatalog', true),
    connectInstanceArn: ctx('connectInstanceArn'),
    description: `${brand.brandEn}: booking site, back office and LINE agent`,
  });
  // No cross-region references: both stacks use fixed names (shared.ts agentNames), so main deploys first.
  const agents = agentCoreRegion ? new AgentsStack(app, `${base}Agents`, {
    env: { account, region: agentCoreRegion },
    name, brand, dataRegion: region, bedrockModelId, bedrockReviewerModelId, domainName: ctx('domainName'),
    memory: flag('agentCoreMemory', true), policyEngine: flag('agentCorePolicy', true),
    transactionSearch: flag('transactionSearch', true), evaluation: flag('agentCoreEvaluation', false),
    description: `${brand.brandEn}: agent team on Amazon Bedrock AgentCore (runtimes, gateways, memory, policy)`,
  }) : undefined;
  agents?.addStackDependency(main);
  Tags.of(app).add('app', name);
  if (String(app.node.tryGetContext('nag')) !== 'false') Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
  return { edge, main, agents };
}
