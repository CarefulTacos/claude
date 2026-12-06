// Wangjai Assure (วางใจ แอสชัวร์): daily well-being check-in for people who live alone.
// Almost all code, no AI model: the scheduler sends the LINE check-in, reminds, has the voice caller ring, tells
// the emergency contacts, and finally asks the owner to approve "ส่งผู้ช่วยไปที่บ้าน". Humans only at dispatch.
// The medical info card is owner-only: it is never put in a LINE message, an approval card or an AI prompt.
//
// Records (repo.putRecord):
//   assure          AS-XXXXXX   subscriber (deleted 30 days after cancellation unless a dispute is noted)
//   assure-line     <userId>    LINE user → { sub_id, who: person|contact, idx }
//   assure-link     WJA-XXXXXX  one-time link code → { sub_id, who, idx }  (14 days)
//   assure-check    AS-…~YYYY-MM-DD~HHMM   one check-in and its escalation (90 days)
//   assure-incident same id     copy of a check that reached the phone-call stage (1 year)
//   assure-dispatch DSP-…       a home visit approved by the owner (1 year)
//   assure-lead     ASL-…       website interest form (180 days)
import { nowIso } from './http.js';
import { notifyOwner } from './line.js';
import { logActivity } from './activity.js';
import { makeCaller } from './assure-caller.js';
import { bkkToday, addDays, normalizePhone, isYmd } from '../../../web/src/shared/booking-rules.js';
import {
  ASSURE_PLANS, findAssurePlan, escalationLadder, dispatchFee, assurePrice, NOT_EMERGENCY, ASSURE_CONSENT_VERSION,
} from '../../../web/src/shared/assure-plans.js';

export const SUB_STATUS = { pending_onboarding: 'รอเริ่มบริการ', active: 'ใช้งาน', paused: 'พักชั่วคราว', cancelled: 'ยกเลิก' };
export const CHECK_STATE = {
  sent: 'ส่งเช็กอินแล้ว', reminded: 'เตือนแล้ว', calling: 'กำลังโทร', contacts: 'แจ้งผู้ติดต่อแล้ว', escalated: 'รอเจ้าของส่งผู้ช่วย',
  ok: 'ตอบแล้ว สบายดี', safe: 'ผู้ติดต่อยืนยันว่าปลอดภัย', callback: 'ขอให้ติดต่อกลับ', owner_ok: 'เจ้าของยืนยันแล้ว',
  dispatched: 'ส่งผู้ช่วยแล้ว', owner_handled: 'เจ้าของดูแลเอง',
};
const CLOSED = new Set(['ok', 'safe', 'callback', 'owner_ok', 'dispatched', 'owner_handled']);
export const isOpen = (c) => !CLOSED.has(c.state);
/** Board icon: ✅ replied / ⏳ waiting / 📞 calling / 🚨 escalated. */
export function boardIcon(c) {
  if (!c) return '·';
  if (!isOpen(c)) return c.state === 'dispatched' || c.state === 'owner_handled' ? '🚨' : '✅';
  if (c.state === 'sent' || c.state === 'reminded') return '⏳';
  if (c.state === 'calling') return '📞';
  return '🚨';
}

const TTL = { check: 90, incident: 365, dispatch: 365, link: 14, lead: 180, sub: 3650 };
const QUIET_START = 21 * 60;
const QUIET_END = 7 * 60;
const minOfDay = (ms) => Math.floor(((ms + 7 * 3600e3) % 86400e3) / 60e3);
const hm = (t) => (/^\d{2}:\d{2}$/.test(t || '') ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null);
const str = (v, n) => String(v ?? '').replace(/[<>]/g, '').trim().slice(0, n);
const rid = (n = 6) => { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < n; i++) s += A[Math.floor(Math.random() * A.length)]; return s; };
const isLineUser = (u) => typeof u === 'string' && /^U[0-9a-f]{32}$/.test(u);
const enabled = (settings) => settings.agents_assure_enabled !== false;

