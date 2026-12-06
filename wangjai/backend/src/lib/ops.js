// Business operations shared by the admin API, the LINE agent, payment webhooks and the scheduler.
import { randomBytes } from 'node:crypto';
import { computeMoney, cancellation, basePrices } from '../../../web/src/shared/pricing.js';
import { audit, hoursBefore, thaiDate, baht, STATUS, messages } from './bookings.js';
import { requestApproval, closePendingApprovals } from './approvals.js';
import { notifyOwner } from './line.js';
import { providerFor } from '../payments/index.js';
import { nowIso } from './http.js';
import { isReady } from './staff.js';
import { TIERS, tierOf, tierRank } from '../../../web/src/shared/tiers.js';
import { bkkToday, addDays } from '../../../web/src/shared/booking-rules.js';

// ---------- assistant auto-assignment ----------
export function weekRange(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  const back = (d.getUTCDay() + 6) % 7; // Monday start
  d.setUTCDate(d.getUTCDate() - back);
  const mon = d.toISOString().slice(0, 10);
  d.setUTCDate(d.getUTCDate() + 6);
  return [mon, d.toISOString().slice(0, 10)];
}

/** Assistants who can take booking b: active, finished training (or from before training existed), works
 *  that weekday, time window covers the pickup, no other active job that day (as lead or shadow), and has
 *  not said they cannot go. Sorted: fewest jobs that week, same district first, then id.
 *  { trainees: true } lists assistants waiting for their shadow job instead. */
export async function candidates(deps, b, { trainees = false } = {}) {
  const [assistants, week] = await Promise.all([deps.repo.listAssistants(), deps.repo.listBookings({ from: weekRange(b.date)[0], to: weekRange(b.date)[1] })]);
  const wd = String(new Date(b.date + 'T00:00:00Z').getUTCDay());
  const time = b.pickup_time || b.start_time || '';
  const active = week.filter((x) => x.status !== 'cancelled' && x.id !== b.id && x.assistant_id);
  const load = (aid) => active.filter((x) => x.assistant_id === aid).length;
  const busy = (aid) => active.some((x) => (x.assistant_id === aid || x.shadow_assistant_id === aid) && x.date === b.date);
  const declined = Array.isArray(b.declined_by) ? b.declined_by : [];
  return assistants
    .filter((a) => (trainees ? a.training_status === 'awaiting_shadow' : isReady(a)) && !declined.includes(a.id) && a.id !== b.assistant_id)
    .filter((a) => a.status === 'active' && String(a.weekdays || '').split(',').includes(wd))
    .filter((a) => !time || ((!a.avail_from || time >= a.avail_from) && (!a.avail_to || time <= a.avail_to)))
    .filter((a) => !busy(a.id))
    .filter((a) => trainees || tierRank(tierOf(a)) >= tierRank(b.tier_requested)) // the family asked for at least this tier
    .map((a) => ({ ...a, week_jobs: load(a.id), same_district: a.district && a.district === b.district ? 1 : 0 }))
    .sort((x, y) => x.week_jobs - y.week_jobs || y.same_district - x.same_district || x.id - y.id);
}

/** Assign the best available assistant if the booking has none. If nobody fits, keep the booking
 *  and tell the owner. Returns the updated booking. */
export async function autoAssign(deps, b, settings) {
  if (b.assistant_id) return ['confirmed', 'paid'].includes(b.status) ? assignShadow(deps, b) : b;
  if (!['confirmed', 'paid'].includes(b.status)) return b;
  const [best] = await candidates(deps, b);
  if (!best) {
    const tierNote = tierRank(b.tier_requested) > 0 ? ` ระดับ${TIERS[b.tier_requested].label}ขึ้นไป` : '';
    await audit(deps.repo, 'system', b.id, 'assign', `จัดผู้ช่วยอัตโนมัติไม่ได้: ไม่มีผู้ช่วย${tierNote}ว่าง`);
    await notifyOwner(deps, settings, `⚠️ ${b.code} ${thaiDate(b.date)} ${b.start_time} ยังไม่มีผู้ช่วย${tierNote}ว่าง กรุณาจัดผู้ช่วยในหลังบ้าน`);
    return b;
  }
  const updated = await deps.repo.updateBooking(b.id, { assistant_id: best.id, assistant_pay_pct: TIERS[tierOf(best)].pay_pct, updated_at: nowIso() }, { expect: { assistant_id: null } });
  if (!updated) return (await deps.repo.getBooking(b.id)) || b;
  await audit(deps.repo, 'system', b.id, 'assign', `มอบหมายผู้ช่วยอัตโนมัติ: ${best.nickname} (สัปดาห์นี้ ${best.week_jobs} งาน)`);
  return assignShadow(deps, updated);
}

