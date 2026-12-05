import { App, Aspects, Tags } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { EdgeStack } from './edge-stack.js';
import { MainStack } from './main-stack.js';
import { loadBrand, stackBase } from './config.js';

/** Context (cdk.json or -c): alertEmail, domainName, bedrockModelId, nag (true/false). */
export function buildApp(app: App) {
  const brand = loadBrand();
  const base = stackBase(brand);                     // "Wangjai"
  const name = base.toLowerCase();                   // "wangjai"
  const ctx = (k: string) => (app.node.tryGetContext(k) as string | undefined) || undefined;
  const account = process.env.CDK_DEFAULT_ACCOUNT;

  const edge = new EdgeStack(app, `${base}Edge`, {
    env: { account, region: 'us-east-1' }, crossRegionReferences: true,
    name, domainName: ctx('domainName'), alertEmail: ctx('alertEmail'),
    description: `${brand.brandEn}: CloudFront WAF, certificate, budget (us-east-1)`,
  });
  const main = new MainStack(app, base, {
    env: { account, region: brand.region || 'ap-southeast-7' }, crossRegionReferences: true,
    name, brand, webAclArn: edge.webAclArn, certificate: edge.certificate, domainName: ctx('domainName'), alertEmail: ctx('alertEmail'),
    bedrockModelId: ctx('bedrockModelId') || 'REPLACE_WITH_BEDROCK_INFERENCE_PROFILE_ID',
    description: `${brand.brandEn}: booking site, back office and LINE agent`,
  });
  Tags.of(app).add('app', name);
  if (String(app.node.tryGetContext('nag')) !== 'false') Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
  return { edge, main };
}
