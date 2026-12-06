// The market-opportunity analyst ("ดาว"): once a week (Wed 09:00, and on demand from the admin page) it reads
// ANONYMOUS, AGGREGATED numbers that code prepares — counts per week, purpose, package, district, lead source,
// cancellations, chat outcomes, demand by hour/weekday, repeat rate, assistant workload — and suggests
// opportunities, risks and small experiments for the owner.
//
// What it never sees: names, phone numbers, LINE ids, addresses, health notes, chat text or any free text a
// customer wrote. analystInput() builds the input from fixed fields only, and a test checks it.
//
// Two checks before the owner sees it:
//   1. code: every number the report quotes must appear in the input (no invented numbers) → else flagged
//   2. reviewer: the usual text check against the input as facts (fails closed → flagged)
// The analyst never acts. The owner may turn one suggestion into a brief for the marketer (POST insights/…/brief),
// which runs the normal Thursday draft flow (drafts are checked and sent to the owner, never posted).
import { notifyOwner } from '../lib/line.js';
import { staffAgent } from '../lib/staff.js';
import { countMetric } from '../lib/agent-health.js';
import { listActivity } from '../lib/activity.js';
import { purposeLabel } from '../lib/bookings.js';
import { bkkToday, addDays } from '../../../web/src/shared/booking-rules.js';

export const INSIGHT_TTL_DAYS = 400;
const WEEKDAY = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
const inc = (m, k, n = 1) => { const key = String(k || 'ไม่ระบุ'); m[key] = (m[key] || 0) + n; return m; };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
/** Monday (YYYY-MM-DD) of the week a date falls in. */
export function weekOf(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  return addDays(ymd, -((d.getUTCDay() + 6) % 7));
}
const hourOf = (b) => String(b.pickup_time || b.start_time || '').slice(0, 2) || 'ไม่ระบุ';
const customerKey = (b) => b.line_user_id || String(b.booker_phone || '').replace(/\D/g, '') || null; // used for counting only, never output

/**
 * The analyst's whole input: counts and percentages only. Field names are fixed here (allow-list), so adding a
 * field to bookings can never leak it to the model.
 */
export async function analystInput(deps, s, nowMs, weeks = 8) {
  const today = bkkToday(nowMs);
  const from = addDays(weekOf(today), -7 * (weeks - 1));
  const all = await deps.repo.listBookings({ from, to: addDays(today, 30) });
  const past = all.filter((b) => b.date <= today);
  const byWeek = {};
  for (const b of past) {
    const w = weekOf(b.date);
    byWeek[w] = byWeek[w] || { week: w, total: 0, done: 0, cancelled: 0 };
    byWeek[w].total++;
    if (b.status === 'done') byWeek[w].done++;
    if (b.status === 'cancelled') byWeek[w].cancelled++;
  }
  const by = (list, key) => list.reduce((m, b) => inc(m, key(b)), {});
  const pkgName = Object.fromEntries((s.packages || []).map((p) => [p.key, p.name]));
  const cancelled = past.filter((b) => b.status === 'cancelled');

  // repeat customers (counted by an internal key that is not output)
  const perCustomer = {};
  for (const b of past.filter((x) => x.status === 'done')) { const k = customerKey(b); if (k) perCustomer[k] = (perCustomer[k] || 0) + 1; }
  const customers = Object.keys(perCustomer).length;
  const repeat = Object.values(perCustomer).filter((n) => n > 1).length;

  // chat outcomes from the office activity log (code-made notes, no chat text), last 28 days
  const chats = { total: 0, answered: 0, emergency: 0, complaint: 0, owner_handoff: 0, blocked: 0, medical_question_refused: 0, errors: 0, bookings_created_in_chat: 0 };
  for (let i = 0; i < 28; i++) {
    let rows = [];
    try { rows = await listActivity(deps.repo, addDays(today, -i)); } catch { rows = []; }
    for (const a of rows.filter((x) => x.role === 'concierge')) {
      chats.total++;
      const n = a.note || '';
      if (/ฉุกเฉิน/.test(n)) chats.emergency++;
      else if (/ร้องเรียน/.test(n)) chats.complaint++;
      else if (/ขอคำแนะนำการรักษา/.test(n)) chats.medical_question_refused++;
      else if (a.outcome === 'held') chats.owner_handoff++;
      else if (a.outcome === 'blocked') chats.blocked++;
      else if (a.outcome === 'error' || a.outcome === 'failed') chats.errors++;
      else chats.answered++;
      const m = n.match(/สร้างนัดใหม่ (\d+) นัด/); if (m) chats.bookings_created_in_chat += Number(m[1]);
    }
  }

  const assistants = await deps.repo.listAssistants();
  const active = assistants.filter((a) => a.status !== 'left');
  const doneCount = past.filter((b) => b.status === 'done').length;
  const scores = past.map((b) => Number(b.review_score)).filter((n) => n >= 1 && n <= 5);
  return {
    period: { from, to: today, weeks },
    bookings_by_week: Object.values(byWeek).sort((a, b) => a.week.localeCompare(b.week)),
    upcoming_next_30_days: all.filter((b) => b.date > today && b.status !== 'cancelled').length,
    by_purpose: by(past, purposeLabel),
    by_package: by(past, (b) => pkgName[b.package_key] || b.package_key),
    by_district: by(past, (b) => b.district),
    by_channel: by(past, (b) => b.channel || 'web'),
    lead_sources: by(past, (b) => b.heard_from),
    demand_by_pickup_hour: by(past, hourOf),
    demand_by_weekday: by(past, (b) => WEEKDAY[new Date(`${b.date}T00:00:00Z`).getUTCDay()]),
    funnel: {
      created: past.length,
      confirmed_or_paid_or_done: past.filter((b) => ['confirmed', 'paid', 'done'].includes(b.status)).length,
      done: doneCount, cancelled: cancelled.length, done_percent: pct(doneCount, past.length),
    },
    cancellations: {
      by_customer: cancelled.filter((b) => b.cancelled_by !== 'business').length,
      by_business: cancelled.filter((b) => b.cancelled_by === 'business').length,
      under_24h_before_pickup: cancelled.filter((b) => Number(b.cancel_hours_before) < 24).length,
    },
    repeat: { customers_with_done_jobs: customers, came_back: repeat, repeat_percent: pct(repeat, customers) },
    reviews: { count: scores.length, average: scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null },
    chats_last_28_days: chats,
    staff: {
      active_assistants: active.length,
      ready_assistants: active.filter((a) => !a.training_status || a.training_status === 'ready').length,
      done_jobs_per_active_assistant_per_week: active.length ? Math.round((doneCount / active.length / weeks) * 10) / 10 : 0,
    },
    packages: (s.packages || []).map((p) => ({ name: p.name, hours: p.hours, price: p.price })),
  };
}

