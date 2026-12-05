// Agent tools: deterministic code. The model only chooses which tool to call and with what
// arguments; every rule (ownership, capacity, prices, promo, refunds, consent) is enforced here.
import { loadSettings, saveSettings } from '../lib/settings.js';
import { audit, thaiDate, baht, hoursBefore, STATUS, purposeLabel } from '../lib/bookings.js';
import { autoAssign, cancelWithPolicy, createPayment, paymentMessages, requestUpfrontPayment, amountDue } from '../lib/ops.js';
import { notifyOwner } from '../lib/line.js';
import { nowIso } from '../lib/http.js';
import { hit } from '../lib/ratelimit.js';
import { bookingRow, fullDates } from '../routes/public.js';
import { estimate, cancellation, basePrices, computeMoney } from '../../../web/src/shared/pricing.js';
import {
  validateBooking, bkkToday, addDays, isYmd, isTime, isEveningStart, normalizePhone, PURPOSES, DISTRICTS,
  RELATIONSHIPS, MOBILITY, COMMUNICATION, FASTING, TRANSPORT, CONSENT_VERSION, NO_LIFT_MESSAGE,
} from '../../../web/src/shared/booking-rules.js';
import { isAffirmative, consentText } from './policy.js';
import { holdReasons, isFirstBooking, requestApproval, TEXT } from '../lib/approvals.js';
import { needsReview, reviewAction, toolLogEntry } from './review.js';

const str = { type: 'string' };
const bool = { type: 'boolean' };
const obj = (properties, required = []) => ({ json: { type: 'object', properties, required, additionalProperties: false } });

/** Booking fields the model may pass. Anything else (e.g. a "discount") is ignored. */
const BOOKING_FIELDS = {
  booker_name: str, booker_phone: str, relationship: { type: 'string', enum: RELATIONSHIPS },
  elder_name: str, elder_age: { type: 'integer' }, elder_phone: str,
  mobility: { type: 'string', enum: MOBILITY }, communication: { type: 'string', enum: COMMUNICATION }, communication_other: str,
  health_notes: str, emergency_phone: str,
  date: { type: 'string', description: 'YYYY-MM-DD' }, start_time: { type: 'string', description: 'HH:MM เวลาที่ต้องถึงปลายทาง' },
  pickup_address: str, district: { type: 'string', enum: DISTRICTS }, maps_link: str,
  purpose: { type: 'string', enum: PURPOSES }, purpose_other: str, destination: str, stops: { type: 'string', description: 'สูงสุด 3 บรรทัด' },
  fasting: { type: 'string', enum: Object.keys(FASTING), description: 'เฉพาะธุระทางการแพทย์' },
  second_person: bool, errands: str, package_key: str, transport_mode: { type: 'string', enum: Object.keys(TRANSPORT) },
  use_launch_promo: { type: 'boolean', description: 'ใช้โปรเปิดตัวตามที่ตั้งค่าไว้ (ถ้ายังมีสิทธิ์)' }, consent_photo: bool,
  destination_in_bangkok: { type: 'boolean', description: 'ถามผู้ใช้ทุกครั้งว่าปลายทาง (และจุดแวะ) อยู่ในกรุงเทพฯ ไหม' },
  can_stand: { type: 'boolean', description: 'ผู้สูงอายุลุกยืนหรือลงน้ำหนักขาได้เองเมื่อมีคนประคองไหม (false = ต้องยก/อุ้ม ติดเตียง: รับไม่ได้)' },
  return_time: { type: 'string', description: 'HH:MM เวลาที่คาดว่าจะกลับถึงบ้าน (ถ้าผู้ใช้รู้)' },
};

