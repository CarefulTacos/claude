// Human-in-the-loop approvals: which bookings wait for the owner, the Approval records, the owner's
// LINE buttons, the decision effects, and the reminder/timeout job. All rules are code, not the model.
//
// Approval { id, type: booking|refund|complaint|training|applicant|slip|assure_dispatch (record_id = AS-…, check_id, fee)|tier (assistant_id, to_tier), booking_id?, booking_code?, refund_id?,
//            line_user_id?, assistant_id? (training), record_id? (applicant), amount?/payment_id?/kind? (slip),
//            reasons[], summary, created_at, status: pending|approved|rejected, decided_by, decided_at, note,
//            last_reminded_at?, customer_wait_notice_at? }
import { audit, thaiDate, baht, STATUS, hoursBefore, purposeLabel } from './bookings.js';
import { notifyOwner } from './line.js';
import { loadSettings, saveSettings, ownerIds } from './settings.js';
import { nowIso } from './http.js';
import { confirmBooking, approveRefund, markPaid } from './ops.js';
import { DISTRICTS, OTHER_PURPOSE, bkkToday } from '../../../web/src/shared/booking-rules.js';
import { findPackage } from '../../../web/src/shared/pricing.js';
import { assureDispatchDecision } from './assure.js';

export const APPROVAL_STATUS = { pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว', rejected: 'ไม่อนุมัติ' };
export const APPROVAL_TYPES = { booking: 'การจอง', refund: 'คืนเงิน', complaint: 'ข้อร้องเรียน', training: 'ผู้ช่วยเทรนครบ', applicant: 'ผู้สมัครงาน', slip: 'สลิปโอนเงิน', assure_dispatch: 'ส่งผู้ช่วยไปที่บ้าน (Assure)', tier: 'เลื่อนระดับผู้ช่วย' };

// Fixed customer texts (the model never words these).
export const TEXT = {
  HOLD: 'ได้รับคำขอแล้ว รอเจ้าหน้าที่ยืนยัน ปกติภายใน 2 ชั่วโมง (07:00–21:00)',
  STILL_WAITING: (code) => `นัด ${code} ยังรอยืนยันอยู่ค่ะ เจ้าหน้าที่จะแจ้งผลโดยเร็ว (07:00–21:00) ขออภัยที่ให้รอนะคะ`,
  REJECT: (code) => `ขออภัยค่ะ เราไม่สามารถรับนัด ${code} ได้ในครั้งนี้ และไม่มีการเรียกเก็บเงินใด ๆ\nถ้าต้องการเลือกวันหรือเวลาอื่น พิมพ์บอกได้เลยค่ะ หรือพิมพ์ "ขอคุยกับเจ้าหน้าที่" ให้เจ้าของติดต่อกลับ`,
  TIMEOUT: (code) => `ขออภัย รับคิวนี้ไม่ทัน (นัด ${code}) เพราะยืนยันไม่ทันก่อนเวลานัด และไม่มีการเรียกเก็บเงินใด ๆ ค่ะ ถ้าต้องการเลือกวันอื่น พิมพ์บอกได้เลยค่ะ`,
  COMPLAINT: 'ขออภัยในความไม่สะดวกค่ะ 🙏 เราส่งเรื่องนี้ให้เจ้าของแล้ว เจ้าของจะติดต่อกลับด้วยตัวเองโดยเร็ว (ถ้าฉุกเฉินโทร 1669)',
  REFUND_HELD: 'ยอดคืนเงินคำนวณตามนโยบายแล้ว รอเจ้าหน้าที่อนุมัติก่อนคืนเงินค่ะ',
};

export const OFFICE_HOURS = [7, 21]; // Bangkok, reminders and "still waiting" notices only
const REMIND_EVERY_MS = 2 * 3600e3;
const OUTSIDE_BANGKOK = ['นนทบุรี', 'ปทุมธานี', 'สมุทรปราการ', 'สมุทรสาคร', 'นครปฐม', 'ฉะเชิงเทรา', 'อยุธยา', 'ชลบุรี', 'พัทยา', 'หัวหิน', 'ต่างจังหวัด', 'จังหวัด'];

const minutes = (t) => (/^\d{2}:\d{2}$/.test(t || '') ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null);

/** First booking for this customer: no other non-cancelled booking for the same LINE user or phone. */
export async function isFirstBooking(repo, b) {
  const all = await repo.listBookings();
  return !all.some((x) => x.id !== b.id && x.status !== 'cancelled' && ((b.line_user_id && x.line_user_id === b.line_user_id) || (b.booker_phone && x.booker_phone === b.booker_phone)));
}

/**
 * Reasons a booking must wait for the owner (empty = fully automatic). Trips that need lifting never get
 * here: validateBooking refuses them (no-lift rule).
 * opts: { first, channel, destinationInBangkok (true/false/undefined), returnTime, extraStops }
 */
export function holdReasons(b, settings, opts = {}) {
  const r = [];
  if (opts.channel === 'web') r.push('จองผ่านเว็บ (ยืนยันโดยเจ้าของทุกครั้ง)');
  if (opts.first) r.push('ลูกค้าใหม่ (จองครั้งแรก)');
  const text = [b.health_notes, b.communication_other, b.errands, b.purpose_other, b.stops].join(' ').toLowerCase();
  const hits = (settings.risk_keywords || []).filter((k) => k && text.includes(String(k).toLowerCase()));
  if (hits.length) r.push(`สุขภาพ/การเคลื่อนไหวต้องดูแลพิเศษ: ${[...new Set(hits)].join(', ')}`);
  if (b.purpose === OTHER_PURPOSE) r.push('ธุระนอกเมนู (อื่น ๆ)');
  if (!DISTRICTS.includes(b.district)) r.push('ที่รับอยู่นอกเขตกรุงเทพฯ');
  const dest = String(b.destination || '');
  if (opts.destinationInBangkok === false || OUTSIDE_BANGKOK.some((k) => dest.includes(k))) r.push('ปลายทางอยู่นอกกรุงเทพฯ');
  else if (opts.channel === 'line' && opts.destinationInBangkok !== true) r.push('ยังไม่ได้ยืนยันว่าปลายทางอยู่ในกรุงเทพฯ');
  const pickup = minutes(b.pickup_time) ?? null;
  if (minutes(b.start_time) >= 18 * 60 || (pickup !== null && pickup >= 18 * 60)) r.push('รับช่วงเย็น (18:00 เป็นต้นไป)');
  const pkg = findPackage(settings, b.package_key);
  const estEnd = minutes(opts.returnTime) ?? (minutes(b.start_time) !== null && pkg ? minutes(b.start_time) - 60 + pkg.hours * 60 : null);
  if (estEnd !== null && estEnd > 20 * 60) r.push(`คาดว่ากลับหลัง 20:00 (ประมาณ ${String(Math.floor(estEnd / 60) % 24).padStart(2, '0')}:${String(estEnd % 60).padStart(2, '0')})`);
  const stops = String(b.stops || '').split('\n').filter((l) => l.trim()).length + (opts.extraStops || 0);
  if (stops > 3) r.push(`จุดแวะ ${stops} จุด (มากกว่า 3)`);
  if (b.second_person) r.push('ไป 2 ท่าน');
  return r;
}

export function bookingSummary(b) {
  return `${b.code} ${thaiDate(b.date)} ถึงปลายทาง ${b.start_time}\n${purposeLabel(b)} · เขต${b.district} → ${b.destination}\nผู้สูงอายุ: ${b.elder_name}${b.elder_age ? ` (${b.elder_age} ปี)` : ''} · ${b.mobility || '-'}\nผู้จอง: ${b.booker_name} ${b.booker_phone}`;
}

const LABELS = {
  booking: ['อนุมัติ', 'ไม่อนุมัติ'], refund: ['อนุมัติคืนเงิน', 'ไม่อนุมัติ'], complaint: ['รับเรื่องแล้ว', 'ไม่ใช่ข้อร้องเรียน'],
  training: ['ให้ไปงานคู่รุ่นพี่', 'ให้เทรนเพิ่ม'], applicant: ['นัดสัมภาษณ์', 'ไม่รับ'], slip: ['ยืนยันรับเงิน', 'ไม่ใช่ / ตรวจเอง'],
  assure_dispatch: ['ส่งผู้ช่วยไปที่บ้าน', 'ไม่ส่ง (ดูแลเอง)'], tier: ['เลื่อนระดับ', 'ยังไม่เลื่อน'],
};
const TITLES = { booking: 'จองรออนุมัติ', refund: 'คืนเงินรออนุมัติ', complaint: 'ข้อร้องเรียน', training: 'ผู้ช่วยใหม่เทรนครบ', applicant: 'ผู้สมัครงาน', slip: 'สลิปรอยืนยัน', assure_dispatch: '🚨 Assure: ขอส่งผู้ช่วยไปที่บ้าน', tier: 'ผู้ช่วยถึงเกณฑ์เลื่อนระดับ' };

/** LINE Flex card for the owner with two postback buttons (data carries only the approval id). */
export function approvalFlex(a, { reminder = false } = {}) {
  const [yes, no] = LABELS[a.type] || LABELS.booking;
  const title = `${reminder ? '⏰ ยังรอ: ' : ''}${TITLES[a.type] || TITLES.booking} ${a.booking_code || ''}`.trim();
  const btn = (label, d, style) => ({ type: 'button', style, height: 'sm', action: { type: 'postback', label, data: `apr=${a.id}&d=${d}`, displayText: `${label} ${a.id}` } });
  return {
    type: 'flex', altText: `${title}: ${a.summary}`.slice(0, 390),
    contents: {
      type: 'bubble',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: title, weight: 'bold', size: 'md', wrap: true },
        { type: 'text', text: String(a.summary).slice(0, 1500), size: 'sm', wrap: true },
        ...a.reasons.slice(0, 8).map((x) => ({ type: 'text', text: '• ' + x, size: 'sm', wrap: true, color: '#B4541A' })),
        { type: 'text', text: a.id, size: 'xs', color: '#888888' },
      ] },
      footer: { type: 'box', layout: 'horizontal', spacing: 'sm', contents: [btn(yes, 'approve', 'primary'), btn(no, 'reject', 'secondary')] },
    },
  };
}

