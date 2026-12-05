// Jobs for the agent team and Amazon Quick (called through runJob in jobs.js):
//   owner-brief       on demand (queued right after an approval card is sent): the owner_brief agent writes
//                     a short risk note and it is pushed under the card. Advice only, the owner decides.
//   audit             02:30  the auditor agent reads yesterday's chat log (PII masked) and stores flags
//                            that the 07:00 digest shows.
//   analytics-export  03:00  writes yesterday's numbers (no names, phones or addresses) as JSON Lines to the
//                            analytics bucket for Amazon Quick (Quick Sight dashboards, Quick chat, Quick Flows).
import { notifyOwner } from '../lib/line.js';
import { APPROVAL_TYPES } from '../lib/approvals.js';
import { purposeLabel } from '../lib/bookings.js';
import { maskPii } from '../agent/team.js';
import { bkkToday, addDays } from '../../../web/src/shared/booking-rules.js';
import { computeMoney } from '../../../web/src/shared/pricing.js';

const onlyDigits = (p) => String(p || '').replace(/\D/g, '');

/** Facts about a customer, computed by code (the brief agent may not invent any). */
export async function customerHistory(repo, { line_user_id = null, booker_phone = null, excludeId = null } = {}) {
  const phone = onlyDigits(booker_phone);
  const all = (await repo.listBookings()).filter((b) => b.id !== excludeId
    && ((line_user_id && b.line_user_id === line_user_id) || (phone && onlyDigits(b.booker_phone) === phone)));
  const approvals = (await repo.listApprovals({})).filter((a) => all.some((b) => b.id === a.booking_id) || (line_user_id && a.line_user_id === line_user_id));
  return {
    past_bookings: all.length,
    done: all.filter((b) => b.status === 'done').length,
    cancelled: all.filter((b) => b.status === 'cancelled').length,
    cancelled_by_customer_within_24h: all.filter((b) => b.status === 'cancelled' && b.cancelled_by === 'customer' && Number(b.cancel_hours_before) <= 24).length,
    complaints: approvals.filter((a) => a.type === 'complaint').length,
    approvals_rejected: approvals.filter((a) => a.status === 'rejected').length,
    last_visit: all.filter((b) => b.status === 'done').map((b) => b.date).sort().pop() || null,
    purposes: [...new Set(all.map((b) => purposeLabel(b)))].slice(0, 5),
  };
}

/** What the brief agent sees of a booking: no names, phone numbers or street address. */
export function briefBooking(b) {
  if (!b) return null;
  return {
    code: b.code, status: b.status, date: b.date, start_time: b.start_time, pickup_time: b.pickup_time || '', return_time: b.return_time || '',
    district: b.district, purpose: purposeLabel(b), destination: maskPii(b.destination).slice(0, 120), stops: maskPii(b.stops).slice(0, 200),
    package_key: b.package_key, second_person: !!b.second_person, elder_age: b.elder_age || null, mobility: b.mobility || '',
    communication: b.communication || '', needs_lifting: !!b.needs_lifting, health_notes: maskPii(b.health_notes).slice(0, 300),
    channel: b.channel, total: computeMoney(b).customer_total,
  };
}

/** Approval summaries are written for the owner and contain names and addresses: strip them for the AI. */
function scrubSummary(text, b) {
  let out = maskPii(text);
  for (const v of [b && b.booker_name, b && b.elder_name, b && b.pickup_address, b && b.booker_line]) {
    const s = String(v || '').trim();
    if (s.length >= 2) out = out.split(s).join('[ข้อมูลส่วนตัว]');
  }
  return out;
}