// ---------- messages (fixed texts; formal, warm; never names a condition) ----------
const T = {
  th: {
    checkin: (n) => `สวัสดีค่ะ คุณ${n} 🌿\nวางใจขอทักทายประจำวันค่ะ วันนี้เป็นอย่างไรบ้างคะ\nรบกวนกด "สบายดี ✅" เพื่อให้ครอบครัวอุ่นใจนะคะ`,
    ok: 'สบายดี ✅', cb: 'ขอให้ติดต่อกลับ', footer: NOT_EMERGENCY.th,
    remind: (n) => `คุณ${n} คะ วางใจยังไม่ได้รับคำตอบเช็กอินวันนี้ค่ะ รบกวนกด "สบายดี ✅" หรือพิมพ์ "สบายดี" สักครู่นะคะ หากไม่ได้รับคำตอบ เราจะโทรหาคุณ${n}ค่ะ`,
    thanks: 'ขอบคุณค่ะ 🙏 วางใจบันทึกแล้วว่าวันนี้สบายดี ขอให้เป็นวันที่ดีนะคะ',
    callback: 'รับทราบค่ะ เจ้าหน้าที่วางใจจะติดต่อกลับโดยเร็วที่สุด\n' + NOT_EMERGENCY.th,
    contact: (n, rel) => `เรียนคุณ${rel ? ' (' + rel + ')' : ''} ค่ะ\nวางใจยังติดต่อคุณ${n}ไม่ได้ตั้งแต่เช็กอินล่าสุด (LINE และโทรศัพท์) รบกวนช่วยติดต่อคุณ${n}แล้วแจ้งผลที่ปุ่มด้านล่างค่ะ\nหากไม่มีผู้ยืนยัน เจ้าของวางใจจะพิจารณาส่งผู้ช่วยไปที่บ้าน`,
    safe: 'ติดต่อได้แล้ว ปลอดภัยดี', unreach: 'ติดต่อไม่ได้',
    contactThanks: 'ขอบคุณมากค่ะ วางใจบันทึกแล้ว 🙏',
    contactUnreach: 'รับทราบค่ะ เราแจ้งเจ้าของวางใจให้พิจารณาส่งผู้ช่วยไปที่บ้านทันทีแล้ว หากเป็นเหตุฉุกเฉินโปรดโทร 1669',
    dispatched: (n) => `วางใจกำลังส่งผู้ช่วยไปที่บ้านคุณ${n}ค่ะ จะแจ้งผลให้ทราบโดยเร็ว หากเป็นเหตุฉุกเฉินโปรดโทร 1669`,
    linked: (n, who) => who === 'person'
      ? `ยินดีต้อนรับสู่ วางใจ แอสชัวร์ ค่ะ คุณ${n} 🌿\nเราจะทักทายทาง LINE ตามเวลาที่ตกลงกันไว้ทุกวัน กด "สบายดี ✅" เมื่อได้รับข้อความนะคะ\nไปค้างนอกบ้าน พิมพ์ "ไม่อยู่บ้าน 3 วัน" · กลับมาแล้ว พิมพ์ "กลับบ้านแล้ว"\n${NOT_EMERGENCY.th}`
      : `ขอบคุณที่เป็นผู้ติดต่อฉุกเฉินของคุณ${n}ค่ะ 🌿 หากวางใจติดต่อคุณ${n}ไม่ได้ เราจะแจ้งที่ LINE นี้\n${NOT_EMERGENCY.th}`,
    away: (d) => `รับทราบค่ะ วางใจจะงดเช็กอินจนถึง ${d} ขอให้เดินทางปลอดภัยนะคะ กลับมาแล้วพิมพ์ "กลับบ้านแล้ว" ได้เลยค่ะ`,
    awayAsk: 'พิมพ์จำนวนวัน เช่น "ไม่อยู่บ้าน 3 วัน" (ไม่เกิน 60 วัน) ได้เลยค่ะ',
    back: 'ยินดีต้อนรับกลับบ้านค่ะ 🌿 วางใจจะเริ่มทักทายตามเวลาเดิมนะคะ',
    summary: (n, ok, all, ym) => `สรุปเช็กอินของคุณ${n} เดือน ${ym}\nตอบกลับ ${ok} จาก ${all} ครั้ง${all - ok ? ` (ต้องโทรตาม ${all - ok} ครั้ง)` : ''}\nขอบคุณที่ไว้วางใจ วางใจ แอสชัวร์ ค่ะ 🌿`,
  },
  en: {
    checkin: (n) => `Good day, ${n} 🌿\nThis is your daily check-in from Wangjai. How are you today?\nPlease tap "I'm fine ✅" so your family can rest easy.`,
    ok: "I'm fine ✅", cb: 'Please call me', footer: NOT_EMERGENCY.en,
    remind: (n) => `${n}, we have not heard back from today's check-in yet. Please tap "I'm fine ✅" or type "fine". If we don't hear from you, we will give you a call.`,
    thanks: 'Thank you 🙏 We have noted that you are well today. Have a lovely day.',
    callback: 'Noted. A Wangjai team member will call you back shortly.\n' + NOT_EMERGENCY.en,
    contact: (n) => `Dear emergency contact,\nWangjai has not been able to reach ${n} since the last check-in (LINE and phone). Please try to reach ${n} and let us know below.\nIf nobody can confirm, the Wangjai owner will consider sending an assistant to the home.`,
    safe: 'Reached, all is well', unreach: 'Cannot reach',
    contactThanks: 'Thank you very much. We have noted it 🙏',
    contactUnreach: 'Noted. We have asked the Wangjai owner to consider sending an assistant to the home right away. In an emergency, call 1669.',
    dispatched: (n) => `Wangjai is sending an assistant to ${n}'s home. We will update you shortly. In an emergency, call 1669.`,
    linked: (n, who) => who === 'person'
      ? `Welcome to Wangjai Assure, ${n} 🌿\nWe will greet you on LINE at the agreed time every day. Tap "I'm fine ✅" when it arrives.\nAway from home? Type "away 3 days". Back? Type "back home".\n${NOT_EMERGENCY.en}`
      : `Thank you for being ${n}'s emergency contact 🌿 If Wangjai cannot reach ${n}, we will tell you here.\n${NOT_EMERGENCY.en}`,
    away: (d) => `Noted. We will pause check-ins until ${d}. Safe travels! Type "back home" when you return.`,
    awayAsk: 'Please type the number of days, e.g. "away 3 days" (up to 60 days).',
    back: 'Welcome home 🌿 Check-ins resume at your usual time.',
    summary: (n, ok, all, ym) => `Check-in summary for ${n}, ${ym}\nReplied ${ok} of ${all} times${all - ok ? ` (followed up by phone ${all - ok} times)` : ''}\nThank you for trusting Wangjai Assure 🌿`,
  },
};
const tx = (lang) => (lang === 'en' ? T.en : T.th);