/** Create a pending approval, log it, and push the owner a card with approve/reject buttons. */
export async function requestApproval(deps, settings, { type, booking = null, refund_id = null, line_user_id = null, reasons = [], summary = '', extra = {} }) {
  const a = await deps.repo.createApproval({
    ...extra,
    type, booking_id: booking ? booking.id : null, booking_code: booking ? booking.code : null, refund_id, line_user_id,
    reasons, summary: summary || (booking ? bookingSummary(booking) : ''), created_at: nowIso(), status: 'pending',
    decided_by: null, decided_at: null, note: '', last_reminded_at: null, customer_wait_notice_at: null,
  });
  await audit(deps.repo, 'system', a.booking_id, 'approval', `ขออนุมัติ${APPROVAL_TYPES[type]} ${a.id}: ${reasons.join(' / ')}`.slice(0, 500));
  await notifyOwner(deps, settings, [approvalFlex(a)]);
  // The owner_brief agent adds a short risk note in the background (never delays the card or the customer).
  if (['booking', 'refund', 'complaint'].includes(type) && deps.queueOwnerBrief && settings.agents_owner_brief_enabled !== false) {
    try { await deps.queueOwnerBrief(a.id); } catch (err) { console.warn('owner brief not queued', err.message); }
  }
  return a;
}