export const TOOL_SPECS = [
  { name: 'get_service_info', description: 'ข้อมูลบริการ: ธุระที่รับ สิ่งที่ทำ/ไม่ทำ พื้นที่ แพ็กเกจและราคา ค่าบวกเพิ่ม โปร นโยบายยกเลิก การชำระเงิน', inputSchema: obj({}) },
  { name: 'check_availability', description: 'ตรวจว่าวันที่ต้องการยังรับจองได้ไหม ถ้าเต็มจะคืนวันที่ว่างใกล้เคียง', inputSchema: obj({ date: { type: 'string', description: 'YYYY-MM-DD' } }, ['date']) },
  { name: 'quote_price', description: 'คำนวณราคาโดยประมาณตามแพ็กเกจและตัวเลือก (ราคาจากระบบเท่านั้น)', inputSchema: obj({
    package_key: str, second_person: bool, district: { type: 'string', enum: DISTRICTS }, start_time: str, use_launch_promo: bool,
  }, ['package_key']) },
  { name: 'request_consent', description: 'แสดงข้อความขอความยินยอม (เงื่อนไข ข้อมูลสุขภาพ ความยินยอมของผู้สูงอายุ) ต้องเรียกก่อนถามข้อมูลสุขภาพและก่อนสร้างการจอง', inputSchema: obj({}) },
  { name: 'create_booking', description: 'สร้างการจองหลังได้รับความยินยอมและข้อมูลครบ ระบบตัดสินเองว่ายืนยันทันที (ส่ง QR ให้) หรือต้องรอเจ้าหน้าที่ยืนยันก่อน (status=held) บอทยืนยันแทนไม่ได้', inputSchema: obj(BOOKING_FIELDS, ['booker_name', 'booker_phone', 'elder_name', 'date', 'start_time', 'pickup_address', 'district', 'purpose', 'destination', 'package_key', 'destination_in_bangkok']) },
  { name: 'get_my_bookings', description: 'รายการนัดของผู้ใช้ LINE คนนี้เท่านั้น', inputSchema: obj({}) },
  { name: 'link_booking', description: 'ผูกการจองที่ทำผ่านเว็บกับ LINE นี้ ต้องมีรหัสจองและเบอร์โทรผู้จองที่ตรงกัน', inputSchema: obj({ code: str, booker_phone: str }, ['code', 'booker_phone']) },
  { name: 'reschedule_booking', description: 'เลื่อนวัน/เวลานัดของผู้ใช้คนนี้ (ภายใต้นโยบาย)', inputSchema: obj({ code: str, new_date: str, new_start_time: str }, ['code', 'new_date']) },
  { name: 'cancel_booking', description: 'ยกเลิกนัดของผู้ใช้คนนี้ เรียกครั้งแรกโดย confirm=false เพื่อดูยอดคืนเงิน แล้วเรียก confirm=true หลังผู้ใช้พิมพ์ยืนยัน', inputSchema: obj({ code: str, confirm: bool }, ['code']) },
  { name: 'create_payment', description: 'ส่ง QR ชำระเงินของนัด (ยอดค้างชำระ หรือยอดส่วนเพิ่มหลังจบนัด)', inputSchema: obj({ code: str }, ['code']) },
  { name: 'flag_complaint', description: 'ผู้ใช้ไม่พอใจ ร้องเรียน หรือขอเงินคืนเพราะบริการ: ส่งเรื่องให้เจ้าของ บอทจะหยุดตอบผู้ใช้รายนี้ชั่วคราว', inputSchema: obj({ reason: str }, ['reason']) },
  { name: 'handoff_to_owner', description: 'แจ้งเจ้าของให้ติดต่อกลับ (เรื่องนอกนโยบาย ข้อร้องเรียน หรือผู้ใช้ขอคุยกับคน)', inputSchema: obj({ reason: str }, ['reason']) },
];

const SCOPE_DO = ['รับที่บ้าน พาไปและอยู่ด้วยตลอดธุระ แล้วส่งกลับถึงบ้าน', 'ช่วยเดิน พยุง เข็นวีลแชร์ ถือของ', 'ช่วยติดต่อเคาน์เตอร์ ยื่นเอกสาร รอคิว จดสิ่งที่แพทย์/เจ้าหน้าที่บอก', 'อัปเดตครอบครัวทาง LINE และส่งสรุปหลังจบนัด'];
const SCOPE_DONT = ['ไม่ใช่พยาบาล ไม่ให้ยา ไม่ฉีดยา ไม่ทำแผล ไม่ทำหัตถการทางการแพทย์', 'ไม่ให้คำแนะนำทางการแพทย์', 'ไม่ใช่รถพยาบาล/เหตุฉุกเฉิน (โทร 1669)', 'ไม่ตัดสินใจแทนครอบครัวเรื่องการรักษาหรือการเงิน', 'ไม่ขับรถให้ (เรียกแท็กซี่/แอป ค่ารถตามจริง หรือครอบครัวมีคนขับ)', 'ไม่ยกหรืออุ้มทั้งตัว ไม่รับผู้ป่วยติดเตียง ใช้เปล ออกซิเจน หรือสายให้อาหาร (แนะนำรถรับส่งผู้ป่วย)'];

