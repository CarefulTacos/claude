// Business operations shared by the admin API, the LINE agent, payment webhooks and the scheduler.
import { randomBytes } from 'node:crypto';
import { computeMoney, cancellation, basePrices } from '../../../web/src/shared/pricing.js';
import { audit, hoursBefore, thaiDate, baht, STATUS } from './bookings.js';
import { notifyOwner } from './line.js';
import { providerFor } from '../payments/index.js';
import { nowIso } from './http.js';

// ---------- assistant auto-assignment ----------
export function weekRange(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  const back = (d.getUTCDay() + 6) % 7; // Monday start
  d.setUTCDate(d.getUTCDate() - back);
  const mon = d.toISOString().slice(0, 10);
  d.setUTCDate(d.getUTCDate() + 6);
  return [mon, d.toISOString().slice(0, 10)];
}

/** Assistants who can take booking b: active, works that weekday, time window covers the pickup,
 *  no other active job that day. Sorted: fewest jobs that week, same district first, then id. */
export async function candidates(deps, b) {
  const [assistants, week] = await Promise.all([deps.repo.listAssistants(), deps.repo.listBookings({ from: weekRange(b.date)[0], to: weekRange(b.date)[1] })]);
  const wd = String(new Date(b.date + 'T00:00:00Z').getUTCDay());
  const time = b.pickup_time || b.start_time || '';
  const active = week.filter((x) => x.status !== 'cancelled' && x.id !== b.id && x.assistant_id);
  const load = (aid) => active.filter((x) => x.assistant_id === aid).length;
  const busy = (aid) => active.some((x) => x.assistant_id === aid && x.date === b.date);
  return assistants
    .filter((a) => a.status === 'active' && String(a.weekdays || '').split(',').includes(wd))
    .filter((a) => !time || ((!a.avail_from || time >= a.avail_from) && (!a.avail_to || time <= a.avail_to)))
    .filter((a) => !busy(a.id))
    .map((a) => ({ ...a, week_jobs: load(a.id), same_district: a.district && a.district === b.district ? 1 : 0 }))
    .sort((x, y) => x.week_jobs - y.week_jobs || y.same_district - x.same_district || x.id - y.id);
}

/** Assign the best available assistant if the booking has none. If nobody fits, keep the booking
 *  and tell the owner. Returns the updated booking. */
export async function autoAssign(deps, b, settings) {
  if (b.assistant_id || !['confirmed', 'paid'].includes(b.status)) return b;
  const [best] = await candidates(deps, b);
  if (!best) {
    await audit(deps.repo, 'system', b.id, 'assign', 'จัดผู้ช่วยอัตโนมัติไม่ได้: ไม่มีผู้ช่วยว่าง');
    await notifyOwner(deps, settings, `⚠️ ${b.code} ${thaiDate(b.date)} ${b.start_time} ยังไม่มีผู้ช่วยว่าง กรุณาจัดผู้ช่วยในหลังบ้าน`);
    return b;
  }
  const updated = await deps.repo.updateBooking(b.id, { assistant_id: best.id, updated_at: nowIso() }, { expect: { assistant_id: null } });
  if (!updated) return (await deps.repo.getBooking(b.id)) || b;
  await audit(deps.repo, 'system', b.id, 'assign', `มอบหมายผู้ช่วยอัตโนมัติ: ${best.nickname} (สัปดาห์นี้ ${best.week_jobs} งาน)`);
  return updated;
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

// ---------- cancellation + refunds ----------
/** Cancel by policy, compute the refund, and refund automatically through the provider when the
 *  amount is within settings.auto_refund_limit; otherwise queue it for the owner. */
export async function cancelWithPolicy(deps, b, settings, { by = 'customer', atIso = nowIso(), arrived = false, actor = 'system', reason = '' } = {}) {
  const hrs = hoursBefore(b, atIso);
  const c = cancellation({ base: b.received_service, packagePay: basePrices(b).base_pay, hoursBefore: hrs, cancelledBy: by, assistantArrived: arrived });
  const updated = await deps.repo.updateBooking(b.id, {
    status: 'cancelled', cancelled_by: by, cancelled_at: atIso, cancel_hours_before: hrs, assistant_arrived: arrived ? 1 : 0, payment_due_at: null, updated_at: nowIso(),
  }, { expect: { status: b.status } });
  if (!updated) throw new Error('booking changed, try again');
  await audit(deps.repo, actor, b.id, 'status', `สถานะ: ${STATUS[b.status]} → ${STATUS.cancelled} ยกเลิกโดย${by === 'business' ? 'ธุรกิจ' : 'ลูกค้า'} ก่อนเวลารับ ${hrs} ชม.${reason ? ' (' + reason + ')' : ''}`);
  for (const p of await deps.repo.listPaymentsForBooking(b.id)) if (p.status === 'pending') await deps.repo.updatePayment(p.id, { status: 'cancelled' });

  let refund = null;
  if (c.refund > 0) {
    const paid = (await deps.repo.listPaymentsForBooking(b.id)).find((p) => p.kind === 'upfront' && p.status === 'paid');
    const provider = paid ? deps.providers[paid.provider] : null;
    const limit = Number(settings.auto_refund_limit ?? 1500);
    refund = await deps.repo.createRefund({
      booking_id: b.id, code: b.code, amount: c.refund, rule: c.rule, status: 'pending_owner', provider: paid ? paid.provider : 'manual',
      created_at: nowIso(), line_user_id: b.line_user_id || null, note: '',
    });
    if (provider && provider.automatic && paid.provider_ref && c.refund <= limit) {
      const r = await provider.refund({ provider_ref: paid.provider_ref, amount: c.refund });
      if (r.ok) {
        refund = await deps.repo.updateRefund(refund.id, { status: 'auto_done', provider_refund_ref: r.ref, done_at: nowIso() });
        await deps.repo.updateBooking(b.id, { refund_paid: c.refund, updated_at: nowIso() });
        await audit(deps.repo, 'system', b.id, 'refund', `คืนเงินอัตโนมัติ ${baht(c.refund)} บาท (${refund.id})`);
      } else {
        refund = await deps.repo.updateRefund(refund.id, { note: 'คืนเงินอัตโนมัติไม่สำเร็จ: ' + String(r.error || '').slice(0, 200) });
      }
    } else {
      const why = !paid || !provider || !provider.automatic ? 'ชำระด้วยพร้อมเพย์ธรรมดา ต้องโอนคืนเอง' : `เกินวงเงินคืนอัตโนมัติ ${baht(limit)} บาท`;
      refund = await deps.repo.updateRefund(refund.id, { note: why });
    }
    if (refund.status !== 'auto_done') {
      await audit(deps.repo, 'system', b.id, 'refund', `รอเจ้าของคืนเงิน ${baht(c.refund)} บาท (${refund.id}): ${refund.note}`);
      await notifyOwner(deps, settings, `💸 รอคืนเงิน ${b.code} ${baht(c.refund)} บาท\n${refund.note}\nดูในหลังบ้าน → แดชบอร์ด`);
    }
  }
  return { booking: (await deps.repo.getBooking(b.id)) || updated, cancellation: { ...c, hours_before: hrs }, refund };
}
