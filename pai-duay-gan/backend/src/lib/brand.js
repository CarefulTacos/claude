// Brand values. In Lambda they come from env (set by CDK from brand.config.json);
// the dev server and tests pass the parsed brand.config.json.
export function brandFromEnv(env = process.env) {
  return {
    brandTh: env.BRAND_TH || 'วางใจ',
    brandEn: env.BRAND_EN || 'Wangjai',
    lineId: env.BRAND_LINE_ID || '@wangjai',
    lineUrl: env.BRAND_LINE_URL || 'https://line.me/R/ti/p/' + encodeURIComponent(env.BRAND_LINE_ID || '@wangjai'),
    website: env.BRAND_WEBSITE || '',
    ownerPhone: env.BRAND_OWNER_PHONE || '',
    bookingPrefix: env.BRAND_BOOKING_PREFIX || 'WJ',
  };
}