export async function ownerBrief(deps, s, _nowMs, input = {}) {
  if (s.agents_owner_brief_enabled === false || !deps.agents) return { skipped: 'off' };
  const a = input.approvalId ? await deps.repo.getApproval(input.approvalId) : null;
  if (!a || a.status !== 'pending') return { skipped: 'not pending' };
  if (a.brief) return { skipped: 'already' };
  const b = a.booking_id ? await deps.repo.getBooking(a.booking_id) : null;
  const facts = {
    approval: { id: a.id, type: APPROVAL_TYPES[a.type] || a.type, reasons: a.reasons || [], summary: scrubSummary(a.summary, b).slice(0, 600), created_at: a.created_at },
    booking: briefBooking(b),
    customer_history: await customerHistory(deps.repo, { line_user_id: a.line_user_id || (b && b.line_user_id), booker_phone: b && b.booker_phone, excludeId: b && b.id }),
  };
  let text;
  try {
    text = String((await deps.agents.brief(facts, { approvalId: a.id })).text || '').trim();
  } catch (err) {
    console.warn('owner brief failed', err.message);
    return { error: err.message };
  }
  if (!text) return { skipped: 'empty' };
  await deps.repo.updateApproval(a.id, { brief: text.slice(0, 1200) }, { status: 'pending' });
  const ok = await notifyOwner(deps, s, `📋 ความเห็นผู้ช่วยเจ้าของ (AI) เรื่อง${facts.approval.type} ${a.booking_code || a.id}\n${text.slice(0, 1200)}\n— เป็นความเห็นประกอบ คุณเป็นคนตัดสินในการ์ดอนุมัติ`);
  return { sent: ok, text };
}

/** Group a day's chat log by customer reference for the auditor. */
export function conversationsForAudit(logs) {
  const by = new Map();
  for (const l of logs.sort((x, y) => String(x.at).localeCompare(String(y.at)))) {
    if (!by.has(l.ref)) by.set(l.ref, []);
    by.get(l.ref).push({ at: String(l.at).slice(11, 16), path: l.path, user: l.user_text, reply: l.reply, tools: l.tools, reviews: l.reviews, reply_review: l.reply_review });
  }
  return [...by.entries()].map(([ref, turns]) => ({ ref, turns: turns.slice(-30) }));
}

export async function nightlyAudit(deps, s, nowMs) {
  if (s.agents_audit_enabled === false || !deps.agents) return { skipped: 'off' };
  const date = addDays(bkkToday(nowMs), -1);
  if (await deps.repo.getAuditReport(date)) return { skipped: 'already' };
  const conversations = conversationsForAudit(await deps.repo.listChatLogs(date));
  const stats = {
    conversations: conversations.length,
    replies: conversations.reduce((n, c) => n + c.turns.length, 0),
    reviewer_stops: conversations.reduce((n, c) => n + c.turns.filter((x) => x.path === 'reply_blocked' || (x.reviews || []).some((r) => r.verdict !== 'pass')).length, 0),
  };
  if (!conversations.length) {
    await deps.repo.saveAuditReport(date, { date, summary: 'ไม่มีบทสนทนา', flags: [], stats });
    return { date, stats };
  }
  let result;
  try {
    // Large days are sent in batches so each call stays small.
    const flags = [];
    const summaries = [];
    for (let i = 0; i < conversations.length; i += 15) {
      const r = await deps.agents.audit({ date, conversations: conversations.slice(i, i + 15) }, { date });
      flags.push(...r.flags);
      if (r.summary) summaries.push(r.summary);
    }
    result = { summary: summaries.join(' ').slice(0, 800), flags: flags.slice(0, 30) };
  } catch (err) {
    console.warn('audit failed', err.message);
    result = { summary: `ตรวจย้อนหลังไม่สำเร็จ (${err.message})`.slice(0, 300), flags: [], failed: true };
  }
  await deps.repo.saveAuditReport(date, { date, ...result, stats });
  const high = result.flags.filter((f) => f.severity === 'high');
  if (high.length) await notifyOwner(deps, s, `🔎 ผู้ตรวจย้อนหลังพบเรื่องสำคัญ ${high.length} เรื่อง (${date})\n${high.slice(0, 5).map((f) => `• ${f.ref}: ${f.issue}`).join('\n')}`);
  return { date, stats, flags: result.flags.length };
}

