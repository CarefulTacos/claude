// Scheduled jobs (EventBridge Scheduler → scheduler Lambda, Asia/Bangkok times):
//   reminders       19:00  night-before reminder to customers linked to LINE
//   payment-expiry  every 15 min  confirmed + unpaid after the payment deadline → auto-cancel + LINE notice
//   post-visit      every 30 min  after the owner/assistant marks a job done → extra charges (+QR) and review ask
//   digest          07:00  owner summary (the owner is informed, not asked)
//   followups       10:00  next appointment 14 days ahead and nothing booked → offer to book
//   owner-brief, audit (02:30), analytics-export (03:00): agent team and Amazon Quick, see agent-jobs.js
//   coordinate (every 15 min), family-report, screen-applicant, payroll (Mon 08:00), marketing (Thu 10:00):
//                   back-office agents, see staff-jobs.js
//   analyst (Wed 09:00, or on demand from the admin page): market-opportunity report, see analyst-jobs.js
//   manager-check (hourly), manager (07:10): the manager agent watches every agent and job, see manager-jobs.js
//   approvals       every 30 min  remind the owner (07:00–21:00, every 2 h per item), tell a waiting customer once,
//                                 auto-decline held bookings less than 24 h before pickup
import { loadSettings } from '../lib/settings.js';
import { messages, thaiDate, baht, audit, purposeLabel } from '../lib/bookings.js';
import { cancelWithPolicy, createPayment, paymentMessages, amountDue } from '../lib/ops.js';
import { notifyOwner } from '../lib/line.js';
import { approvalReminders, APPROVAL_TYPES } from '../lib/approvals.js';
import { nowIso } from '../lib/http.js';
import { bkkToday, addDays } from '../../../web/src/shared/booking-rules.js';
import { computeMoney } from '../../../web/src/shared/pricing.js';
import { ownerBrief, nightlyAudit, analyticsExport, auditDigestLine } from './agent-jobs.js';
import { STAFF_JOBS } from './staff-jobs.js';
import { MANAGER_JOBS } from './manager-jobs.js';
import { ANALYST_JOBS } from './analyst-jobs.js';
import { recordJobRun } from '../lib/agent-health.js';
import { assureTick } from '../lib/assure.js';

async function assistantName(repo, id) {
  if (!id) return null;
  const a = await repo.getAssistant(id);
  return a ? a.nickname : null;
}

export async function reminders(deps, s, nowMs) {
  const tomorrow = addDays(bkkToday(nowMs), 1);
  const list = (await deps.repo.listBookings({ from: tomorrow, to: tomorrow }))
    .filter((b) => ['paid', 'confirmed'].includes(b.status) && b.line_user_id && !b.reminder_sent_at);
  const sent = [];
  for (const b of list) {
    const text = messages(b, await assistantName(deps.repo, b.assistant_id), s, deps.brand).find((m) => m.key === 'eve').text;
    const r = await deps.line.push(b.line_user_id, text);
    if (r.ok) {
      await deps.repo.updateBooking(b.id, { reminder_sent_at: nowIso() });
      await audit(deps.repo, 'system', b.id, 'reminder', 'ส่งข้อความเตือนคืนก่อนนัดทาง LINE');
      sent.push({ code: b.code, text });
    }
  }
  return { sent };
}