/** Premium white-green card with two postback buttons (data carries only codes). */
function card(lang, body, buttons) {
  const t = tx(lang);
  return {
    type: 'flex', altText: body.slice(0, 390),
    contents: {
      type: 'bubble',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#17784F', paddingAll: '12px', contents: [{ type: 'text', text: lang === 'en' ? 'Wangjai Assure' : 'วางใจ แอสชัวร์', color: '#FFFFFF', weight: 'bold', size: 'sm' }] },
      body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [
        { type: 'text', text: body, wrap: true, size: 'sm', color: '#14261C' },
        { type: 'text', text: t.footer, wrap: true, size: 'xxs', color: '#4F6457' },
      ] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons.map(([label, data, primary]) => ({
        type: 'button', style: primary ? 'primary' : 'secondary', color: primary ? '#17784F' : undefined, height: 'sm',
        action: { type: 'postback', label, data, displayText: label },
      })) },
    },
  };
}
const checkinCard = (lang, n, checkId) => card(lang, tx(lang).checkin(n), [[tx(lang).ok, `as=ok&c=${checkId}`, true], [tx(lang).cb, `as=cb&c=${checkId}`, false]]);
const remindCard = (lang, n, checkId) => card(lang, tx(lang).remind(n), [[tx(lang).ok, `as=ok&c=${checkId}`, true], [tx(lang).cb, `as=cb&c=${checkId}`, false]]);
const contactCard = (lang, n, rel, checkId) => card(lang, tx(lang).contact(n, rel), [[tx(lang).safe, `as=safe&c=${checkId}`, true], [tx(lang).unreach, `as=unreach&c=${checkId}`, false]]);

// ---------- subscriber validation (admin form) ----------
/** Validate an add/edit form. `current` is the stored record (edit) or null (new). Returns { errors, value }. */
export function validateSubscriber(input, current = null) {
  const e = {};
  const plan = findAssurePlan(input.plan ?? current?.plan);
  if (!plan) e.plan = 'เลือกแพ็กเกจ';
  const v = { ...(current || {}) };
  v.plan = plan ? plan.key : '';
  v.billing = (input.billing ?? current?.billing) === 'annual' ? 'annual' : 'monthly';
  v.language = (input.language ?? current?.language) === 'en' ? 'en' : 'th';
  const prev = (arr, i) => (Array.isArray(arr) ? arr[i] : null) || {};

  const people = (Array.isArray(input.people) ? input.people : current?.people || []).filter((p) => p && (p.nickname || p.phone));
  if (!people.length) e.people = 'ต้องมีผู้รับบริการอย่างน้อย 1 ท่าน';
  if (plan && people.length > plan.max_people) e.people = `แพ็กเกจนี้ดูแลได้ ${plan.max_people} ท่าน`;
  v.people = people.slice(0, 2).map((p, i) => {
    const phone = normalizePhone(p.phone);
    if (!str(p.nickname, 50)) e[`people.${i}.nickname`] = 'กรอกชื่อเรียก';
    if (!phone) e[`people.${i}.phone`] = 'เบอร์โทรไม่ถูกต้อง';
    const old = prev(current?.people, i);
    return { nickname: str(p.nickname, 50), phone: phone || '', line_user_id: old.line_user_id || null };
  });

  const times = [...new Set((Array.isArray(input.checkin_times) ? input.checkin_times : String(input.checkin_times ?? (current?.checkin_times || []).join(',')).split(/[,\s]+/)).map((x) => String(x).trim()).filter(Boolean))].sort();
  if (!times.length) e.checkin_times = 'ใส่เวลาเช็กอินอย่างน้อย 1 เวลา';
  if (plan && times.length > plan.checkins_per_day) e.checkin_times = `แพ็กเกจนี้เช็กอินได้วันละ ${plan.checkins_per_day} ครั้ง`;
  if (times.some((t) => hm(t) === null || hm(t) < QUIET_END || hm(t) > QUIET_START - 60)) e.checkin_times = 'เวลาเช็กอินต้องอยู่ระหว่าง 07:00–20:00 (ไม่รบกวนเวลานอน)';
  v.checkin_times = times;

  const contacts = (Array.isArray(input.contacts) ? input.contacts : current?.contacts || []).filter((c) => c && (c.name || c.phone));
  if (!contacts.length) e.contacts = 'ต้องมีผู้ติดต่อฉุกเฉินอย่างน้อย 1 ท่าน';
  if (plan && contacts.length > plan.contacts) e.contacts = `แพ็กเกจนี้มีผู้ติดต่อฉุกเฉินได้ ${plan.contacts} ท่าน`;
  v.contacts = contacts.slice(0, 4).map((c, i) => {
    const phone = normalizePhone(c.phone);
    if (!str(c.name, 60)) e[`contacts.${i}.name`] = 'กรอกชื่อ';
    if (!phone) e[`contacts.${i}.phone`] = 'เบอร์โทรไม่ถูกต้อง';
    const old = prev(current?.contacts, i);
    return { name: str(c.name, 60), relation: str(c.relation, 40), phone: phone || '', line_user_id: old.line_user_id || null };
  });

  const k = input.keyholder ?? current?.keyholder ?? {};
  v.keyholder = { name: str(k.name, 80), phone: k.phone ? normalizePhone(k.phone) || '' : '', note: str(k.note, 300) };
  if (k.phone && !v.keyholder.phone) e['keyholder.phone'] = 'เบอร์โทรไม่ถูกต้อง';
  v.address = str(input.address ?? current?.address, 300);
  v.medical_card = str(input.medical_card ?? current?.medical_card, 1500);
  v.notes = str(input.notes ?? current?.notes, 500);
  v.dispute_hold = !!(input.dispute_hold ?? current?.dispute_hold);

  // Consent must come from the subscriber themselves (not only from family).
  const consented = input.consent_subscriber === true || (input.consent_subscriber === undefined && current?.consent?.subscriber);
  if (!consented) e.consent_subscriber = 'ต้องได้รับความยินยอมจากผู้รับบริการเอง (ไม่ใช่แค่ครอบครัว)';
  const method = ['self_form', 'phone_recorded', 'in_person'].includes(input.consent_method) ? input.consent_method : current?.consent?.method || 'phone_recorded';
  v.consent = consented
    ? (current?.consent?.subscriber ? current.consent : { subscriber: true, method, at: nowIso(), version: ASSURE_CONSENT_VERSION })
    : { subscriber: false };
  return { errors: e, value: v };
}