/** Mark pending approvals of a booking as decided without side effects (the caller already acted,
 *  e.g. the admin confirmed or cancelled the booking on the booking page). */
export async function closePendingApprovals(deps, bookingId, status, by, note = '') {
  for (const a of await deps.repo.listApprovals({ status: 'pending', bookingId })) {
    if (a.type !== 'booking') continue;
    const u = await deps.repo.updateApproval(a.id, { status, decided_by: by, decided_at: nowIso(), note }, { status: 'pending' });
    if (u) await audit(deps.repo, by === 'admin' ? 'admin' : 'system', bookingId, 'approval', `${APPROVAL_TYPES.booking} ${a.id}: ${APPROVAL_STATUS[status]} (${note || by})`);
  }
}

const actorOf = (by) => (by === 'admin' ? 'admin' : String(by).startsWith('owner-line') ? 'owner-line' : 'system');

/**
 * Record the owner's decision and carry it out. Idempotent: an approval that is no longer pending is
 * returned unchanged with already = true (double taps, two owners, LINE redelivery).
 */
export async function decideApproval(deps, id, { decision, by, note = '', customerText = null }) {
  if (!['approve', 'reject'].includes(decision)) throw new Error('decision must be approve or reject');
  const a = await deps.repo.getApproval(id);
  if (!a) return { notFound: true };
  if (a.status !== 'pending') return { already: true, approval: a };
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const u = await deps.repo.updateApproval(id, { status, decided_by: by, decided_at: nowIso(), note: String(note || '').slice(0, 300) }, { status: 'pending' });
  if (!u) return { already: true, approval: await deps.repo.getApproval(id) };
  await audit(deps.repo, actorOf(by), a.booking_id, 'approval', `${APPROVAL_TYPES[a.type]} ${a.id}: ${APPROVAL_STATUS[status]} โดย ${by}${note ? ' — ' + note : ''}`.slice(0, 500));
  const settings = await loadSettings(deps.repo, deps.brand);

  if (a.type === 'booking') {
    const b = await deps.repo.getBooking(a.booking_id);
    if (b && b.status === 'new') {
      if (status === 'approved') await confirmBooking(deps, b, settings, actorOf(by));
      else await rejectBooking(deps, b, settings, { by, note, customerText: customerText || TEXT.REJECT(b.code) });
    }
  } else if (a.type === 'refund') {
    const refund = (await deps.repo.listRefunds()).find((r) => r.id === a.refund_id);
    if (refund && refund.status === 'pending_approval') {
      if (status === 'approved') await approveRefund(deps, refund, settings);
      else {
        await deps.repo.updateRefund(refund.id, { status: 'rejected', note: note || 'เจ้าของไม่อนุมัติ', done_at: nowIso() });
        if (refund.line_user_id) await deps.line.push(refund.line_user_id, `เรื่องการคืนเงินนัด ${refund.code} เจ้าหน้าที่จะติดต่อกลับเพื่อคุยรายละเอียดค่ะ`);
      }
    }
  } else if (a.type === 'training') {
    await trainingDecision(deps, a, status, note);
  } else if (a.type === 'tier') {
    const { tierDecision } = await import('./tiers.js');
    await tierDecision(deps, a, status, note);
  } else if (a.type === 'applicant') {
    const app = await deps.repo.getRecord('application', a.record_id);
    if (app && app.status === 'screened') await deps.repo.putRecord('application', app.id, { ...app, status: status === 'approved' ? 'interview' : 'declined', decided_at: nowIso() }, { ttlDays: 180 });
  } else if (a.type === 'slip') {
    const b = await deps.repo.getBooking(a.booking_id);
    if (b && status === 'approved') {
      const payment = a.payment_id ? await deps.repo.getPayment(a.payment_id) : null;
      await markPaid(deps, b, settings, { payment: payment && payment.status === 'pending' ? payment : null, amount: a.amount, actor: actorOf(by) });
    } else if (b && b.line_user_id) {
      await deps.line.push(b.line_user_id, `เจ้าหน้าที่กำลังตรวจสอบสลิปของนัด ${b.code} และจะแจ้งกลับโดยเร็วค่ะ`);
    }
  } else if (a.type === 'assure_dispatch') {
    await assureDispatchDecision(deps, a, status, by);
  } else if (a.type === 'complaint' && status === 'rejected' && a.line_user_id) {
    // "Not a complaint": hand the chat back to the bot right away.
    const conv = await deps.repo.getConversation(a.line_user_id);
    conv.state = { ...(conv.state || {}), owner_handling_until: null };
    await deps.repo.saveConversation(a.line_user_id, conv);
  }
  return { already: false, approval: u };
}