/** A new assistant waiting for their first job goes along with a senior (shadow job). One shadow job per
 *  trainee at a time; the senior signs off the practical checklist in the portal. Never blocks the booking. */
export async function assignShadow(deps, b) {
  if (b.shadow_assistant_id || !b.assistant_id) return b;
  // Seniors lead shadow jobs. Until the team has a senior, any ready assistant can (so training never stalls).
  const team = await deps.repo.listAssistants();
  const lead = team.find((a) => a.id === b.assistant_id);
  const hasSenior = team.some((a) => a.status === 'active' && tierOf(a) === 'senior');
  if (hasSenior && tierOf(lead) !== 'senior') return b;
  const upcoming = await deps.repo.listBookings({ from: addDays(bkkToday(), -1) });
  const taken = new Set(upcoming.filter((x) => x.status !== 'cancelled' && x.shadow_assistant_id && !x.shadow_signoff).map((x) => x.shadow_assistant_id));
  const [t] = (await candidates(deps, b, { trainees: true })).filter((a) => !taken.has(a.id));
  if (!t) return b;
  const u = await deps.repo.updateBooking(b.id, { shadow_assistant_id: t.id, updated_at: nowIso() }, { expect: { shadow_assistant_id: null } });
  if (!u) return (await deps.repo.getBooking(b.id)) || b;
  await audit(deps.repo, 'system', b.id, 'assign', `ผู้ช่วยใหม่ ${t.nickname} ไปงานคู่ (งานแรก) กับรุ่นพี่`);
  return u;
}


// ---------- payments ----------
export const siteUrl = (deps, settings) => (deps.siteUrl || settings.site_origin || '').replace(/\/+$/, '');
export const payLink = (base, p) => `${base}/pay.html?p=${encodeURIComponent(p.id)}&t=${p.token}`;
export const qrPngLink = (base, p) => `${base}/api/pay/${encodeURIComponent(p.id)}/qr.png?t=${p.token}`;

/** Amount still owed for this kind of payment. */
export function amountDue(b, kind) {
  const m = computeMoney(b);
  return kind === 'extra' ? Math.max(0, m.extra - (b.received_extra || 0)) : Math.max(0, m.upfront - (b.received_service || 0));
}

/** Create (or reuse a still-pending) payment request with the configured provider. */
export async function createPayment(deps, b, settings, { kind = 'upfront' } = {}) {
  const amount = amountDue(b, kind);
  if (amount <= 0) return { payment: null, amount: 0 };
  const provider = providerFor(deps, settings);
  const existing = (await deps.repo.listPaymentsForBooking(b.id))
    .find((p) => p.kind === kind && p.status === 'pending' && p.amount === amount && p.provider === provider.name);
  if (existing) return { payment: existing, amount };
  const now = deps.now ? deps.now() : Date.now();
  let payment = await deps.repo.createPayment({
    booking_id: b.id, code: b.code, kind, amount, provider: provider.name, status: 'pending', token: randomBytes(12).toString('base64url'),
    created_at: new Date(now).toISOString(), due_at: new Date(now + (settings.payment_hours || 24) * 3600e3).toISOString(),
    line_user_id: b.line_user_id || null, provider_ref: null,
  });
  const charge = await provider.createCharge({ amount, paymentId: payment.id, code: b.code, settings });
  payment = await deps.repo.updatePayment(payment.id, { provider_ref: charge.provider_ref, emv_payload: charge.emv_payload, qr_image_url: charge.qr_image_url });
  await audit(deps.repo, 'system', b.id, 'payment', `สร้างคำขอชำระ ${payment.id} ${baht(amount)} บาท (${provider.name})`);
  return { payment, amount };
}

/** Create the upfront payment request for a confirmed booking, start its payment deadline and
 *  return the LINE messages to send. */
export async function requestUpfrontPayment(deps, b, settings) {
  const { payment } = await createPayment(deps, b, settings, { kind: 'upfront' });
  if (!payment) return { payment: null, messages: [] };
  if (b.status === 'confirmed' && b.payment_due_at !== payment.due_at) await deps.repo.updateBooking(b.id, { payment_due_at: payment.due_at });
  return { payment, messages: paymentMessages(deps, settings, b, payment) };
}