/** Requirements to switch a subscriber on (onboarding done). Empty list = ready. */
export function onboardingGaps(sub) {
  const g = [];
  if (!sub.consent || !sub.consent.subscriber) g.push('ความยินยอมของผู้รับบริการ');
  if (!sub.keyholder || !sub.keyholder.name || !sub.keyholder.phone) g.push('ผู้ถือกุญแจ/นิติบุคคลอาคาร');
  if (!sub.address) g.push('ที่อยู่สำหรับส่งผู้ช่วย');
  if (!(sub.contacts || []).length) g.push('ผู้ติดต่อฉุกเฉิน');
  return g;
}

// ---------- records ----------
export const getSub = (repo, id) => repo.getRecord('assure', id);
export async function listSubs(repo) { return (await repo.listRecords('assure')).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))); }
export async function saveSub(repo, sub) {
  const ttlDays = sub.status === 'cancelled' && !sub.dispute_hold ? 30 : TTL.sub;
  return repo.putRecord('assure', sub.id, sub, { ttlDays });
}
export async function createSub(repo, value) {
  const id = `AS-${rid()}`;
  const sub = { ...value, id, status: 'pending_onboarding', away_until: null, created_at: nowIso(), onboarded_at: null, cancelled_at: null };
  return repo.putRecord('assure', id, sub, { ttlDays: TTL.sub, expectVersion: null });
}
async function saveCheck(repo, c) {
  const saved = await repo.putRecord('assure-check', c.id, c, { ttlDays: TTL.check });
  if (c.incident) await repo.putRecord('assure-incident', c.id, { ...c, version: undefined }, { ttlDays: TTL.incident });
  return saved;
}
const step = (c, at, s, note = '') => { c.timeline = [...(c.timeline || []), { at, step: s, note: String(note).slice(0, 160) }].slice(-40); };

/** One-time link codes for each person and contact without a linked LINE account. */
export async function issueLinkCodes(repo, sub) {
  const out = [];
  for (const [who, list] of [['person', sub.people || []], ['contact', sub.contacts || []]]) {
    for (let idx = 0; idx < list.length; idx++) {
      if (list[idx].line_user_id) continue;
      const code = `WJA-${rid()}`;
      await repo.putRecord('assure-link', code, { sub_id: sub.id, who, idx }, { ttlDays: TTL.link });
      out.push({ who, idx, name: who === 'person' ? list[idx].nickname : list[idx].name, code });
    }
  }
  return out;
}

async function closeOpenChecks(deps, sub, state, by, nowMs, settings) {
  const at = new Date(nowMs).toISOString();
  const closed = [];
  for (const c of await deps.repo.listRecords('assure-check')) {
    if (c.sub_id !== sub.id || !isOpen(c)) continue;
    const was = c.state;
    c.state = state;
    c.closed_at = at;
    c.closed_by = by;
    step(c, at, state, by);
    await saveCheck(deps.repo, c);
    closed.push(c.id);
    if (c.approval_id) {
      const a = await deps.repo.getApproval(c.approval_id);
      if (a && a.status === 'pending') {
        await deps.repo.updateApproval(a.id, { status: 'rejected', decided_by: 'system', decided_at: at, note: `ไม่ต้องส่งแล้ว: ${CHECK_STATE[state]}` }, { status: 'pending' });
        await notifyOwner(deps, settings, `✅ ${sub.id}: ${CHECK_STATE[state]} (${by}) ยกเลิกคำขอส่งผู้ช่วย ${a.id} แล้ว`);
      }
    } else if (['calling', 'contacts', 'escalated'].includes(was)) {
      await notifyOwner(deps, settings, `✅ ${sub.id}: ${CHECK_STATE[state]} (${by})`);
    }
    await logActivity(deps.repo, { role: 'guardian', kind: 'closed', ref: sub.id, note: CHECK_STATE[state] }, nowMs);
  }
  return closed;
}

