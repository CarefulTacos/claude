// Payment slips sent as images in LINE (static PromptPay). The bookkeeper agent reads the image (in the
// main region only: the picture is sent to the model once and never stored), code matches the amount to
// what this customer owes, and the owner gets a card "ยืนยันรับเงิน". Nothing is marked paid without the owner.
import { notifyOwner } from './line.js';
import { requestApproval } from './approvals.js';
import { amountDue } from './ops.js';
import { thaiDate, baht } from './bookings.js';

export const SLIP_REPLY = 'ได้รับรูปแล้วค่ะ ถ้าเป็นสลิปโอนเงิน เจ้าของจะตรวจสอบและยืนยันให้โดยเร็วค่ะ';

/** Bookings of this LINE user with money still owed: upfront (confirmed) or extra charges (done). */
async function owed(deps, userId) {
  const out = [];
  for (const b of await deps.repo.listBookingsByLineUser(userId)) {
    if (b.status === 'confirmed') { const due = amountDue(b, 'upfront'); if (due > 0) out.push({ b, kind: 'upfront', due }); }
    if (b.status === 'done') { const due = amountDue(b, 'extra'); if (due > 0) out.push({ b, kind: 'extra', due }); }
  }
  return out;
}

export async function handleSlipImage(deps, settings, { userId, messageId }) {
  const open = await owed(deps, userId);
  const fallback = async (extra = '') => {
    await notifyOwner(deps, settings, `🧾 ลูกค้าส่งรูป (อาจเป็นสลิป) ใน LINE${open.length ? ` นัดรอชำระ: ${open.map((o) => `${o.b.code} ${baht(o.due)} บาท`).join(', ')}` : ''}${extra}\nเปิดดูใน LINE OA Manager แล้วกด "ชำระแล้ว" ในหลังบ้าน`);
    return { path: 'owner' };
  };
  if (settings.agents_bookkeeper_enabled === false || !deps.readSlip || !open.length) return fallback();
  const image = await deps.line.getContent(messageId);
  if (!image) return fallback();
  let slip;
  try { slip = await deps.readSlip(image); } catch (err) { console.warn('slip read failed', err.message); return fallback(); }
  if (!slip || !slip.is_slip) return fallback('\n(AI อ่านแล้วไม่น่าใช่สลิป)');

  const matches = open.filter((o) => Math.abs(o.due - slip.amount) < 0.01);
  const reasons = [`ยอดในสลิป ${baht(slip.amount)} บาท${slip.paid_at ? ` เวลา ${slip.paid_at}` : ''}`];
  if (slip.receiver_name) reasons.push(`ผู้รับ: ${slip.receiver_name}${slip.receiver_account_tail ? ` (ลงท้าย ${slip.receiver_account_tail})` : ''}`);
  const pp = String(settings.promptpay_id || '').replace(/\D/g, '');
  if (slip.receiver_account_tail && pp && !pp.endsWith(slip.receiver_account_tail)) reasons.push(`⚠️ เลขผู้รับไม่ตรงพร้อมเพย์ร้าน (…${pp.slice(-4)})`);
  if (slip.ref) {
    const dup = (await deps.repo.listApprovals({})).find((a) => a.type === 'slip' && a.slip_ref === slip.ref);
    if (dup) reasons.push(`⚠️ เลขอ้างอิงนี้เคยส่งมาแล้ว (${dup.id})`);
  }
  if (matches.length !== 1) return fallback(`\nAI อ่านสลิปได้ ${reasons.join(' · ')} แต่${matches.length ? 'ตรงกับหลายนัด' : 'ไม่ตรงกับยอดที่ค้าง'}`);

  const { b, kind, due } = matches[0];
  const payment = (await deps.repo.listPaymentsForBooking(b.id)).find((p) => p.kind === kind && p.status === 'pending' && p.amount === due) || null;
  reasons.push(`ตรงกับยอด${kind === 'extra' ? 'ส่วนเพิ่ม' : 'ค่าบริการ'}ของ ${b.code} (${thaiDate(b.date)})`, 'ตรวจในแอปธนาคารว่าเงินเข้าจริงก่อนกดยืนยัน');
  await requestApproval(deps, settings, {
    type: 'slip', booking: b, line_user_id: userId, reasons,
    summary: `${b.code} ${thaiDate(b.date)} ยอด ${baht(due)} บาท`,
    extra: { amount: due, kind, payment_id: payment ? payment.id : null, slip_ref: slip.ref || null },
  });
  return { path: 'slip' };
}
