import { DEFAULT_SETTINGS } from '../../../web/src/shared/pricing.js';

/** Settings that only the backend / LINE agent uses (added for the AWS version). */
export const BACKEND_DEFAULTS = Object.freeze({
  payment_provider: 'static_promptpay', // 'opn' = Opn Payments PromptPay (auto-confirmed), 'static_promptpay' = owner marks paid
  // Retired: every refund now needs owner approval. Kept at 0 so old saved settings cannot re-enable it.
  auto_refund_limit: 0,
  owner_line_user_ids: [],              // LINE userIds (U...) of the owner(s): approvals (postback buttons), handoffs, 07:00 digest
  bot_enabled: true,                    // LINE agent answers automatically
  reschedule_min_hours: 24,             // the bot reschedules on its own only if pickup is more than this many hours away
  // Health/mobility words that send a booking to the owner for approval (matched as substrings, case-insensitive).
  // (Lifting, bed-bound, oxygen and tube feeding are refused outright: see outOfScopeWords in booking-rules.js.)
  risk_keywords: ['เพิ่งผ่าตัด', 'หลังผ่าตัด', 'หกล้มบ่อย', 'ล้มบ่อย', 'สมองเสื่อม', 'อัลไซเมอร์', 'alzheimer', 'dementia',
    'หลงลืมรุนแรง', 'หลงทาง', 'ฟอกไต', 'ล้างไต', 'ชัก'],
  // Words that mean a complaint: the bot stops, tells the customer the owner will call, and stays silent.
  complaint_keywords: ['ร้องเรียน', 'ไม่พอใจ', 'แย่', 'ผิดหวัง', 'โกง', 'ขอคืนเงิน', 'ฟ้อง', 'จะรีวิว', 'รีวิวแย่', 'รีวิวไม่ดี', 'ประจาน', 'สคบ'],
  complaint_silence_hours: 12,          // bot stays silent for that LINE user while the owner handles the complaint
  // Agent team (see backend/src/agent/team.js). Each can be switched off by the owner.
  agents_reviewer_enabled: true,        // reviewer checks write actions and replies (fail closed)
  agents_owner_brief_enabled: true,     // risk note under each approval card
  agents_audit_enabled: true,           // nightly review of yesterday's chats → 07:00 digest
  // Back-office agents (see backend/src/agent/staff.js). The trainer is always on in the staff portal.
  agents_coordinator_enabled: true,     // family report after check-out (checked, else sent to the owner)
  agents_recruiter_enabled: true,       // scores job applications for the owner
  agents_bookkeeper_enabled: true,      // reads payment slips in LINE (owner confirms), Monday pay summary
  agents_marketer_enabled: true,        // Thursday draft posts for the owner
  agents_analyst_enabled: false,        // weekly market-opportunity report from anonymous counts (owner turns it on)
  agents_manager_enabled: true,         // watches all agents and jobs: hourly check (may pause a broken agent), 07:10 report
  // Wangjai Assure (lib/assure.js): daily check-in subscription. agents_assure_enabled also switches the whole service.
  agents_assure_enabled: true,          // guardian: LINE check-ins, reminders, calls, emergency contacts, dispatch requests
  assure_caller: 'none',                // 'none' = log only (no real calls), 'connect' = Amazon Connect outbound call
  connect_instance_id: '',              // Amazon Connect instance ID (not secret)
  connect_contact_flow_id: '',          // contact flow that speaks the check-in message
  connect_source_phone: '',             // the Connect phone number calls come from, E.164 (+66…)
  agent_names: {},                      // { role: name } the owner's names for the AI team characters (office page)
  agents_paused: {},                    // { flag: { at, reason, cleared_at? } } written by the manager, cleared when the owner turns it back on
});