/** Every number written anywhere in the input (as text). */
export function inputNumbers(input) {
  return new Set((JSON.stringify(input).match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n))));
}
/** Numbers in text that do not appear in the input. Small counting words like "3 ข้อ" (1–3) are allowed. */
export function unsupportedNumbers(text, allowed) {
  const nums = (String(text || '').replace(/(\d),(\d)/g, '$1$2').match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n)));
  return [...new Set(nums.filter((n) => !allowed.has(n) && !(Number(n) >= 1 && Number(n) <= 3 && !n.includes('.'))))];
}

/** Code check of a normalised report: flags opportunities whose numbers are not in the input. */
export function checkReport(report, input) {
  const allowed = inputNumbers(input);
  const opportunities = report.opportunities.map((o) => {
    const bad = unsupportedNumbers([o.title, o.evidence, o.expected_impact].join(' '), allowed);
    return bad.length ? { ...o, flagged: true, flag_reason: `ตัวเลขที่ไม่มีในข้อมูล: ${bad.join(', ')}` } : { ...o, flagged: false };
  });
  const riskBad = report.risks.some((r) => unsupportedNumbers(r, allowed).length);
  return { ...report, opportunities, risks_flagged: riskBad };
}

const idFor = (nowMs) => `INS-${new Date(nowMs + 7 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 12)}`;

/** Weekly / on-demand job. */
export async function analyst(deps, s, nowMs) {
  if (s.agents_analyst_enabled !== true) return { skipped: 'off' };
  const input = await analystInput(deps, s, nowMs);
  const r = await staffAgent(deps, 'analyst', 'report', input);
  if (r.failed || !r.opportunities.length) return { saved: false };
  const checked = checkReport(r, input);
  const flagged = checked.opportunities.filter((o) => o.flagged).length;
  const summary = checked.opportunities.map((o, i) => `${i + 1}. ${o.title}: ${o.evidence} → ${o.suggested_action}`).join('\n');
  const review = await staffAgent(deps, 'reviewer', 'check', { text: summary, purpose: 'รายงานโอกาสตลาดถึงเจ้าของ (ภายใน)', facts: input });
  if (flagged || review.verdict !== 'pass') await countMetric(deps.repo, 'analyst.report.rejected', nowMs, Math.max(1, flagged));
  const id = idFor(nowMs);
  const rec = { id, created_at: new Date(nowMs).toISOString(), period: input.period, input, ...checked, review: { verdict: review.verdict, reasons: review.reasons || [] } };
  await deps.repo.putRecord('insight', id, rec, { ttlDays: INSIGHT_TTL_DAYS });
  await notifyOwner(deps, s, `📈 รายงานโอกาสตลาด (${input.period.from} ถึง ${input.period.to}): ${checked.opportunities.length} ข้อ${flagged ? ` · ติดธงตัวเลขไม่มีในข้อมูล ${flagged} ข้อ` : ''}${review.verdict !== 'pass' ? ' · ผู้ตรวจขอให้อ่านอย่างระวัง' : ''}\nดูในหลังบ้าน → โอกาสตลาด (นักวิเคราะห์แค่เสนอ ไม่ได้ทำอะไรเอง)`);
  return { saved: id, opportunities: checked.opportunities.length, flagged };
}

export const ANALYST_JOBS = { analyst };