export async function paymentExpiry(deps, s, nowMs) {
  const now = new Date(nowMs).toISOString();
  const list = (await deps.repo.listBookings()).filter((b) => b.status === 'confirmed' && b.payment_due_at && b.payment_due_at < now && !(b.received_service > 0));
  const cancelled = [];
  for (const b of list) {
    const r = await cancelWithPolicy(deps, b, s, { by: 'customer', atIso: now, actor: 'system', reason: 'ไม่ชำระเงินภายในกำหนด' });
    for (const p of await deps.repo.listPaymentsForBooking(b.id)) if (p.status === 'cancelled' || p.status === 'pending') await deps.repo.updatePayment(p.id, { status: 'expired' });
    if (b.line_user_id) await deps.line.push(b.line_user_id, `นัด ${b.code} วันที่ ${thaiDate(b.date)} ถูกยกเลิกอัตโนมัติ เพราะยังไม่ได้รับชำระภายในกำหนดค่ะ ถ้ายังต้องการจอง พิมพ์บอกได้เลยค่ะ`);
    cancelled.push({ code: b.code, refund: r.cancellation.refund });
  }
  if (cancelled.length) await notifyOwner(deps, s, `⏰ ยกเลิกอัตโนมัติ (ไม่ชำระตามกำหนด): ${cancelled.map((c) => c.code).join(', ')}`);
  return { cancelled };
}

export async function postVisit(deps, s) {
  const list = (await deps.repo.listBookings({ from: addDays(bkkToday(), -14) })).filter((b) => b.status === 'done' && b.line_user_id && !b.extra_msg_sent_at);
  const sent = [];
  for (const b of list) {
    const due = amountDue(b, 'extra');
    const msgs = [];
    if (due > 0) {
      msgs.push(messages(b, null, s, deps.brand).find((m) => m.key === 'extra').text);
      try {
        const { payment } = await createPayment(deps, b, s, { kind: 'extra' });
        if (payment) msgs.push(...paymentMessages(deps, s, b, payment));
      } catch (err) { console.warn('extra payment failed', err.message); }
    } else {
      msgs.push(`ขอบคุณที่ให้${deps.brand.brandTh}ดูแลวันนี้ค่ะ ถ้าสะดวกช่วยให้คะแนน 1-5 และเล่าสั้น ๆ ว่าอะไรดีหรือควรปรับ 🙏`);
    }
    const r = await deps.line.push(b.line_user_id, msgs.slice(0, 5));
    if (r.ok) {
      await deps.repo.updateBooking(b.id, { extra_msg_sent_at: nowIso() });
      await audit(deps.repo, 'system', b.id, 'message', due > 0 ? `ส่งยอดส่วนเพิ่ม ${baht(due)} บาททาง LINE` : 'ส่งข้อความขอบคุณ/ขอรีวิวทาง LINE');
      sent.push({ code: b.code, extra: due, messages: msgs });
    }
  }
  return { sent };
}

