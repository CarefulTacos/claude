// Wangjai Assure (วางใจ แอสชัวร์): the daily check-in subscription. Single source of the plans and prices,
// read by the backend (billing, escalation timing, dispatch fees) and by the website (assure.html, index.html).
// Prices in THB. Annual = 10 × monthly (2 months free). Onboarding is one-off (waived on Signature).

export const ASSURE_ONBOARDING_FEE = 1500;
export const ASSURE_DISPATCH_FEE = 1200;      // per call-out in Bangkok beyond the plan's included dispatches
export const ASSURE_ANNUAL_MONTHS = 10;
export const ASSURE_CONSENT_VERSION = 'assure-2026-12';

export const ASSURE_PLANS = Object.freeze([
  {
    key: 'essential', name: 'Assure Essential', nameTh: 'เอสเซนเชียล', monthly: 690,
    checkins_per_day: 1, escalate_after_h: 24, max_people: 1, contacts: 2, dispatch_included: 0, escort_discount_pct: 0,
    senior_dispatch: false, onboarding_waived: false,
    features: {
      th: ['เช็กอินทาง LINE วันละ 1 ครั้ง', 'ไม่ตอบภายใน 24 ชม. → AI โทรหา', 'ผู้ติดต่อฉุกเฉิน 2 ท่าน', 'ส่งผู้ช่วยไปที่บ้าน ครั้งละ ฿1,200 (กรุงเทพฯ)'],
      en: ['1 LINE check-in a day', 'No reply in 24 h → AI phone call', '2 emergency contacts', 'Home visit by an assistant ฿1,200 per call-out (Bangkok)'],
    },
  },
  {
    key: 'premium', name: 'Assure Premium', nameTh: 'พรีเมียม', monthly: 1490,
    checkins_per_day: 2, escalate_after_h: 6, max_people: 1, contacts: 3, dispatch_included: 1, escort_discount_pct: 10,
    senior_dispatch: false, onboarding_waived: false, weekly_call: true, monthly_summary: true,
    features: {
      th: ['เช็กอินวันละ 2 ครั้ง', 'ไม่ตอบภายใน 6 ชม. → AI โทรหา', 'โทรคุยเป็นเพื่อนสัปดาห์ละครั้ง', 'สรุปรายเดือนถึงครอบครัว', 'ส่งผู้ช่วยฟรี 1 ครั้ง/เดือน', 'ลดค่าบริการพาไปทุกธุระ 10%'],
      en: ['2 check-ins a day', 'No reply in 6 h → AI phone call', 'Weekly friendly call', 'Monthly summary for family', '1 home visit a month included', '10% off escort bookings'],
    },
  },
  {
    key: 'signature', name: 'Assure Signature', nameTh: 'ซิกเนเจอร์', monthly: 3900,
    checkins_per_day: 2, escalate_after_h: 3, max_people: 2, contacts: 4, dispatch_included: 2, escort_discount_pct: 15,
    senior_dispatch: true, onboarding_waived: true, weekly_call: true, monthly_summary: true, quarterly_visit: true,
    features: {
      th: ['ดูแลได้ 2 ท่านในบ้านเดียวกัน', 'ไม่ตอบภายใน 3 ชม. → AI โทรหา', 'ผู้ช่วยอาวุโส (Senior) เป็นผู้ไปที่บ้าน', 'เยี่ยมบ้าน 1 ชม. ทุกไตรมาส', 'ส่งผู้ช่วยฟรี 2 ครั้ง/เดือน', 'จองพาไปทุกธุระได้ก่อน ลด 15%', 'ไม่มีค่าแรกเข้า'],
      en: ['Up to 2 people in one home', 'No reply in 3 h → AI phone call', 'A Senior assistant makes the home visit', '1-hour home visit every quarter', '2 home visits a month included', 'Priority escort booking, 15% off', 'No onboarding fee'],
    },
  },
]);

export const findAssurePlan = (key) => ASSURE_PLANS.find((p) => p.key === key) || null;

/** What the subscriber pays: first invoice (onboarding + period) and the recurring amount. */
export function assurePrice(planKey, billing = 'monthly') {
  const p = findAssurePlan(planKey);
  if (!p) return null;
  const period = billing === 'annual' ? p.monthly * ASSURE_ANNUAL_MONTHS : p.monthly;
  const onboarding = p.onboarding_waived ? 0 : ASSURE_ONBOARDING_FEE;
  return { plan: p.key, billing: billing === 'annual' ? 'annual' : 'monthly', period, onboarding, first: period + onboarding, per_month_effective: Math.round(period / (billing === 'annual' ? 12 : 1)) };
}

/** Fee for a home visit given how many were already used this calendar month. */
export function dispatchFee(planKey, usedThisMonth = 0) {
  const p = findAssurePlan(planKey);
  if (!p) return ASSURE_DISPATCH_FEE;
  return usedThisMonth < p.dispatch_included ? 0 : ASSURE_DISPATCH_FEE;
}

/**
 * Escalation ladder, minutes after the check-in was sent (no reply yet):
 *   reminder 60 → call 1 at E → call 2 at E+30 → emergency contacts at E+60 → owner dispatch approval at E+120,
 * where E = the plan's escalate_after_h (24 / 6 / 3 h).
 */
export function escalationLadder(planKey) {
  const p = findAssurePlan(planKey) || ASSURE_PLANS[0];
  const E = p.escalate_after_h * 60;
  return { remind: 60, call1: E, call2: E + 30, contacts: E + 60, dispatch: E + 120 };
}

export const NOT_EMERGENCY = {
  th: 'Assure ไม่ใช่บริการฉุกเฉิน ถ้ามีเหตุฉุกเฉิน โทร 1669 ทันที',
  en: 'Assure is not an emergency service. In an emergency, call 1669 immediately.',
};

export const QUIET_HOURS = { start: '21:00', end: '07:00' }; // no new check-ins at night; escalations already running continue