/** Trained assistant: approved → wait for a shadow job with a senior; rejected → back to training with the note. */
async function trainingDecision(deps, a, status, note) {
  const asst = await deps.repo.getAssistant(a.assistant_id);
  if (!asst || asst.training_status !== 'awaiting_approval') return;
  await deps.repo.updateAssistant(asst.id, { training_status: status === 'approved' ? 'awaiting_shadow' : 'training', updated_at: nowIso() });
  const p = (await deps.repo.getRecord('training', asst.id)) || { assistant_id: asst.id, modules: {}, sessions: {}, asks: 0 };
  await deps.repo.putRecord('training', asst.id, { ...p, owner_note: status === 'approved' ? '' : String(note || 'เจ้าของขอให้ทบทวนเพิ่ม').slice(0, 300), submitted_at: null });
}

/** Owner said no (or time ran out): cancel the held booking, nothing was charged. */
export async function rejectBooking(deps, b, settings, { by, note = '', customerText }) {
  const at = nowIso();
  const u = await deps.repo.updateBooking(b.id, {
    status: 'cancelled', cancelled_by: 'business', cancelled_at: at, cancel_hours_before: hoursBefore(b, at), assistant_arrived: 0, payment_due_at: null, updated_at: at,
  }, { expect: { status: 'new' } });
  if (!u) return b;
  await audit(deps.repo, actorOf(by), b.id, 'status', `สถานะ: ${STATUS.new} → ${STATUS.cancelled} ไม่อนุมัติ${note ? ': ' + note : ''}`.slice(0, 500));
  if (b.promo_applied) {
    const s = await loadSettings(deps.repo, deps.brand);
    s.promo_remaining += 1;
    await saveSettings(deps.repo, s, deps.brand);
  }
  if (b.line_user_id && customerText) await deps.line.push(b.line_user_id, customerText);
  return u;
}