export const AGENT_ROLES = ['concierge', 'reviewer', 'owner_brief', 'auditor', 'trainer', 'coordinator', 'recruiter', 'bookkeeper', 'marketer', 'manager', 'analyst', 'guardian'];
export const AGENT_FLAGS = ['agents_reviewer_enabled', 'agents_owner_brief_enabled', 'agents_audit_enabled',
  'agents_coordinator_enabled', 'agents_recruiter_enabled', 'agents_bookkeeper_enabled', 'agents_marketer_enabled', 'agents_manager_enabled', 'agents_analyst_enabled', 'agents_assure_enabled'];

/** Owner LINE userIds (list setting, plus the single-id setting from the first AWS version). */
export function ownerIds(settings) {
  const list = Array.isArray(settings.owner_line_user_ids) ? settings.owner_line_user_ids : [];
  return [...new Set([...list, settings.owner_line_user_id].filter((x) => typeof x === 'string' && /^U[0-9a-f]{32}$/.test(x)))];
}
const wordList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,\n]/)).map((x) => String(x).trim()).filter(Boolean).slice(0, 100);

export const PAYMENT_PROVIDERS = ['static_promptpay', 'opn'];
export const ASSURE_CALLERS = ['none', 'connect'];

export async function loadSettings(repo, brand) {
  const saved = (await repo.getSettings()) || {};
  const s = { ...structuredClone(DEFAULT_SETTINGS), ...structuredClone(BACKEND_DEFAULTS), ...saved };
  s.auto_refund_limit = 0;
  if (s.owner_line_user_id && !s.owner_line_user_ids.length) s.owner_line_user_ids = [s.owner_line_user_id];
  delete s.owner_line_user_id;
  if (!s.line_id && brand) s.line_id = brand.lineId;
  return s;
}

/** Persist settings. A line_id equal to the brand default is not stored, so changing
 *  brand.config.json later still updates it. */
export async function saveSettings(repo, s, brand) {
  const out = { ...s };
  if (brand && out.line_id === brand.lineId) out.line_id = '';
  await repo.saveSettings(out);
}

const int = (v, lo, hi) => {
  const n = Number(v);
  if (!Number.isFinite(n) || Math.round(n) !== n || n < lo || n > hi) return null;
  return n;
};