const dateRange = (s) => { const today = bkkToday(); return { today, minDate: addDays(today, s.lead_days), maxDate: addDays(today, 183) }; };

async function alternatives(deps, s, from, exceptDate, n = 5) {
  const { minDate, maxDate } = dateRange(s);
  const start = from < minDate ? minDate : from;
  const end = addDays(start, 21) < maxDate ? addDays(start, 21) : maxDate;
  const full = new Set(await fullDates(deps.repo, s, start, end));
  const out = [];
  for (let d = start; d <= end && out.length < n; d = addDays(d, 1)) if (!full.has(d) && d !== exceptDate) out.push({ date: d, label: thaiDate(d) });
  return out;
}

/** Bookings this LINE user may see or change. Another user's code reads as "not found". */
async function ownBooking(t, code) {
  const c = String(code || '').trim().toUpperCase();
  const list = await t.deps.repo.listBookingsByLineUser(t.userId);
  return list.find((b) => b.code === c) || null;
}
const NOT_FOUND = { ok: false, error: 'not_found', message: 'ไม่พบนัดรหัสนี้ในบัญชี LINE นี้ (ถ้าจองผ่านเว็บ ใช้ link_booking พร้อมเบอร์โทรผู้จอง)' };

function publicSummary(b) {
  const m = computeMoney(b);
  return {
    code: b.code, status: STATUS[b.status], date: b.date, date_label: thaiDate(b.date), start_time: b.start_time, pickup_time: b.pickup_time || null,
    purpose: purposeLabel(b), destination: b.destination, district: b.district, package: b.package_name, second_person: !!b.second_person,
    amount_upfront: m.upfront, paid: b.received_service || 0, amount_due_now: b.status === 'confirmed' ? amountDue(b, 'upfront') : 0,
    extra_due: b.status === 'done' ? amountDue(b, 'extra') : 0, assistant_assigned: !!b.assistant_id,
  };
}