export async function digest(deps, s, nowMs) {
  const today = bkkToday(nowMs);
  const all = await deps.repo.listBookings();
  const names = Object.fromEntries((await deps.repo.listAssistants()).map((a) => [a.id, a.nickname]));
  const todays = all.filter((b) => b.date === today && b.status !== 'cancelled');
  const tomorrow = all.filter((b) => b.date === addDays(today, 1) && b.status !== 'cancelled');
  const awaiting = all.filter((b) => b.status === 'confirmed');
  const fresh = all.filter((b) => b.status === 'new');
  const unassigned = all.filter((b) => !b.assistant_id && ['new', 'confirmed', 'paid'].includes(b.status) && b.date >= today);
  const refunds = await deps.repo.listRefunds({ status: 'to_transfer' });
  const approvals = await deps.repo.listApprovals({ status: 'pending' });
  const since = new Date(nowMs - 24 * 3600e3).toISOString();
  const handoffs = (await deps.repo.listAuditSince(since)).filter((a) => a.action === 'handoff');
  const line = (b) => `• ${b.code} ${b.pickup_time || b.start_time} ${purposeLabel(b)} เขต${b.district} → ${b.destination} (${b.assistant_id ? names[b.assistant_id] || 'ผู้ช่วย' : 'ยังไม่มีผู้ช่วย'})`;
  const parts = [`☀️ สรุปเช้า ${thaiDate(today)}`];
  parts.push(`นัดวันนี้ ${todays.length}${todays.length ? '\n' + todays.map(line).join('\n') : ''}`);
  parts.push(`พรุ่งนี้ ${tomorrow.length} นัด`);
  if (awaiting.length) parts.push(`รอชำระ ${awaiting.length}: ${awaiting.map((b) => b.code).join(', ')}`);
  if (fresh.length) parts.push(`คำขอใหม่จากเว็บรอยืนยัน ${fresh.length}: ${fresh.map((b) => b.code).join(', ')}`);
  if (unassigned.length) parts.push(`⚠️ ยังไม่มีผู้ช่วย ${unassigned.length}: ${unassigned.map((b) => `${b.code} (${b.date})`).join(', ')}`);
  if (approvals.length) parts.push(`✅ รออนุมัติ ${approvals.length}: ${approvals.map((a) => `${APPROVAL_TYPES[a.type]} ${a.booking_code || a.id}`).join(', ')} (กดในการ์ด LINE หรือหลังบ้าน → รออนุมัติ)`);
  if (refunds.length) parts.push(`💸 อนุมัติแล้ว รอโอนคืน ${refunds.length}: ${refunds.map((r) => `${r.code} ${baht(r.amount)}`).join(', ')}`);
  if (handoffs.length) parts.push(`🙋 ลูกค้าขอคุยกับเจ้าของ 24 ชม.ที่ผ่านมา ${handoffs.length} ครั้ง`);
  const auditLine = await auditDigestLine(deps, nowMs).catch(() => null);
  if (auditLine) parts.push(auditLine);
  const month = today.slice(0, 7);
  const revenue = all.filter((b) => b.date.startsWith(month) && ['paid', 'done'].includes(b.status)).reduce((sum, b) => sum + computeMoney(b).customer_total - computeMoney(b).transport, 0);
  parts.push(`ยอดเดือนนี้ (ชำระแล้ว/เสร็จ) ประมาณ ${baht(revenue)} บาท`);
  const text = parts.join('\n\n');
  const ok = await notifyOwner(deps, s, text);
  return { sent: ok, text };
}

export async function followups(deps, s, nowMs) {
  const today = bkkToday(nowMs);
  const target = addDays(today, 14);
  const all = await deps.repo.listBookings();
  const list = all.filter((b) => b.next_appointment === target && b.line_user_id && b.followup_sent_for !== target
    && !all.some((x) => x.booker_phone === b.booker_phone && x.id !== b.id && x.status !== 'cancelled' && x.date >= today));
  const sent = [];
  for (const b of list) {
    const text = `สวัสดีค่ะ อีก 2 สัปดาห์ (${thaiDate(target)}) ${b.elder_name ? 'คุณ' + b.elder_name : 'คุณพ่อคุณแม่'}มีนัดครั้งถัดไป ให้${deps.brand.brandTh}ไปด้วยอีกไหมคะ ถ้าต้องการ พิมพ์ "จอง" พร้อมเวลานัดได้เลยค่ะ`;
    const r = await deps.line.push(b.line_user_id, text);
    if (r.ok) { await deps.repo.updateBooking(b.id, { followup_sent_for: target }); sent.push({ code: b.code, text }); }
  }
  return { sent };
}

export const JOBS = {
  reminders, 'payment-expiry': paymentExpiry, 'post-visit': postVisit, digest, followups, approvals: approvalReminders,
  'owner-brief': ownerBrief, audit: nightlyAudit, 'analytics-export': analyticsExport, ...STAFF_JOBS, ...MANAGER_JOBS, ...ANALYST_JOBS,
  assure: assureTick, // Wangjai Assure check-ins and escalation (every 15 min)
};

export async function runJob(deps, name, nowMs = Date.now(), input = {}) {
  const fn = JOBS[name];
  if (!fn) throw new Error('unknown job ' + name);
  const s = await loadSettings(deps.repo, deps.brand);
  try {
    const r = await fn(deps, s, nowMs, input);
    await recordJobRun(deps.repo, name, { ok: true }, nowMs);
    return r;
  } catch (err) {
    await recordJobRun(deps.repo, name, { ok: false, error: err && err.message }, nowMs);
    throw err;
  }
}