/** Validate settings posted from the admin screen. Returns {errors, value}. */
export function validateSettings(input, current) {
  const e = {};
  const v = { ...current };
  const numFields = {
    ot_block_min: [5, 240], ot_customer: [0, 100000], ot_assistant: [0, 100000],
    surcharge_customer: [0, 100000], surcharge_assistant: [0, 100000], second_person_surcharge_percent: [0, 200], evening_surcharge: [0, 100000], max_per_day: [1, 50],
    lead_days: [0, 60], promo_percent: [0, 100], promo_remaining: [0, 100000], payment_hours: [1, 240], pdpa_days: [30, 3650],
    reschedule_min_hours: [0, 240], complaint_silence_hours: [1, 168],
  };
  for (const [k, [lo, hi]] of Object.entries(numFields)) {
    if (input[k] === undefined) continue;
    const n = int(input[k], lo, hi);
    if (n === null) e[k] = `ต้องเป็นจำนวนเต็ม ${lo}-${hi}`; else v[k] = n;
  }
  for (const k of ['promptpay_id', 'line_id', 'owner_phone', 'confirm_within']) {
    if (input[k] === undefined) continue;
    const s = String(input[k] ?? '').trim();
    if (s.length > 100) e[k] = 'ยาวเกินไป'; else v[k] = s;
  }
  if (v.promptpay_id && !/^[\d-]{10,20}$/.test(v.promptpay_id)) e.promptpay_id = 'ใส่เบอร์มือถือหรือเลขประจำตัว 13 หลัก';
  if (input.owner_line_user_ids !== undefined) {
    const ids = wordList(input.owner_line_user_ids);
    if (ids.some((x) => !/^U[0-9a-f]{32}$/.test(x))) e.owner_line_user_ids = 'LINE userId ขึ้นต้นด้วย U ตามด้วย 32 ตัวอักษร (คั่นหลายคนด้วยจุลภาค)';
    else if (ids.length > 5) e.owner_line_user_ids = 'ไม่เกิน 5 คน';
    else v.owner_line_user_ids = ids;
  }
  for (const k of ['risk_keywords', 'complaint_keywords']) if (input[k] !== undefined) v[k] = wordList(input[k]).map((x) => x.slice(0, 40));
  delete v.owner_line_user_id;
  v.auto_refund_limit = 0;
  if (input.payment_provider !== undefined) {
    if (!PAYMENT_PROVIDERS.includes(input.payment_provider)) e.payment_provider = 'เลือก static_promptpay หรือ opn'; else v.payment_provider = input.payment_provider;
  }
  const flag = (x) => x === true || x === 'on' || x === 'true' || x === 1;
  if (input.bot_enabled !== undefined) v.bot_enabled = flag(input.bot_enabled);
  for (const k of AGENT_FLAGS) if (input[k] !== undefined) v[k] = flag(input[k]);
  if (input.assure_caller !== undefined) {
    if (!ASSURE_CALLERS.includes(input.assure_caller)) e.assure_caller = 'เลือก none หรือ connect'; else v.assure_caller = input.assure_caller;
  }
  for (const [k, re, msg] of [
    ['connect_instance_id', /^([0-9a-f-]{36})?$/, 'Instance ID เป็นรหัสแบบ xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'],
    ['connect_contact_flow_id', /^([0-9a-f-]{36})?$/, 'Contact flow ID เป็นรหัสแบบ xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx'],
    ['connect_source_phone', /^(\+\d{8,15})?$/, 'เบอร์ต้นทางแบบ E.164 เช่น +6621234567'],
  ]) {
    if (input[k] === undefined) continue;
    const s = String(input[k] ?? '').trim();
    if (!re.test(s)) e[k] = msg; else v[k] = s;
  }
  if (input.agent_names !== undefined) {
    const n = input.agent_names && typeof input.agent_names === 'object' && !Array.isArray(input.agent_names) ? input.agent_names : null;
    if (!n) e.agent_names = 'รูปแบบชื่อไม่ถูกต้อง';
    else {
      const out = {};
      for (const role of AGENT_ROLES) {
        const s = String(n[role] ?? '').replace(/[<>]/g, '').trim();
        if (s.length > 20) e.agent_names = 'ชื่อยาวได้ไม่เกิน 20 ตัวอักษร'; else if (s) out[role] = s;
      }
      v.agent_names = out;
    }
  }
  if (input.outer_districts !== undefined) {
    const list = Array.isArray(input.outer_districts) ? input.outer_districts : String(input.outer_districts).split(/[,\n]/);
    v.outer_districts = list.map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
  }
  if (input.packages !== undefined) {
    if (!Array.isArray(input.packages) || input.packages.length < 1 || input.packages.length > 10) e.packages = 'ต้องมีแพ็กเกจ 1-10 รายการ';
    else {
      const keys = new Set();
      v.packages = input.packages.map((p, i) => {
        const key = String(p.key || '').trim();
        const out = { key, name: String(p.name || '').trim().slice(0, 80), hours: int(p.hours, 1, 24), price: int(p.price, 0, 1e6), pay: int(p.pay, 0, 1e6) };
        if (!/^[a-z0-9_]{1,20}$/.test(key) || keys.has(key)) e[`packages.${i}.key`] = 'รหัสแพ็กเกจต้องเป็น a-z 0-9 และไม่ซ้ำ';
        if (!out.name) e[`packages.${i}.name`] = 'ต้องมีชื่อ';
        if (out.hours === null || out.price === null || out.pay === null) e[`packages.${i}.price`] = 'ชั่วโมง ราคา ค่าผู้ช่วย ต้องเป็นจำนวนเต็ม';
        keys.add(key);
        return out;
      });
    }
  }
  return { errors: e, value: v };
}