/** Line for the 07:00 digest. */
export async function auditDigestLine(deps, nowMs) {
  if (!deps.repo.getAuditReport) return null;
  const r = await deps.repo.getAuditReport(addDays(bkkToday(nowMs), -1));
  if (!r || !r.stats || !r.stats.conversations) return null;
  const n = (sev) => (r.flags || []).filter((f) => f.severity === sev).length;
  const flags = (r.flags || []).length ? `พบประเด็น ${r.flags.length} (สำคัญ ${n('high')}, กลาง ${n('medium')}, เล็ก ${n('low')})` : 'ไม่พบประเด็น';
  return `🔎 ผู้ตรวจย้อนหลัง (เมื่อวาน): ${r.stats.conversations} บทสนทนา ${flags}${r.stats.reviewer_stops ? ` · ผู้ตรวจหยุด/ถามกลับ ${r.stats.reviewer_stops} ครั้ง` : ''}`;
}

const minutesBetween = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 60000) : null);

/**
 * Rows for Amazon Quick. No names, phone numbers, addresses, health notes or LINE ids leave the main
 * table: bookings are reduced to date, district, purpose, package, status and money.
 */
export async function analyticsRows(deps, date) {
  const bookings = (await deps.repo.listBookings()).map((b) => {
    const m = computeMoney(b);
    return {
      code: b.code, date: b.date, weekday: new Date(b.date + 'T00:00:00Z').getUTCDay(), start_time: b.start_time, status: b.status,
      channel: b.channel || '', district: b.district || '', purpose: purposeLabel(b), package_key: b.package_key || '',
      second_person: !!b.second_person, assistant_id: b.assistant_id || null, promo: !!b.promo_applied,
      customer_total: m.customer_total, assistant_pay: m.assistant_pay, gross_profit: m.gross_profit, transport: m.transport, overtime_fee: m.overtime_fee,
      created_at: b.created_at || null, cancelled_by: b.cancelled_by || null,
    };
  });
  const approvals = (await deps.repo.listApprovals({})).map((a) => ({
    id: a.id, type: a.type, status: a.status, created_at: a.created_at, decided_at: a.decided_at || null,
    wait_minutes: minutesBetween(a.created_at, a.decided_at), decided_via: a.decided_by ? (String(a.decided_by).startsWith('owner-line') ? 'line' : a.decided_by) : null,
    reasons: (a.reasons || []).length,
  }));
  const chats = (await deps.repo.listChatLogs(date)).map((l) => ({
    date, ref: l.ref, path: l.path, tools: (l.tools || []).join('|'),
    reviewer_actions: (l.reviews || []).map((r) => r.verdict).join('|'), reply_review: l.reply_review ? l.reply_review.verdict : '', brain: l.brain || '',
  }));
  const report = await deps.repo.getAuditReport(date);
  const audit = report ? (report.flags || []).map((f) => ({ date, severity: f.severity, issue: f.issue })) : [];
  return { bookings, approvals, chats, audit };
}

export async function analyticsExport(deps, _s, nowMs) {
  if (!deps.analytics) return { skipped: 'no analytics bucket' };
  const date = addDays(bkkToday(nowMs), -1);
  const rows = await analyticsRows(deps, date);
  const jsonl = (list) => list.map((r) => JSON.stringify(r)).join('\n') + (list.length ? '\n' : '');
  // Snapshots (whole table each night) for bookings/approvals, daily partitions for chats/audit.
  await deps.analytics.put('bookings/bookings.jsonl', jsonl(rows.bookings));
  await deps.analytics.put('approvals/approvals.jsonl', jsonl(rows.approvals));
  await deps.analytics.put(`chats/dt=${date}/chats.jsonl`, jsonl(rows.chats));
  await deps.analytics.put(`audit/dt=${date}/audit.jsonl`, jsonl(rows.audit));
  return { date, bookings: rows.bookings.length, approvals: rows.approvals.length, chats: rows.chats.length, audit: rows.audit.length };
}