export const EXECUTORS = {
  async get_service_info(_args, t) {
    const s = t.settings;
    return {
      purposes: PURPOSES, scope_do: SCOPE_DO, scope_dont: SCOPE_DONT,
      area: 'กรุงเทพมหานคร 50 เขต', outer_districts_surcharge: { districts: s.outer_districts, baht: s.surcharge_customer },
      packages: s.packages.map(({ key, name, hours, price }) => ({ key, name, hours, price })),
      overtime: `เกินเวลาคิด ${s.ot_customer} บาท ต่อทุก ${s.ot_block_min} นาที (เก็บหลังจบนัด)`,
      evening_surcharge: `${s.evening_surcharge} บาท ถ้ารับหลัง 18:00 หรือกลับหลัง 20:00`,
      second_person: `ไป 2 ท่านพร้อมกัน บวก ${s.second_person_surcharge_percent}%`,
      transport: 'ค่ารถตามจริง เก็บหลังจบนัด', early_start: `เริ่มก่อน 06:30 บวก ${s.surcharge_customer} บาท`,
      launch_promo: s.promo_remaining > 0 ? `ลด ${s.promo_percent}% (เหลือ ${s.promo_remaining} สิทธิ์)` : 'หมดแล้ว',
      discounts: 'ไม่มีส่วนลดอื่นนอกจากโปรเปิดตัวที่ระบบกำหนด',
      cancellation: 'ยกเลิกก่อนเวลารับเกิน 24 ชม. คืน 100%, ภายใน 24 ชม. คืน 50%, ผู้ช่วยถึงบ้านแล้ว ไม่คืนเงิน, ธุรกิจยกเลิก คืน 100%',
      booking_rules: `จองล่วงหน้าอย่างน้อย ${s.lead_days} วัน ไม่เกิน 6 เดือน รับสูงสุด ${s.max_per_day} นัดต่อวัน`,
      payment: `ชำระผ่าน QR พร้อมเพย์ภายใน ${s.payment_hours} ชั่วโมงหลังยืนยันคิว ไม่ชำระตามกำหนดระบบจะยกเลิกคิวอัตโนมัติ`,
      emergency: 'เหตุฉุกเฉินโทร 1669',
    };
  },

  async check_availability({ date }, t) {
    const s = t.settings;
    if (!isYmd(date)) return { ok: false, error: 'invalid_date', message: 'รูปแบบวันที่ต้องเป็น YYYY-MM-DD' };
    const { minDate, maxDate } = dateRange(s);
    if (date < minDate) return { ok: true, available: false, reason: `ต้องจองล่วงหน้าอย่างน้อย ${s.lead_days} วัน`, alternatives: await alternatives(t.deps, s, minDate) };
    if (date > maxDate) return { ok: true, available: false, reason: 'รับจองล่วงหน้าไม่เกิน 6 เดือน', alternatives: [] };
    const full = (await fullDates(t.deps.repo, s, date, date)).includes(date);
    if (full) return { ok: true, available: false, date, date_label: thaiDate(date), reason: 'วันนี้คิวเต็มแล้ว', alternatives: await alternatives(t.deps, s, addDays(date, -3) > minDate ? addDays(date, -3) : minDate, date) };
    return { ok: true, available: true, date, date_label: thaiDate(date) };
  },

  async quote_price({ package_key, second_person, district, start_time, use_launch_promo }, t) {
    const s = t.settings;
    const outer = !!district && (s.outer_districts || []).includes(district);
    const evening = isTime(start_time) && isEveningStart(start_time);
    const promo = !!use_launch_promo && s.promo_remaining > 0;
    const e = estimate(s, package_key, { outer, promo, second: !!second_person, evening });
    if (!e) return { ok: false, error: 'unknown_package', packages: s.packages.map((p) => p.key) };
    return {
      ok: true, package_key, price: e.price, surcharge: e.surcharge, total: e.total, total_with_launch_promo: e.promo_total,
      launch_promo_available: s.promo_remaining > 0, note: 'ค่ารถตามจริงและค่าเกินเวลา (ถ้ามี) เก็บหลังจบนัด',
    };
  },

  async request_consent(_args, t) {
    t.state.consent_pending = true;
    t.effects.consentText = consentText(t.deps.brand);
    return { ok: true, shown_to_user: true, next: 'รอให้ผู้ใช้พิมพ์ "ยินยอม" ก่อนถามข้อมูลสุขภาพ ระบบจะแสดงข้อความยินยอมต่อท้ายคำตอบให้เอง' };
  },

  async create_booking(args, t) {
    const { deps, settings: s } = t;
    if (!t.state.consent || !t.state.consent.at) return { ok: false, error: 'consent_required', message: 'ต้องเรียก request_consent และรอผู้ใช้ยินยอมก่อน' };
    const input = {};
    for (const k of Object.keys(BOOKING_FIELDS)) if (args[k] !== undefined) input[k] = args[k];
    // More than 3 stops is allowed through the bot but needs approval: the first 3 stay in "stops",
    // the rest are kept in "errands" so nothing the customer said is lost.
    const stopLines = String(input.stops || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const extraStops = Math.max(0, stopLines.length - 3);
    const extraStopsText = stopLines.slice(3).join(', ');
    if (extraStops) input.stops = stopLines.slice(0, 3).join('\n');
    const { minDate, maxDate } = dateRange(s);
    const { errors, value: v } = validateBooking({
      ...input, booker_line: t.displayName || 'LINE', elder_age: input.elder_age != null ? String(input.elder_age) : '',
      relationship: input.relationship || 'อื่น ๆ', mobility: input.mobility || 'เดินเองได้', communication: input.communication || 'ปกติ',
      can_stand: args.can_stand === true ? true : args.can_stand === false ? false : undefined,
      transport_mode: input.transport_mode || 'assistant', emergency_phone: input.emergency_phone || input.booker_phone,
      consent_terms: true, consent_health: true, consent_elder: true, consent_photo: !!input.consent_photo, heard_from: 'LINE',
    }, { minDate, maxDate, packageKeys: s.packages.map((p) => p.key) });
    // No-lift rule: decided by code. The bot explains and does not book.
    if (args.can_stand === false || (errors.health_notes && errors.health_notes.startsWith(NO_LIFT_MESSAGE))) {
      return { ok: false, error: 'out_of_scope', message: `รับงานนี้ไม่ได้ ห้ามจอง ให้ตอบผู้ใช้ตามข้อความนี้: ${NO_LIFT_MESSAGE}` };
    }
    if (Object.keys(errors).length) return { ok: false, error: 'invalid', fields: errors, message: 'ข้อมูลยังไม่ครบหรือไม่ถูกต้อง ถามผู้ใช้เฉพาะช่องที่ผิด' };

    const promo = !!args.use_launch_promo && s.promo_remaining > 0;
    // Approval rules (code, not the model): first booking, risk keywords, out of menu/area, late, >3 stops, 2 persons.
    const draft = { ...v, line_user_id: t.userId, id: 0 };
    const reasons = holdReasons(draft, s, {
      channel: 'line', first: await isFirstBooking(deps.repo, draft), destinationInBangkok: args.destination_in_bangkok,
      returnTime: isTime(args.return_time) ? args.return_time : null, extraStops,
    });
    // The reviewer agent asked for the owner to look at this booking (see guardedRunTool).
    for (const r of t.reviewHold || []) reasons.push(`ผู้ตรวจ (AI): ${r}`.slice(0, 200));
    const held = reasons.length > 0;
    const row = bookingRow(v, s, {
      status: held ? 'new' : 'confirmed', channel: 'line', line_user_id: t.userId,
      ...(extraStops ? { errands: [v.errands, `จุดแวะเพิ่ม: ${extraStopsText}`].filter(Boolean).join('\n').slice(0, 500) } : {}),
      can_stand: 1, return_time: isTime(args.return_time) ? args.return_time : '',
      // LINE consent (text + version shown in chat) plus the terms/privacy version it refers to.
      consent_version: t.state.consent.version, consent_terms_version: CONSENT_VERSION, consent_at: t.state.consent.at, consent_text: t.state.consent.text,
      discount_pct: promo ? s.promo_percent : 0, promo_applied: promo ? 1 : 0,
    });
    let b = await deps.repo.createBooking(row, { maxPerDay: s.max_per_day });
    if (!b) return { ok: false, error: 'day_full', message: 'วันนี้คิวเต็มแล้ว', alternatives: await alternatives(deps, s, addDays(v.date, -3) > minDate ? addDays(v.date, -3) : minDate, v.date) };
    if (promo) {
      const fresh = await loadSettings(deps.repo, deps.brand);
      fresh.promo_remaining = Math.max(0, fresh.promo_remaining - 1);
      await saveSettings(deps.repo, fresh, deps.brand);
    }
    if (held) {
      await audit(deps.repo, 'line-bot', b.id, 'create', `จองผ่าน LINE รอเจ้าของอนุมัติ${promo ? ` (โปรเปิดตัว ${s.promo_percent}%)` : ''} ความยินยอม ${row.consent_version}`);
      const a = await requestApproval(deps, s, { type: 'booking', booking: b, line_user_id: t.userId, reasons });
      t.effects.holdText = TEXT.HOLD;
      return { ok: true, status: 'held', approval_id: a.id, booking: publicSummary(b),
        message: 'การจองนี้ต้องให้เจ้าหน้าที่ยืนยันก่อน ยังไม่ต้องชำระเงิน ระบบแจ้งผู้ใช้ให้แล้ว อธิบายสั้น ๆ ว่ารอยืนยัน ห้ามบอกว่ายืนยันแล้ว' };
    }
    await audit(deps.repo, 'line-bot', b.id, 'create', `จองผ่าน LINE และยืนยันคิวอัตโนมัติ (ลูกค้าเดิม ไม่มีเงื่อนไขต้องอนุมัติ)${promo ? ` (โปรเปิดตัว ${s.promo_percent}%)` : ''} ความยินยอม ${row.consent_version}`);
    b = await autoAssign(deps, b, s);
    t.effects.bookingsCreated.push(b.id);
    await notifyOwner(deps, s, `🆕 จองผ่าน LINE ${b.code} (ยืนยันอัตโนมัติ)\n${thaiDate(b.date)} ${b.start_time} ${purposeLabel(b)}\nเขต${b.district} → ${b.destination}\nผู้ช่วย: ${b.assistant_id ? 'จัดแล้ว' : 'ยังไม่มี'}`);
    return { ok: true, status: 'confirmed', booking: publicSummary(b), next: 'เรียก create_payment เพื่อส่ง QR ชำระเงิน' };
  },

  async get_my_bookings(_args, t) {
    const list = (await t.deps.repo.listBookingsByLineUser(t.userId)).filter((b) => !b.anonymized_at);
    return { ok: true, bookings: list.map(publicSummary) };
  },

  async link_booking({ code, booker_phone }, t) {
    const n = await hit(t.deps.repo, t.deps.rateSalt, 'link', t.userId, 3600);
    if (n > 5) return { ok: false, error: 'rate_limited', message: 'ลองหลายครั้งเกินไป กรุณารอ 1 ชั่วโมง หรือขอคุยกับเจ้าของ' };
    const c = String(code || '').trim().toUpperCase();
    const phone = normalizePhone(booker_phone);
    const m = /^([A-Z]{1,5})-(\d{1,9})$/.exec(c);
    const b = m ? await t.deps.repo.getBooking(Number(m[2])) : null;
    if (!b || b.code !== c || !phone || b.booker_phone !== phone || (b.line_user_id && b.line_user_id !== t.userId)) return NOT_FOUND;
    if (!b.line_user_id) {
      await t.deps.repo.updateBooking(b.id, { line_user_id: t.userId, updated_at: nowIso() });
      await audit(t.deps.repo, 'line-bot', b.id, 'update', 'ผูกการจองกับ LINE ของผู้จอง');
    }
    return { ok: true, booking: publicSummary({ ...b, line_user_id: t.userId }) };
  },

  async reschedule_booking({ code, new_date, new_start_time }, t) {
    const { deps, settings: s } = t;
    const b = await ownBooking(t, code);
    if (!b) return NOT_FOUND;
    if (!['new', 'confirmed', 'paid'].includes(b.status)) return { ok: false, error: 'not_changeable', message: `นัดนี้สถานะ ${STATUS[b.status]} เลื่อนไม่ได้` };
    if (b.status === 'new') return { ok: false, error: 'awaiting_approval', message: 'นัดนี้ยังรอเจ้าหน้าที่ยืนยัน เลื่อนเองไม่ได้ ใช้ handoff_to_owner ถ้าผู้ใช้ต้องการเปลี่ยน' };
    const hrs = hoursBefore(b, nowIso());
    if (hrs <= s.reschedule_min_hours) return { ok: false, error: 'too_late', message: `เหลือเวลาก่อนรับน้อยกว่า ${s.reschedule_min_hours} ชม. ต้องให้เจ้าของพิจารณา (ใช้ handoff_to_owner)` };
    const { minDate, maxDate } = dateRange(s);
    if (!isYmd(new_date) || new_date < minDate || new_date > maxDate) return { ok: false, error: 'invalid_date', message: `เลือกวันที่ระหว่าง ${minDate} ถึง ${maxDate}` };
    const time = new_start_time || b.start_time;
    if (!isTime(time)) return { ok: false, error: 'invalid_time' };
    const set = { date: new_date, start_time: time, evening: isEveningStart(time) ? 1 : 0, pickup_time: new_date === b.date ? b.pickup_time : '', reminder_sent_at: null, updated_at: nowIso() };
    const before = holdReasons(b, s, { returnTime: b.return_time || null });
    const after = holdReasons({ ...b, ...set }, s, { returnTime: null });
    const added = after.filter((x) => !before.includes(x));
    if (added.length) return { ok: false, error: 'needs_owner', reasons: added, message: 'เวลาใหม่ต้องให้เจ้าของพิจารณา ใช้ handoff_to_owner' };
    if (new_date !== b.date) set.assistant_id = null; // re-assign for the new day
    let u = await deps.repo.updateBooking(b.id, set, { maxPerDay: s.max_per_day });
    if (!u) return { ok: false, error: 'day_full', alternatives: await alternatives(deps, s, new_date, new_date) };
    await audit(deps.repo, 'line-bot', b.id, 'update', `เลื่อนนัดผ่าน LINE: ${b.date} ${b.start_time} → ${new_date} ${time}`);
    if (set.assistant_id === null) u = await autoAssign(deps, u, s);
    await notifyOwner(deps, s, `🔁 เลื่อนนัด ${b.code}: ${thaiDate(b.date)} ${b.start_time} → ${thaiDate(new_date)} ${time} (ผู้ช่วย: ${u.assistant_id ? 'จัดแล้ว' : 'ยังไม่มี'})`);
    return { ok: true, booking: publicSummary(u) };
  },

  async cancel_booking({ code, confirm }, t) {
    const { deps, settings: s } = t;
    const b = await ownBooking(t, code);
    if (!b) return NOT_FOUND;
    if (!['new', 'confirmed', 'paid'].includes(b.status)) return { ok: false, error: 'not_cancellable', message: `นัดนี้สถานะ ${STATUS[b.status]}` };
    const hrs = hoursBefore(b, nowIso());
    const preview = cancellation({ base: b.received_service, packagePay: basePrices(b).base_pay, hoursBefore: hrs, cancelledBy: 'customer', assistantArrived: false });
    const pending = t.state.pending_cancel;
    const confirmed = confirm === true && pending && pending.code === b.code && Date.now() - Date.parse(pending.at) < 30 * 60e3 && isAffirmative(t.userText);
    if (!confirmed) {
      t.state.pending_cancel = { code: b.code, at: nowIso() };
      return { ok: true, preview: true, code: b.code, hours_before_pickup: hrs, paid: b.received_service || 0, refund: preview.refund, rule: preview.label,
        next: 'แจ้งยอดคืนเงินแล้วให้ผู้ใช้พิมพ์ "ยืนยันยกเลิก" จากนั้นเรียก cancel_booking confirm=true' };
    }
    delete t.state.pending_cancel;
    const r = await cancelWithPolicy(deps, b, s, { by: 'customer', actor: 'line-bot', reason: 'ลูกค้ายกเลิกผ่าน LINE' });
    return {
      ok: true, cancelled: true, code: b.code, refund: r.cancellation.refund, rule: r.cancellation.label,
      refund_status: !r.refund ? 'none' : 'awaiting_owner_approval',
      message: !r.refund ? 'ไม่มียอดคืน' : `${TEXT.REFUND_HELD} (${r.cancellation.refund} บาท) เมื่ออนุมัติแล้วระบบจะแจ้งผู้ใช้`,
    };
  },

  async create_payment({ code }, t) {
    const { deps, settings: s } = t;
    const b = await ownBooking(t, code);
    if (!b) return NOT_FOUND;
    let res;
    if (b.status === 'new') return { ok: false, error: 'awaiting_approval', message: 'ยังรอเจ้าหน้าที่ยืนยัน ยังไม่ต้องชำระเงิน' };
    if (b.status === 'confirmed') res = await requestUpfrontPayment(deps, b, s);
    else if (b.status === 'done' && amountDue(b, 'extra') > 0) {
      const { payment } = await createPayment(deps, b, s, { kind: 'extra' });
      res = { payment, messages: payment ? paymentMessages(deps, s, b, payment) : [] };
    } else return { ok: false, error: 'nothing_due', message: 'ไม่มียอดค้างชำระ' };
    if (!res.payment) return { ok: false, error: 'nothing_due', message: 'ไม่มียอดค้างชำระ' };
    if (!t.effects.paymentIds.includes(res.payment.id)) {
      t.effects.paymentIds.push(res.payment.id);
      t.effects.messages.push(...res.messages);
    }
    return { ok: true, code: b.code, amount: res.payment.amount, due_at: res.payment.due_at, provider: res.payment.provider, qr_sent: true, next: 'บอกผู้ใช้ว่าส่ง QR ให้แล้ว (ระบบแนบ QR ต่อท้ายข้อความให้เอง)' };
  },

  async flag_complaint({ reason }, t) {
    t.effects.complaint = String(reason || 'บอทประเมินว่าเป็นข้อร้องเรียน').slice(0, 200);
    return { ok: true, message: 'ส่งเรื่องให้เจ้าของแล้ว ระบบจะตอบผู้ใช้ด้วยข้อความมาตรฐานเอง' };
  },

  async handoff_to_owner({ reason }, t) {
    t.state.handoff_at = nowIso();
    const ok = await notifyOwner(t.deps, t.settings, `🙋 ลูกค้าใน LINE ต้องการให้เจ้าของติดต่อ\nเหตุผล: ${String(reason || '').slice(0, 300)}\nข้อความล่าสุด: ${String(t.userText || '').slice(0, 300)}\nuserId: ${t.userId}`);
    await audit(t.deps.repo, 'line-bot', null, 'handoff', String(reason || '').slice(0, 300));
    return { ok: true, owner_notified: ok, message: 'แจ้งเจ้าของแล้ว จะติดต่อกลับโดยเร็ว (ระหว่างนี้บอทยังตอบเรื่องอื่นได้)' };
  },
};

/**
 * runTool behind the reviewer agent. Every tool that changes a booking or money is checked first:
 *   pass    → runs
 *   confirm → does not run; the concierge must ask the customer the reviewer's question
 *   hold    → create_booking is created as "waiting for owner approval"; anything else is handed to the owner
 * Every call is logged in t.effects.toolLog so the reply reviewer can compare the reply with the facts.
 */
export async function guardedRunTool(name, args, t) {
  const a = args && typeof args === 'object' ? args : {};
  t.effects.toolLog ||= [];
  t.effects.reviews ||= [];
  let result;
  if (needsReview(name, a)) {
    const v = await reviewAction(t, name, a);
    if (!v.skipped) t.effects.reviews.push({ tool: name, verdict: v.verdict, reasons: v.reasons });
    if (v.verdict === 'confirm') {
      result = { ok: false, error: 'reviewer_needs_confirmation', message: 'ผู้ตรวจขอให้ยืนยันข้อมูลกับลูกค้าก่อน ยังไม่ได้ทำรายการ', ask_customer: v.question || 'ช่วยยืนยันรายละเอียดอีกครั้ง', reasons: v.reasons };
    } else if (v.verdict === 'hold' && name !== 'create_booking') {
      t.state.handoff_at = nowIso();
      await notifyOwner(t.deps, t.settings, `🛑 ผู้ตรวจ (AI) หยุดรายการ ${name} ไว้ให้คุณตรวจ\nเหตุผล: ${(v.reasons || []).join(' / ').slice(0, 400)}\nข้อมูล: ${JSON.stringify(a).slice(0, 300)}\nข้อความล่าสุด: ${String(t.userText || '').slice(0, 200)}\nuserId: ${t.userId}`);
      await audit(t.deps.repo, 'line-bot', null, 'handoff', `ผู้ตรวจหยุด ${name}: ${(v.reasons || []).join(' / ')}`.slice(0, 300));
      result = { ok: false, error: 'held_for_owner', message: 'เรื่องนี้ส่งให้เจ้าของตรวจสอบก่อน เจ้าของจะติดต่อกลับ ยังไม่ได้ทำรายการ' };
    } else {
      t.reviewHold = v.verdict === 'hold' ? (v.reasons.length ? v.reasons : ['ขอให้เจ้าของตรวจ']) : null;
      result = await runTool(name, a, t);
      t.reviewHold = null;
    }
  } else {
    result = await runTool(name, a, t);
  }
  t.effects.toolLog.push(toolLogEntry(name, a, result));
  return result;
}

export async function runTool(name, args, t) {
  const fn = EXECUTORS[name];
  if (!fn) return { ok: false, error: 'unknown_tool' };
  try {
    return await fn(args && typeof args === 'object' ? args : {}, t);
  } catch (err) {
    console.error('tool error', name, err);
    return { ok: false, error: 'tool_failed', message: 'ระบบขัดข้องชั่วคราว' };
  }
}