/** LINE messages that carry a payment request. */
export function paymentMessages(deps, settings, b, payment) {
  const base = siteUrl(deps, settings);
  const link = base ? payLink(base, payment) : '';
  const head = payment.kind === 'extra' ? `ยอดส่วนเพิ่มของนัด ${b.code}` : `ยอดชำระนัด ${b.code}`;
  const text = `${head}: ${baht(payment.amount)} บาท\nชำระผ่าน QR พร้อมเพย์ภายใน ${thaiDate(payment.due_at.slice(0, 10))} ${new Date(Date.parse(payment.due_at) + 7 * 3600e3).toISOString().slice(11, 16)} น.` +
    (payment.provider === 'opn' ? '\nระบบจะยืนยันให้อัตโนมัติเมื่อชำระแล้ว' : '\nโอนแล้วส่งสลิปในแชตนี้ได้เลยค่ะ') + (link ? `\nเปิด QR: ${link}` : '');
  const msgs = [text];
  const img = payment.qr_image_url && /\.(png|jpe?g)(\?|$)/i.test(payment.qr_image_url) ? payment.qr_image_url
    : payment.emv_payload && base.startsWith('https://') ? qrPngLink(base, payment) : null;
  if (img) msgs.push({ type: 'image', originalContentUrl: img, previewImageUrl: img });
  return msgs;
}

/** Record money received. Upfront → status ชำระแล้ว + auto-assign. Idempotent per payment. */
export async function markPaid(deps, b, settings, { payment = null, amount, actor = 'system' }) {
  if (payment) {
    const ok = await deps.repo.updatePayment(payment.id, { status: 'paid', paid_at: nowIso() }, { status: 'pending' });
    if (!ok) return { booking: b, already: true };
  }
  const kind = payment ? payment.kind : 'upfront';
  const set = { updated_at: nowIso() };
  if (kind === 'extra') set.received_extra = (b.received_extra || 0) + amount;
  else {
    set.received_service = (b.received_service || 0) + amount;
    if (b.status === 'new' || b.status === 'confirmed') { set.status = 'paid'; set.payment_due_at = null; }
  }
  let updated = await deps.repo.updateBooking(b.id, set);
  await audit(deps.repo, actor, b.id, set.status ? 'status' : 'payment', set.status
    ? `สถานะ: ${STATUS[b.status]} → ${STATUS.paid} (รับชำระ ${baht(amount)} บาท${payment ? ' ' + payment.id : ''})`
    : `รับชำระส่วนเพิ่ม ${baht(amount)} บาท`);
  updated = await autoAssign(deps, updated, settings);
  if (updated.line_user_id) await deps.line.push(updated.line_user_id, `ได้รับชำระ ${baht(amount)} บาท สำหรับนัด ${updated.code} แล้ว ขอบคุณค่ะ 🙏`);
  return { booking: updated, already: false };
}

// ---------- confirmation ----------
/** Confirmation + payment request to a customer who booked or linked through LINE. */
export async function sendConfirmation(deps, b, settings) {
  const assistant = b.assistant_id ? await deps.repo.getAssistant(b.assistant_id) : null;
  const confirm = messages(b, assistant && assistant.nickname, settings, deps.brand).find((m) => m.key === 'confirm').text;
  const msgs = [confirm];
  try {
    msgs.push(...(await requestUpfrontPayment(deps, b, settings)).messages);
  } catch (err) {
    console.warn('payment request failed', err.message);
  }
  await deps.line.push(b.line_user_id, msgs.slice(0, 5));
}

/** new → confirmed, then exactly what the automatic path does: assistant + confirmation + payment QR. */
export async function confirmBooking(deps, b, settings, actor = 'system') {
  let u = await deps.repo.updateBooking(b.id, { status: 'confirmed', updated_at: nowIso() }, { expect: { status: 'new' } });
  if (!u) return deps.repo.getBooking(b.id);
  await audit(deps.repo, actor, b.id, 'status', `สถานะ: ${STATUS.new} → ${STATUS.confirmed}`);
  u = await autoAssign(deps, u, settings);
  if (u.line_user_id) await sendConfirmation(deps, u, settings);
  return u;
}

// ---------- cancellation + refunds ----------
export const REFUND_STATUS = {
  pending_approval: 'รออนุมัติ', refunded: 'คืนผ่านระบบชำระเงินแล้ว', to_transfer: 'อนุมัติแล้ว รอโอนคืน', manual_done: 'โอนคืนแล้ว', rejected: 'ไม่อนุมัติ',
};

/** Cancel by policy and compute the refund. Every refund waits for the owner's approval
 *  (status รออนุมัติ); nothing is paid back until approveRefund runs. */