// ---------- complaints ----------
export function isComplaint(text, settings) {
  const t = String(text || '').toLowerCase();
  return (settings.complaint_keywords || []).some((k) => k && t.includes(String(k).toLowerCase()));
}

/** Put the chat in "owner handling" (bot silent) and send the owner a complaint card. */
export async function openComplaint(deps, settings, conv, { userId, text, reason }) {
  const hours = Number(settings.complaint_silence_hours) || 12;
  conv.state.owner_handling_until = new Date(Date.now() + hours * 3600e3).toISOString();
  const open = (await deps.repo.listApprovals({ status: 'pending' })).find((a) => a.type === 'complaint' && a.line_user_id === userId);
  if (open) { await notifyOwner(deps, settings, `ลูกค้าที่ร้องเรียน (${open.id}) ส่งข้อความเพิ่ม: ${String(text).slice(0, 300)}`); return open; }
  const mine = (await deps.repo.listBookingsByLineUser(userId)).filter((b) => b.status !== 'cancelled').map((b) => b.code);
  return requestApproval(deps, settings, {
    type: 'complaint', line_user_id: userId,
    reasons: [reason, `บอทหยุดตอบลูกค้ารายนี้ ${hours} ชม.`],
    summary: `ข้อความ: "${String(text).slice(0, 400)}"${mine.length ? `\nนัดของลูกค้า: ${mine.join(', ')}` : ''}\nตอบลูกค้าใน LINE OA Manager`,
  });
}

// ---------- reminders and timeouts (scheduler) ----------
const bkkHour = (ms) => new Date(ms + 7 * 3600e3).getUTCHours();
export const inOfficeHours = (ms) => bkkHour(ms) >= OFFICE_HOURS[0] && bkkHour(ms) < OFFICE_HOURS[1];

/** Every 30 min: auto-decline held bookings less than 24 h before pickup; during 07:00–21:00
 *  remind the owner every 2 h per pending approval and tell a waiting customer once after 2 h. */
export async function approvalReminders(deps, settings, nowMs = Date.now()) {
  const now = new Date(nowMs).toISOString();
  const declined = [], reminded = [], waiting = [];
  for (const a of await deps.repo.listApprovals({ status: 'pending' })) {
    if (a.type === 'booking') {
      const b = await deps.repo.getBooking(a.booking_id);
      if (!b || b.status !== 'new') { await closePendingApprovals(deps, a.booking_id, b && b.status !== 'cancelled' ? 'approved' : 'rejected', 'system', 'สถานะนัดเปลี่ยนแล้ว'); continue; }
      if (hoursBefore(b, now) < 24) {
        await decideApproval(deps, a.id, { decision: 'reject', by: 'system', note: 'หมดเวลา: เหลือไม่ถึง 24 ชม. ก่อนเวลารับ', customerText: TEXT.TIMEOUT(b.code) });
        await notifyOwner(deps, settings, `⌛ ปฏิเสธอัตโนมัติ ${b.code} (${thaiDate(b.date)} ${b.start_time}) เพราะไม่ได้อนุมัติก่อนเวลารับ 24 ชม. แจ้งลูกค้าแล้ว`);
        declined.push(b.code);
        continue;
      }
      if (inOfficeHours(nowMs) && b.line_user_id && !a.customer_wait_notice_at && nowMs - Date.parse(a.created_at) >= REMIND_EVERY_MS) {
        await deps.line.push(b.line_user_id, TEXT.STILL_WAITING(b.code));
        await deps.repo.updateApproval(a.id, { customer_wait_notice_at: now });
        waiting.push(b.code);
      }
    }
    if (inOfficeHours(nowMs) && nowMs - Date.parse(a.last_reminded_at || a.created_at) >= REMIND_EVERY_MS) reminded.push(a);
  }
  if (reminded.length && ownerIds(settings).length) {
    const head = `⏰ ยังมี ${reminded.length} รายการรออนุมัติ: ${reminded.map((a) => `${APPROVAL_TYPES[a.type]} ${a.booking_code || a.id}`).join(', ')}`;
    await notifyOwner(deps, settings, [head, ...reminded.slice(0, 4).map((a) => approvalFlex(a, { reminder: true }))]);
    for (const a of reminded) await deps.repo.updateApproval(a.id, { last_reminded_at: now });
  }
  return { declined, reminded: reminded.map((a) => a.id), waiting, today: bkkToday(nowMs) };
}

export { baht };