// ---------- LINE: text and postbacks from subscribers and contacts ----------
const LINK_RE = /\bWJA-[A-Z0-9]{6}\b/i;
const FINE_RE = /^(สบายดี|ok\b|okay\b|fine\b|i'?m fine|i am fine)/i; // \b does not work after Thai letters
const AWAY_RE = /^(ไม่อยู่บ้าน|away)/i;
const BACK_RE = /^(กลับบ้านแล้ว|กลับมาแล้ว|back home|i'?m back)/i;

/** Returns { messages } when the text was an Assure command, else null (the concierge answers as usual). */
export async function handleAssureText(deps, settings, { userId, text }, nowMs = Date.now()) {
  const t = String(text || '').trim();
  const link = LINK_RE.exec(t);
  if (link) {
    const code = link[0].toUpperCase();
    const l = await deps.repo.getRecord('assure-link', code);
    if (!l) return { messages: ['รหัสนี้ใช้ไม่ได้หรือหมดอายุแล้วค่ะ กรุณาติดต่อเจ้าหน้าที่วางใจเพื่อขอรหัสใหม่'] };
    const sub = await getSub(deps.repo, l.sub_id);
    if (!sub || sub.status === 'cancelled') return { messages: ['รหัสนี้ใช้ไม่ได้แล้วค่ะ'] };
    const list = l.who === 'person' ? sub.people : sub.contacts;
    if (!list || !list[l.idx]) return { messages: ['รหัสนี้ใช้ไม่ได้แล้วค่ะ'] };
    list[l.idx].line_user_id = userId;
    await saveSub(deps.repo, sub);
    await deps.repo.putRecord('assure-line', userId, { sub_id: sub.id, who: l.who, idx: l.idx }, { ttlDays: TTL.sub });
    await deps.repo.deleteRecord('assure-link', code);
    await logActivity(deps.repo, { role: 'guardian', kind: 'link', ref: sub.id, note: l.who === 'person' ? 'ผู้รับบริการผูก LINE แล้ว' : 'ผู้ติดต่อฉุกเฉินผูก LINE แล้ว' }, nowMs);
    const name = l.who === 'person' ? list[l.idx].nickname : (sub.people[0] || {}).nickname || '';
    return { messages: [tx(sub.language).linked(name, l.who)] };
  }
  const map = await deps.repo.getRecord('assure-line', userId);
  if (!map || map.who !== 'person') return null;
  const sub = await getSub(deps.repo, map.sub_id);
  if (!sub || sub.status === 'cancelled') return null;
  const L = tx(sub.language);
  // "สบายดี" / "ok" counts as a check-in reply only while a check-in is open (otherwise the concierge answers).
  if (FINE_RE.test(t) && (await deps.repo.listRecords('assure-check')).some((c) => c.sub_id === sub.id && isOpen(c))) {
    await closeOpenChecks(deps, sub, 'ok', `LINE ${(sub.people[map.idx] || {}).nickname || ''}`.trim(), nowMs, settings);
    return { messages: [L.thanks] };
  }
  if (AWAY_RE.test(t)) {
    const m = /(\d{1,2})/.exec(t);
    const days = m ? Number(m[1]) : 0;
    if (!days || days > 60) return { messages: [L.awayAsk] };
    sub.away_until = addDays(bkkToday(nowMs), days);
    await saveSub(deps.repo, sub);
    await closeOpenChecks(deps, sub, 'ok', 'แจ้งไม่อยู่บ้าน', nowMs, settings);
    await logActivity(deps.repo, { role: 'guardian', kind: 'away', ref: sub.id, note: `งดเช็กอินถึง ${sub.away_until}` }, nowMs);
    return { messages: [L.away(sub.away_until)] };
  }
  if (BACK_RE.test(t) && sub.away_until) {
    sub.away_until = null;
    await saveSub(deps.repo, sub);
    return { messages: [L.back] };
  }
  return null;
}

/** Postback `as=ok|cb|safe|unreach&c=<checkId>` from a linked person/contact. Returns null if not an Assure postback. */
export async function handleAssurePostback(deps, settings, { userId, data }, nowMs = Date.now()) {
  const q = new URLSearchParams(String(data || ''));
  const act = q.get('as');
  if (!act) return null;
  const checkId = q.get('c') || '';
  const map = await deps.repo.getRecord('assure-line', userId);
  if (!map || !['ok', 'cb', 'safe', 'unreach'].includes(act)) return { messages: [], ignored: 'not linked' };
  const sub = await getSub(deps.repo, map.sub_id);
  if (!sub || !checkId.startsWith(sub.id + '~')) return { messages: [], ignored: 'not this subscriber' };
  const L = tx(sub.language);
  const who = map.who === 'person' ? (sub.people[map.idx] || {}).nickname : (sub.contacts[map.idx] || {}).name;
  if (map.who === 'person' && act === 'ok') { await closeOpenChecks(deps, sub, 'ok', `LINE ${who || ''}`.trim(), nowMs, settings); return { messages: [L.thanks] }; }
  if (map.who === 'person' && act === 'cb') {
    await closeOpenChecks(deps, sub, 'callback', `LINE ${who || ''}`.trim(), nowMs, settings);
    await notifyOwner(deps, settings, `📞 ${sub.id}: คุณ${who || ''} กด "ขอให้ติดต่อกลับ" ในเช็กอิน Assure กรุณาโทรกลับ (เบอร์ในหน้า Assure)`);
    return { messages: [L.callback] };
  }
  if (map.who === 'contact' && act === 'safe') { await closeOpenChecks(deps, sub, 'safe', `ผู้ติดต่อ ${who || ''}`.trim(), nowMs, settings); return { messages: [L.contactThanks] }; }
  if (map.who === 'contact' && act === 'unreach') {
    const c = await deps.repo.getRecord('assure-check', checkId);
    if (c && isOpen(c)) {
      step(c, new Date(nowMs).toISOString(), 'unreach', `ผู้ติดต่อ ${who || ''}`.trim());
      if (!c.approval_id) await requestDispatch(deps, settings, sub, c, nowMs, 'ผู้ติดต่อฉุกเฉินแจ้งว่าติดต่อไม่ได้');
      else await saveCheck(deps.repo, c);
    }
    return { messages: [L.contactUnreach] };
  }
  return { messages: [], ignored: 'not allowed' };
}

// ---------- escalation ----------
async function pushPeople(deps, sub, msgFn) {
  let n = 0;
  for (const p of sub.people || []) if (isLineUser(p.line_user_id)) { const r = await deps.line.push(p.line_user_id, [msgFn(p)]); if (r && r.ok) n++; }
  return n;
}
async function callAll(caller, list, purpose, sub, c, at) {
  const out = [];
  for (const x of list) {
    if (!x.phone) continue;
    const r = await caller.call({ to: x.phone, lang: sub.language, purpose, ref: c.id });
    out.push({ at, to: x.phone.slice(-4), purpose, status: r.status, provider: r.provider });
  }
  c.calls = [...(c.calls || []), ...out].slice(-20);
  return out;
}
const callNote = (calls) => (calls.length ? calls.map((x) => `…${x.to}: ${x.status === 'placed' ? 'โทรออกแล้ว' : x.status === 'skipped' ? 'ไม่ได้โทรจริง (ยังไม่ตั้งค่าผู้ให้บริการโทร)' : 'โทรไม่สำเร็จ'}`).join(', ') : 'ไม่มีเบอร์');

async function requestDispatch(deps, settings, sub, c, nowMs, why) {
  const at = new Date(nowMs).toISOString();
  const plan = findAssurePlan(sub.plan);
  const ym = bkkToday(nowMs).slice(0, 7);
  const used = (await deps.repo.listRecords('assure-dispatch')).filter((d) => d.sub_id === sub.id && String(d.created_at).slice(0, 7) === ym).length;
  const fee = dispatchFee(sub.plan, used);
  const k = sub.keyholder || {};
  // Imported lazily: approvals.js imports this file for the dispatch decision.
  const { requestApproval } = await import('./approvals.js');
  const a = await requestApproval(deps, settings, {
    type: 'assure_dispatch', reasons: [why, plan && plan.senior_dispatch ? 'แพ็กเกจ Signature: ส่งผู้ช่วยอาวุโส (Senior)' : 'ส่งผู้ช่วยที่ผ่านการเทรน', fee ? `ค่าส่งผู้ช่วย ฿${fee.toLocaleString('en-US')}` : 'รวมในแพ็กเกจเดือนนี้'],
    summary: `${sub.id} · ${plan ? plan.name : sub.plan}\nผู้รับบริการ: ${(sub.people || []).map((p) => `คุณ${p.nickname} ${p.phone}`).join(', ')}\nที่อยู่: ${sub.address || '-'}\nผู้ถือกุญแจ/นิติ: ${k.name || '-'} ${k.phone || ''}${k.note ? ' · ' + k.note : ''}\nผู้ช่วยห้ามงัดเข้าบ้าน: ติดต่อนิติ/ผู้ถือกุญแจ และโทร 1669 / 191 เมื่อจำเป็น\nบัตรข้อมูลสุขภาพ: ดูในหน้า Assure`,
    extra: { record_id: sub.id, check_id: c.id, fee },
  });
  c.approval_id = a.id;
  c.state = 'escalated';
  c.incident = true;
  step(c, at, 'dispatch_requested', `${a.id}: ${why}`);
  await saveCheck(deps.repo, c);
  await logActivity(deps.repo, { role: 'guardian', kind: 'dispatch', outcome: 'held', ref: sub.id, note: `ขอเจ้าของส่งผู้ช่วยไปที่บ้าน (${a.id})` }, nowMs);
  return a;
}

/** Owner decided on "ส่งผู้ช่วยไปที่บ้าน" (called from decideApproval). */
export async function assureDispatchDecision(deps, a, status, by, nowMs = Date.now()) {
  const c = await deps.repo.getRecord('assure-check', a.check_id);
  const sub = await getSub(deps.repo, a.record_id);
  if (!c || !sub || !isOpen(c)) return null;
  const at = new Date(nowMs).toISOString();
  if (status === 'approved') {
    const plan = findAssurePlan(sub.plan);
    const id = `DSP-${Date.now().toString(36).toUpperCase()}${rid(3)}`;
    const d = { sub_id: sub.id, check_id: c.id, approval_id: a.id, plan: sub.plan, fee: Number(a.fee) || 0, senior_required: !!(plan && plan.senior_dispatch),
      status: 'open', assistant_id: null, created_at: at, done_at: null, note: '' };
    await deps.repo.putRecord('assure-dispatch', id, d, { ttlDays: TTL.dispatch, expectVersion: null });
    c.state = 'dispatched';
    c.dispatch_id = id;
    c.closed_at = at;
    step(c, at, 'dispatched', `${id} โดย ${by}`);
    await saveCheck(deps.repo, c);
    const n = (sub.people[0] || {}).nickname || '';
    for (const x of sub.contacts || []) if (isLineUser(x.line_user_id)) await deps.line.push(x.line_user_id, tx(sub.language).dispatched(n));
    await logActivity(deps.repo, { role: 'guardian', kind: 'dispatch', ref: sub.id, note: `เจ้าของอนุมัติส่งผู้ช่วย ${id}` }, nowMs);
    return id;
  }
  c.state = 'owner_handled';
  c.closed_at = at;
  step(c, at, 'owner_handled', by);
  await saveCheck(deps.repo, c);
  return null;
}

/**
 * Scheduler (every 15 min): advance every open check one step, then send due check-ins.
 * Returns counts for the job log.
 */
export async function assureTick(deps, settings, nowMs = Date.now()) {
  const out = { sent: 0, reminded: 0, called: 0, contacts: 0, dispatch: 0, away: 0, skipped: '' };
  if (!enabled(settings)) return { ...out, skipped: 'assure off' };
  const caller = deps.assureCaller || makeCaller(settings, deps.env || {}, deps.connectStart || null);
  const at = new Date(nowMs).toISOString();
  const today = bkkToday(nowMs);
  const nowMin = minOfDay(nowMs);
  const subs = (await listSubs(deps.repo)).filter((s) => s.status === 'active');
  const byId = Object.fromEntries(subs.map((s) => [s.id, s]));
  const checks = await deps.repo.listRecords('assure-check');

  // 1) escalation ladder for open checks (one step per tick; running escalations continue at night)
  for (const c of checks.filter(isOpen)) {
    const sub = byId[c.sub_id];
    if (!sub) continue;
    if (c.state === 'escalated') continue; // waiting for the owner
    const L = escalationLadder(sub.plan);
    const mins = (nowMs - Date.parse(c.sent_at)) / 60e3;
    const n = (sub.people[0] || {}).nickname || '';
    if (!c.reminded_at && mins >= L.remind && mins < L.call1) {
      c.reminded_at = at; c.state = 'reminded';
      const pushed = await pushPeople(deps, sub, (p) => remindCard(sub.language, p.nickname, c.id));
      step(c, at, 'remind', pushed ? 'ส่งข้อความเตือนทาง LINE' : 'ไม่มี LINE ที่ผูกไว้');
      await saveCheck(deps.repo, c); out.reminded++;
      await logActivity(deps.repo, { role: 'guardian', kind: 'remind', ref: sub.id, note: 'ยังไม่ตอบเช็กอิน: เตือนแล้ว' }, nowMs);
    } else if (!c.call1_at && mins >= L.call1) {
      c.call1_at = at; c.state = 'calling'; c.incident = true;
      const calls = await callAll(caller, sub.people, 'checkin', sub, c, at);
      step(c, at, 'call1', callNote(calls));
      await saveCheck(deps.repo, c); out.called++;
      await notifyOwner(deps, settings, `📞 ${sub.id}: คุณ${n} ยังไม่ตอบเช็กอิน Assure (${CHECK_STATE.calling})`);
      await logActivity(deps.repo, { role: 'guardian', kind: 'call', outcome: calls.some((x) => x.status === 'failed') ? 'failed' : 'ok', ref: sub.id, note: `โทรครั้งที่ 1: ${callNote(calls)}` }, nowMs);
    } else if (c.call1_at && !c.call2_at && mins >= L.call2) {
      c.call2_at = at;
      const calls = await callAll(caller, sub.people, 'checkin', sub, c, at);
      step(c, at, 'call2', callNote(calls));
      await saveCheck(deps.repo, c); out.called++;
      await logActivity(deps.repo, { role: 'guardian', kind: 'call', outcome: calls.some((x) => x.status === 'failed') ? 'failed' : 'ok', ref: sub.id, note: `โทรครั้งที่ 2: ${callNote(calls)}` }, nowMs);
    } else if (c.call2_at && !c.contacts_at && mins >= L.contacts) {
      c.contacts_at = at; c.state = 'contacts';
      let pushed = 0;
      for (const x of sub.contacts || []) if (isLineUser(x.line_user_id)) { const r = await deps.line.push(x.line_user_id, [contactCard(sub.language, n, x.relation, c.id)]); if (r && r.ok) pushed++; }
      const calls = await callAll(caller, sub.contacts || [], 'contact', sub, c, at);
      step(c, at, 'contacts', `LINE ${pushed} ท่าน · ${callNote(calls)}`);
      await saveCheck(deps.repo, c); out.contacts++;
      await notifyOwner(deps, settings, `🚨 ${sub.id}: ติดต่อคุณ${n}ไม่ได้ แจ้งผู้ติดต่อฉุกเฉินแล้ว ถ้าไม่มีใครยืนยันภายใน ${L.dispatch - L.contacts} นาที จะส่งการ์ดขอส่งผู้ช่วย`);
      await logActivity(deps.repo, { role: 'guardian', kind: 'contacts', outcome: 'held', ref: sub.id, note: `แจ้งผู้ติดต่อฉุกเฉิน ${(sub.contacts || []).length} ท่าน` }, nowMs);
    } else if (c.contacts_at && !c.approval_id && mins >= L.dispatch) {
      await requestDispatch(deps, settings, sub, c, nowMs, `ไม่มีผู้ยืนยันว่าปลอดภัยภายใน ${Math.round(L.dispatch / 60)} ชม. หลังเช็กอิน`);
      out.dispatch++;
    }
  }

  // 2) new check-ins due now (07:00–21:00 only; one open check per subscriber)
  const open = new Set(checks.filter(isOpen).map((c) => c.sub_id));
  const have = new Set(checks.map((c) => c.id));
  if (nowMin >= QUIET_END && nowMin < QUIET_START) {
    for (const sub of subs) {
      if (sub.away_until && sub.away_until >= today) { out.away++; continue; }
      if (open.has(sub.id)) continue;
      for (const t of sub.checkin_times || []) {
        const slot = hm(t);
        const id = `${sub.id}~${today}~${t.replace(':', '')}`;
        if (slot === null || nowMin < slot || have.has(id)) continue;
        // a slot missed by more than 3 h (e.g. outage) is skipped rather than sent late
        if (nowMin - slot > 180) continue;
        const c = { sub_id: sub.id, date: today, slot: t, sent_at: at, state: 'sent', timeline: [], calls: [], incident: false };
        const pushed = await pushPeople(deps, sub, (p) => checkinCard(sub.language, p.nickname, id));
        step(c, at, 'sent', pushed ? `ส่งเช็กอินทาง LINE ${pushed} ท่าน` : 'ไม่มี LINE ที่ผูกไว้ จะโทรตามเวลา');
        await deps.repo.putRecord('assure-check', id, c, { ttlDays: TTL.check, expectVersion: null });
        out.sent++;
        await logActivity(deps.repo, { role: 'guardian', kind: 'checkin', ref: sub.id, note: `เช็กอินรอบ ${t}` }, nowMs);
        break; // one check-in at a time per subscriber
      }
    }
  }

  // 3) premium extras: weekly friendly call (Sunday 10:00–12:00) and monthly family summary (1st, 10:00–12:00)
  if (nowMin >= 600 && nowMin < 720) {
    const dow = new Date(nowMs + 7 * 3600e3).getUTCDay();
    for (const sub of subs) {
      const plan = findAssurePlan(sub.plan);
      if (!plan) continue;
      if (plan.weekly_call && dow === 0 && !(sub.away_until && sub.away_until >= today) && (await deps.repo.onceOnly(`assure-weekly:${sub.id}:${today}`, 8 * 86400))) {
        const calls = [];
        for (const p of sub.people) if (p.phone) { const r = await caller.call({ to: p.phone, lang: sub.language, purpose: 'companion', ref: sub.id }); calls.push({ to: p.phone.slice(-4), status: r.status }); }
        await logActivity(deps.repo, { role: 'guardian', kind: 'companion', ref: sub.id, note: `โทรคุยประจำสัปดาห์: ${callNote(calls)}` }, nowMs);
      }
      if (plan.monthly_summary && today.endsWith('-01') && (await deps.repo.onceOnly(`assure-summary:${sub.id}:${today}`, 40 * 86400))) {
        const last = addDays(today, -1).slice(0, 7);
        const mine = checks.filter((c) => c.sub_id === sub.id && String(c.date).startsWith(last));
        const ok = mine.filter((c) => c.state === 'ok' && !c.call1_at).length;
        const n = (sub.people[0] || {}).nickname || '';
        for (const x of sub.contacts || []) if (isLineUser(x.line_user_id)) await deps.line.push(x.line_user_id, tx(sub.language).summary(n, ok, mine.length, last));
        await logActivity(deps.repo, { role: 'guardian', kind: 'summary', ref: sub.id, note: `สรุปเดือน ${last}: ตอบ ${ok}/${mine.length}` }, nowMs);
      }
    }
  }
  return out;
}

/** Owner closes an open incident after confirming by phone. */
export async function ownerConfirmOk(deps, settings, sub, nowMs = Date.now()) {
  return closeOpenChecks(deps, sub, 'owner_ok', 'เจ้าของ', nowMs, settings);
}

// ---------- admin views ----------
/** Today's board + subscribers (medical card included: owner-only screen). */
export async function assureOverview(repo, nowMs = Date.now()) {
  const today = bkkToday(nowMs);
  const subs = await listSubs(repo);
  const checks = await repo.listRecords('assure-check');
  const board = subs.filter((s) => s.status === 'active').map((s) => {
    const mine = checks.filter((c) => c.sub_id === s.id).sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));
    const latest = mine[0] || null;
    const todays = mine.filter((c) => c.date === today);
    const away = !!(s.away_until && s.away_until >= today);
    return { id: s.id, name: (s.people || []).map((p) => p.nickname).join(' · '), plan: s.plan, away, away_until: s.away_until,
      slots: (s.checkin_times || []).map((t) => { const c = todays.find((x) => x.slot === t); return { time: t, icon: c ? boardIcon(c) : away ? '🏖' : '·', state: c ? c.state : null }; }),
      latest: latest && isOpen(latest) ? { id: latest.id, state: latest.state, label: CHECK_STATE[latest.state], icon: boardIcon(latest) } : null };
  });
  const dispatches = (await repo.listRecords('assure-dispatch')).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 50);
  const leads = (await repo.listRecords('assure-lead')).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 100);
  return { today, plans: ASSURE_PLANS, subscribers: subs.map((s) => ({ ...s, price: assurePrice(s.plan, s.billing), gaps: onboardingGaps(s) })), board, dispatches, leads, states: CHECK_STATE, statuses: SUB_STATUS };
}

