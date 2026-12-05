// Test dependencies: in-memory repository, fake LINE, fake Opn, scripted Bedrock.
import { memoryRepo } from '../../../backend/src/repo/memory.js';
import { staticSecrets } from '../../../backend/src/lib/secrets.js';
import { fakeLineClient } from '../../../backend/src/lib/line.js';
import { staticPromptpay } from '../../../backend/src/payments/static-promptpay.js';
import { scriptedBedrock } from '../../../backend/src/agent/bedrock.js';
import { loadSettings, saveSettings } from '../../../backend/src/lib/settings.js';

export const OWNER = 'U' + 'a'.repeat(32);
export const ME = 'U' + '1'.repeat(32);
export const OTHER = 'U' + '2'.repeat(32);
export const BRAND = { brandTh: 'วางใจ', brandEn: 'Wangjai', lineId: '@wangjai', lineUrl: 'https://line.me/R/ti/p/@wangjai', website: 'wangjai.example', bookingPrefix: 'WJ' };

export function fakeOpn() {
  let n = 0;
  const charges = new Map();
  const refunds = [];
  return {
    name: 'opn', automatic: true, charges, refunds,
    async createCharge({ amount, paymentId }) {
      const id = `chrg_test_${++n}`;
      charges.set(id, { id, status: 'pending', paid: false, amount, metadata: { payment_id: paymentId } });
      return { provider_ref: id, qr_image_url: `https://api.omise.co/charges/${id}/documents/qr.png`, emv_payload: null, status: 'pending' };
    },
    async fetchCharge(ref) { return charges.get(ref) ? structuredClone(charges.get(ref)) : null; },
    async refund({ provider_ref, amount }) { refunds.push({ provider_ref, amount }); return { ok: true, ref: 'rfnd_test_' + refunds.length }; },
    pay(id) { const c = charges.get(id); c.status = 'successful'; c.paid = true; },
  };
}

export async function makeDeps({ responses = [], settings = {} } = {}) {
  const repo = memoryRepo({ prefix: 'WJ' });
  const deps = {
    repo, brand: BRAND,
    env: { BEDROCK_MODEL_ID: 'test-inference-profile', BEDROCK_GUARDRAIL_ID: 'gr-test', BEDROCK_GUARDRAIL_VERSION: '1' },
    secrets: staticSecrets({ line: { CHANNEL_SECRET: 'line-secret', CHANNEL_ACCESS_TOKEN: 'tok' }, admin: {}, origin: { value: 'o' } }),
    line: fakeLineClient(),
    providers: { static_promptpay: staticPromptpay(), opn: fakeOpn() },
    bedrock: scriptedBedrock(responses),
    rateSalt: 'salt', siteUrl: 'https://wangjai.example', now: () => Date.now(),
    runInBackground: async (fn) => { deps.background = fn(); await deps.background; },
  };
  const s = await loadSettings(repo, BRAND);
  await saveSettings(repo, { ...s, promptpay_id: '0812345678', owner_line_user_ids: [OWNER], ...settings }, BRAND);
  return deps;
}

export const pushesTo = (deps, to) => deps.line.sent.filter((m) => m.kind === 'push' && m.to === to);
export const textOf = (msgs) => msgs.map((m) => (typeof m === 'string' ? m : m.text || m.originalContentUrl || '')).join('\n');

/** Bangkok date/time `hours` from now. */
export function bkkIn(hours) {
  const d = new Date(Date.now() + hours * 3600e3 + 7 * 3600e3).toISOString();
  return { date: d.slice(0, 10), time: d.slice(11, 16) };
}

/** A booking row as the web form would store it (bypassing validation for test setup). */
export function rowFor(over = {}) {
  return {
    status: 'confirmed', booker_name: 'สมชาย', booker_phone: '0812345678', booker_line: 'x', relationship: 'ลูก',
    elder_name: 'แม่สมศรี', elder_age: 78, elder_phone: null, mobility: 'ไม้เท้า', communication: 'ปกติ', communication_other: '',
    health_notes: 'ความดันสูง', emergency_phone: '0899999999', date: '2030-01-10', pickup_time: '', pickup_address: '12 ซอย 1', district: 'คลองเตย',
    maps_link: '', purpose: 'พบแพทย์/ตรวจสุขภาพ', purpose_other: '', destination: 'รพ.กล้วยน้ำไท', stops: '', start_time: '08:30', fasting: 'no',
    second_person: 0, evening: 0, errands: '', transport_mode: 'assistant', consent_terms: 1, consent_health: 1, consent_elder: 1, consent_photo: 0,
    consent_version: 'x', consent_at: new Date().toISOString(), heard_from: '',
    package_key: 'half', package_name: 'ครึ่งวัน', package_price: 1490, package_pay: 750, ot_block_min: 30, ot_customer: 200, ot_assistant: 200,
    surcharge_customer: 200, surcharge_assistant: 0, second_person_pct: 30, evening_rate: 200,
    assistant_id: null, discount_pct: 0, promo_applied: 0, overtime_min: 0, surcharge_count: 0, transport_cost: 0,
    received_service: 0, received_extra: 0, refund_paid: 0, assistant_paid: 0, assistant_paid_at: null,
    cancelled_by: null, cancelled_at: null, cancel_hours_before: null, assistant_arrived: 0, next_appointment: null, review_score: null,
    internal_notes: '', anonymized_at: null, line_user_id: null, channel: 'web', payment_due_at: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    ...over,
  };
}

/** A finished earlier booking, so the customer is not "first time" any more. */
export async function seedRepeat(repo, { line_user_id = null, booker_phone = '0812345678' } = {}) {
  return repo.createBooking(rowFor({ date: '2026-01-05', status: 'done', received_service: 1490, line_user_id, booker_phone }));
}

/** Consent already given in this LINE chat (skips the consent step in tests that are about something else). */
export async function giveConsent(repo, userId) {
  const conv = await repo.getConversation(userId);
  conv.state.consent = { version: 'line-consent-test', at: new Date().toISOString(), text: 'x' };
  await repo.saveConversation(userId, conv);
}

export const flexOf = (msgs) => msgs.filter((m) => m.type === 'flex');

export async function addAssistant(repo, over = {}) {
  return repo.createAssistant({ nickname: 'ฝน', full_name: '', phone: '', line_id: '', district: 'คลองเตย', weekdays: '0,1,2,3,4,5,6', avail_from: '', avail_to: '', background_checked: 1, trained_date: null, insurance_expiry: null, status: 'active', notes: '', ...over });
}
