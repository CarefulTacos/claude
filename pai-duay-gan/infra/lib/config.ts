import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface Brand {
  brandTh: string; brandEn: string; lineId: string; lineUrl: string; website: string; ownerPhone: string; bookingPrefix: string; region: string;
}

export function loadBrand(): Brand {
  const b = JSON.parse(readFileSync(path.join(ROOT, 'brand.config.json'), 'utf8'));
  return { bookingPrefix: 'WJ', region: 'ap-southeast-7', ownerPhone: '', website: '', lineUrl: `https://line.me/R/ti/p/${encodeURIComponent(b.lineId)}`, ...b };
}

/** CloudFormation/AWS-safe name from the English brand, e.g. "Wangjai". */
export function stackBase(brand: Brand): string {
  const s = brand.brandEn.replace(/[^A-Za-z0-9]/g, '');
  return s ? s[0].toUpperCase() + s.slice(1) : 'Booking';
}

export const webDist = () => {
  const dir = path.join(ROOT, 'web', 'dist');
  if (!existsSync(path.join(dir, 'index.html'))) throw new Error('web/dist is missing: run `npm run build:web` in pai-duay-gan/ first');
  return dir;
};

/**
 * IAM resources for Bedrock Converse on the configured model.
 * Cross-region inference profiles ("apac.…", "global.…") need the profile ARN in this region
 * and the foundation model in every region the profile can route to.
 */
export function bedrockModelArns(modelId: string, region: string, account: string): string[] {
  const m = /^(us|eu|apac|jp|au|ca|global|us-gov)\.(.+)$/.exec(modelId);
  if (m) return [`arn:aws:bedrock:${region}:${account}:inference-profile/${modelId}`, `arn:aws:bedrock:*::foundation-model/${m[2]}`];
  if (modelId.startsWith('arn:')) return [modelId];
  return [`arn:aws:bedrock:${region}::foundation-model/${modelId}`, `arn:aws:bedrock:${region}:${account}:inference-profile/${modelId}`];
}