export async function subscriberTimeline(repo, id) {
  const checks = (await repo.listRecords('assure-check')).filter((c) => c.sub_id === id);
  const incidents = (await repo.listRecords('assure-incident')).filter((c) => c.sub_id === id && !checks.some((x) => x.id === c.id));
  return [...checks, ...incidents].sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at))).slice(0, 60)
    .map((c) => ({ id: c.id, date: c.date, slot: c.slot, state: c.state, label: CHECK_STATE[c.state], icon: boardIcon(c), timeline: c.timeline || [], approval_id: c.approval_id || null, dispatch_id: c.dispatch_id || null }));
}

// ---------- website interest form ----------
export function validateLead(body) {
  const e = {};
  const v = {
    name: str(body.name, 80), phone: normalizePhone(body.phone) || '', line_id: str(body.line_id, 80), email: str(body.email, 120),
    for_whom: body.for_whom === 'family' ? 'family' : 'self', plan: findAssurePlan(body.plan) ? body.plan : '', language: body.language === 'en' ? 'en' : 'th',
    note: str(body.note, 800),
  };
  if (!v.name) e.name = 'กรอกชื่อ';
  if (!v.phone) e.phone = 'เบอร์โทรไม่ถูกต้อง (เช่น 0812345678)';
  if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) e.email = 'อีเมลไม่ถูกต้อง';
  if (body.consent !== true) e.consent = 'ต้องยินยอมให้ติดต่อกลับก่อนส่ง';
  return { errors: e, value: v };
}
export async function saveLead(repo, v) {
  const id = `ASL-${Date.now().toString(36).toUpperCase()}${rid(4)}`;
  await repo.putRecord('assure-lead', id, { ...v, status: 'new', created_at: nowIso() }, { ttlDays: TTL.lead, expectVersion: null });
  return id;
}

export { isYmd };