export async function cancelWithPolicy(deps, b, settings, { by = 'customer', atIso = nowIso(), arrived = false, actor = 'system', reason = '' } = {}) {
  const hrs = hoursBefore(b, atIso);
  const c = cancellation({ base: b.received_service, packagePay: basePrices(b).base_pay, hoursBefore: hrs, cancelledBy: by, assistantArrived: arrived });
  const updated = await deps.repo.updateBooking(b.id, {
    status: 'cancelled', cancelled_by: by, cancelled_at: atIso, cancel_hours_before: hrs, assistant_arrived: arrived ? 1 : 0, payment_due_at: null, updated_at: nowIso(),
  }, { expect: { status: b.status } });
  if (!updated) throw new Error('booking changed, try again');
  await audit(deps.repo, actor, b.id, 'status', `สถานะ: ${STATUS[b.status]} → ${STATUS.cancelled} ยกเลิกโดย${by === 'business' ? 'ธุรกิจ' : 'ลูกค้า'} ก่อนเวลารับ ${hrs} ชม.${reason ? ' (' + reason + ')' : ''}`);
  for (const p of await deps.repo.listPaymentsForBooking(b.id)) if (p.status === 'pending') await deps.repo.updatePayment(p.id, { status: 'cancelled' });
  await closePendingApprovals(deps, b.id, 'rejected', actor, reason || 'นัดถูกยกเลิก');

  let refund = null;
  if (c.refund > 0) {
    const paid = (await deps.repo.listPaymentsForBooking(b.id)).find((p) => p.kind === 'upfront' && p.status === 'paid');
    refund = await deps.repo.createRefund({
      booking_id: b.id, code: b.code, amount: c.refund, rule: c.rule, rule_label: c.label, status: 'pending_approval', provider: paid ? paid.provider : 'manual',
      payment_id: paid ? paid.id : null, created_at: nowIso(), line_user_id: b.line_user_id || null, note: '',
    });
    await audit(deps.repo, 'system', b.id, 'refund', `คำนวณยอดคืน ${baht(c.refund)} บาท ตามนโยบาย (${c.label}) รออนุมัติ (${refund.id})`);
    await requestApproval(deps, settings, {
      type: 'refund', booking: b, refund_id: refund.id, line_user_id: b.line_user_id || null,
      reasons: [c.label, paid && deps.providers[paid.provider] && deps.providers[paid.provider].automatic ? `อนุมัติแล้วระบบคืนผ่าน ${paid.provider} ให้` : 'ชำระด้วยพร้อมเพย์ธรรมดา: อนุมัติแล้วต้องโอนคืนเอง'],
      summary: `คืนเงิน ${b.code} ${baht(c.refund)} บาท (จ่ายมา ${baht(b.received_service)} บาท ยกเลิกก่อนเวลารับ ${hrs} ชม.)`,
    });
  }
  return { booking: (await deps.repo.getBooking(b.id)) || updated, cancellation: { ...c, hours_before: hrs }, refund };
}

/** Owner approved a refund: pay back through the provider when possible, else ask the owner to transfer. */
export async function approveRefund(deps, refund, settings) {
  const payment = refund.payment_id ? await deps.repo.getPayment(refund.payment_id) : null;
  const provider = payment ? deps.providers[payment.provider] : null;
  if (provider && provider.automatic && payment.provider_ref) {
    const r = await provider.refund({ provider_ref: payment.provider_ref, amount: refund.amount });
    if (r.ok) {
      const done = await deps.repo.updateRefund(refund.id, { status: 'refunded', provider_refund_ref: r.ref, done_at: nowIso() });
      const b = await deps.repo.getBooking(refund.booking_id);
      if (b) await deps.repo.updateBooking(b.id, { refund_paid: (b.refund_paid || 0) + refund.amount, updated_at: nowIso() });
      await audit(deps.repo, 'system', refund.booking_id, 'refund', `คืนเงิน ${baht(refund.amount)} บาทผ่าน ${payment.provider} แล้ว (${refund.id})`);
      if (refund.line_user_id) await deps.line.push(refund.line_user_id, `คืนเงิน ${baht(refund.amount)} บาท สำหรับนัด ${refund.code} แล้วค่ะ เงินจะเข้าบัญชีตามรอบของธนาคาร`);
      return done;
    }
    const failed = await deps.repo.updateRefund(refund.id, { status: 'to_transfer', note: 'คืนผ่านระบบไม่สำเร็จ ต้องโอนเอง: ' + String(r.error || '').slice(0, 200) });
    await notifyOwner(deps, settings, `⚠️ คืนเงิน ${refund.code} ${baht(refund.amount)} บาทผ่านระบบไม่สำเร็จ กรุณาโอนคืนเองแล้วกด "โอนคืนแล้ว" ในหลังบ้าน`);
    return failed;
  }
  const t = await deps.repo.updateRefund(refund.id, { status: 'to_transfer', note: 'ชำระด้วยพร้อมเพย์ธรรมดา โอนคืนเองแล้วกด "โอนคืนแล้ว"' });
  if (refund.line_user_id) await deps.line.push(refund.line_user_id, `อนุมัติคืนเงิน ${baht(refund.amount)} บาท สำหรับนัด ${refund.code} แล้วค่ะ จะโอนคืนภายใน 3 วันทำการ`);
  return t;
}
