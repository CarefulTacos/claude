// Jobs for the back-office agents (called through runJob in jobs.js, Asia/Bangkok times):
//   coordinate        every 15 min  20:00 alert for tomorrow's jobs the assistant has not confirmed;
//                                   alert when the assistant has not checked in 15 min after pickup time;
//                                   catch-up for family reports that were not sent.
//   family-report     on demand (after check-out): the coordinator words the assistant's note for the family,
//                     code + reviewer check it, then it goes to the booker's LINE (or to the owner if not safe).
//   screen-applicant  on demand (after /api/apply): the recruiter scores the answers (no name, phone, age),
//                     the owner gets a card: นัดสัมภาษณ์ / ไม่รับ.
//   payroll           Mon 08:00  last week's assistant pay, numbers and flags by code, worded by the bookkeeper.
//   marketing         Thu 10:00  3 draft posts + a win-back text from anonymous numbers, checked, sent to the owner.
// None of these move money or post anything publicly by themselves.
import { notifyOwner } from '../lib/line.js';
import { requestApproval } from '../lib/approvals.js';
import { thaiDate, purposeLabel, baht, audit } from '../lib/bookings.js';
import { staffAgent } from '../lib/staff.js';
import { countMetric } from '../lib/agent-health.js';
import { textProblems } from '../agent/staff.js';
import { maskPii } from '../agent/team.js';
import { briefBooking } from './agent-jobs.js';
import { nowIso } from '../lib/http.js';
import { phaseClock } from '../lib/tracking.js';
import { tierReview } from '../lib/tiers.js';
import { bkkToday, addDays } from '../../../web/src/shared/booking-rules.js';
import { ledger } from '../../../web/src/shared/pricing.js';

const bkkNow = (ms) => new Date(ms + 7 * 3600e3).toISOString(); // "YYYY-MM-DDTHH:MM" in Bangkok
const minutesOf = (t) => (/^\d{2}:\d{2}$/.test(t || '') ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null);

// ---------- coordinator ----------
export async function coordinate(deps, s, nowMs) {
  const today = bkkToday(nowMs);
  const hm = minutesOf(bkkNow(nowMs).slice(11, 16));
  const names = Object.fromEntries((await deps.repo.listAssistants()).map((a) => [a.id, a.nickname]));
  const out = { unconfirmed: [], late: [], reports: [] };

  if (hm >= 20 * 60) {
    const tomorrow = addDays(today, 1);
    const list = (await deps.repo.listBookings({ from: tomorrow, to: tomorrow }))
      .filter((b) => ['confirmed', 'paid'].includes(b.status) && b.assistant_id && !b.assistant_confirmed_at && !b.unconfirmed_alert_at);
    if (list.length) {
      await notifyOwner(deps, s, `📋 งานพรุ่งนี้ที่ผู้ช่วยยังไม่กดยืนยันในพอร์ทัล:\n${list.map((b) => `• ${b.code} ${b.pickup_time || b.start_time} ${names[b.assistant_id] || ''}`).join('\n')}\nโทรเช็กกับผู้ช่วยก่อนนอนนะครับ`);
      for (const b of list) await deps.repo.updateBooking(b.id, { unconfirmed_alert_at: nowIso() });
      out.unconfirmed = list.map((b) => b.code);
    }
  }

  const todays = (await deps.repo.listBookings({ from: today, to: today })).filter((b) => ['confirmed', 'paid'].includes(b.status) && b.assistant_id);
  for (const b of todays) {
    const pickup = minutesOf(b.pickup_time) ?? (minutesOf(b.start_time) !== null ? minutesOf(b.start_time) - 60 : null);
    if (pickup === null || b.checkin_at || b.late_alert_at || hm < pickup + 15) continue;
    await notifyOwner(deps, s, `⏰ ${b.code}: เลยเวลารับ ${String(Math.floor(pickup / 60)).padStart(2, '0')}:${String(pickup % 60).padStart(2, '0')} มา 15 นาที ${names[b.assistant_id] || 'ผู้ช่วย'} ยังไม่เช็กอิน\nโทรหาผู้ช่วย และถ้าจำเป็นโทรแจ้งครอบครัว ${b.booker_phone}`);
    await deps.repo.updateBooking(b.id, { late_alert_at: nowIso() });
    out.late.push(b.code);
  }

  // Catch-up: a check-out whose family report was not handled (queue failed, function timed out).
  if (s.agents_coordinator_enabled !== false) {
    const since = addDays(today, -2);
    for (const b of await deps.repo.listBookings({ from: since, to: today })) {
      if (b.checkout_at && !b.family_report_status && Date.parse(b.checkout_at) < nowMs - 10 * 60e3) out.reports.push((await familyReport(deps, s, nowMs, { bookingId: b.id })).status);
    }
  }
  return out;
}

/** Word the assistant's check-out note for the family. Only sent when code checks and the reviewer pass. */
export async function familyReport(deps, s, _nowMs, input = {}) {
  const b = await deps.repo.getBooking(input.bookingId);
  if (!b || !b.checkout_at || b.family_report_status) return { status: 'skipped' };
  // Claim it first so a retry or the catch-up never sends twice.
  const claimed = await deps.repo.updateBooking(b.id, { family_report_status: 'working' }, { expect: { family_report_status: null } });
  if (!claimed) return { status: 'skipped' };
  const asst = await deps.repo.getAssistant(b.assistant_id);
  // Phase times (Bangkok HH:MM) only: the family report never carries coordinates.
  const facts = { booking: { ...briefBooking(b), elder_name: b.elder_name }, assistant_nickname: asst ? asst.nickname : 'ผู้ช่วย', returned_home_at: b.actual_end, note: b.checkout_note, phase_times: phaseClock(b) };
  const ownerCopy = async (why, draft) => {
    await notifyOwner(deps, s, `📝 รายงานถึงครอบครัว ${b.code} ยังไม่ได้ส่ง (${why})\nบันทึกของผู้ช่วย: ${b.checkout_note}${draft ? `\n\nร่างที่ AI เขียน:\n${draft}` : ''}\n\nตรวจแล้วส่งเองใน LINE OA Manager`);
  };
  let status;
  if (s.agents_coordinator_enabled === false) { status = 'owner'; await ownerCopy('ปิดผู้ประสานงาน AI ไว้'); }
  else if (!b.line_user_id) { status = 'no_line'; await ownerCopy('ลูกค้าไม่ได้เชื่อม LINE'); }
  else {
    const r = await staffAgent(deps, 'coordinator', 'family_report', { booking: facts.booking, note: b.checkout_note, returned_home_at: b.actual_end, assistant_nickname: facts.assistant_nickname, phase_times: facts.phase_times });
    const problems = r.text ? textProblems(r.text) : ['ไม่มีร่าง'];
    let verdict = { verdict: 'block', reasons: [] };
    if (r.text && !r.needs_owner && !problems.length) verdict = await staffAgent(deps, 'reviewer', 'check', { text: r.text, purpose: 'รายงานถึงครอบครัวของผู้สูงอายุทาง LINE', facts });
    if (verdict.verdict === 'pass') {
      const sent = await deps.line.push(b.line_user_id, r.text);
      status = sent.ok ? 'sent' : 'owner';
      if (!sent.ok) await ownerCopy('ส่ง LINE ไม่สำเร็จ', r.text);
    } else {
      status = 'owner';
      if (!r.failed && !r.needs_owner) await countMetric(deps.repo, 'coordinator.family_report.rejected');
      await ownerCopy(r.failed ? 'AI ไม่พร้อม' : r.needs_owner ? 'มีเรื่องที่เจ้าของควรรู้ก่อน' : [...problems, ...verdict.reasons].join(', ') || 'ผู้ตรวจไม่ผ่าน', r.text);
    }
  }
  await deps.repo.updateBooking(b.id, { family_report_status: status, family_report_at: nowIso() });
  await audit(deps.repo, 'system', b.id, 'message', status === 'sent' ? 'ส่งรายงานหลังงานถึงครอบครัวทาง LINE' : `รายงานหลังงานส่งให้เจ้าของตรวจ (${status})`);
  return { status };
}

// ---------- recruiter ----------
export async function screenApplicant(deps, s, _nowMs, input = {}) {
  const app = input.id ? await deps.repo.getRecord('application', input.id) : null;
  if (!app || app.status !== 'new') return { skipped: 'not new' };
  // The recruiter sees only the answers: no name, phone, LINE id or anything that could identify age/sex.
  const answers = {
    district: app.district, weekdays: app.weekdays, avail_from: app.avail_from, avail_to: app.avail_to,
    experience: maskPii(app.experience), why: maskPii(app.why),
    situations: app.questions.map((q, i) => ({ question: q, answer: maskPii(app.answers[i]) })),
  };
  const r = s.agents_recruiter_enabled === false ? { failed: true } : await staffAgent(deps, 'recruiter', 'screen', { answers });
  const scored = !r.failed && r.scores && Object.values(r.scores).every((v) => v !== null);
  const updated = await deps.repo.putRecord('application', app.id, { ...app, status: 'screened', screen: scored ? r : null, screened_at: nowIso() }, { ttlDays: 180 });
  const days = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
  const recLabel = { interview: 'น่านัดสัมภาษณ์', maybe: 'พอใช้ ดูเพิ่ม', decline: 'ไม่แนะนำ' };
  await requestApproval(deps, s, {
    type: 'applicant', extra: { record_id: app.id },
    reasons: scored
      ? [`AI แนะนำ: ${recLabel[r.recommendation]}`, ...r.strengths.slice(0, 2).map((x) => 'จุดเด่น: ' + x), ...r.concerns.slice(0, 3).map((x) => 'ข้อกังวล: ' + x)]
      : ['AI ไม่ได้ประเมิน อ่านคำตอบในหลังบ้าน → ผู้สมัคร'],
    summary: `${app.nickname} · เขต${app.district} · ว่าง ${app.weekdays.map((d) => days[d]).join(' ')} ${app.avail_from || ''}${app.avail_to ? '–' + app.avail_to : ''}`
      + (scored ? `\nคะแนน รับผิดชอบ ${r.scores.reliability} ใจเย็น ${r.scores.empathy} ความปลอดภัย ${r.scores.safety} เวลาว่าง ${r.scores.availability}\n${r.summary}` : '')
      + '\nดูคำตอบเต็มและเบอร์โทรในหลังบ้าน → ผู้สมัคร',
  });
  return { screened: updated.id, recommendation: scored ? r.recommendation : null };
}

// ---------- bookkeeper ----------
/** Monday: last week's (Mon–Sun) assistant pay. Numbers and flags are computed here, never by the model. */
export async function payroll(deps, s, nowMs) {
  if (s.agents_bookkeeper_enabled === false) return { skipped: 'off' };
  const today = bkkToday(nowMs);
  const from = addDays(today, -7), to = addDays(today, -1);
  const all = await deps.repo.listBookings({ from, to });
  const names = Object.fromEntries((await deps.repo.listAssistants()).map((a) => [a.id, a.nickname]));
  const people = {};
  const flags = [];
  for (const b of all) {
    if (['paid', 'confirmed'].includes(b.status) && b.date < today && b.assistant_id) flags.push(`${b.code} (${b.date}) ยังไม่กด "เสร็จสิ้น" จึงยังไม่นับค่าตอบแทน`);
    if (!['done', 'cancelled'].includes(b.status) || !b.assistant_id) continue;
    const owed = ledger(b).assistant_owed;
    if (owed <= 0) continue;
    const p = (people[b.assistant_id] ||= { nickname: names[b.assistant_id] || `#${b.assistant_id}`, jobs: 0, owed: 0, unpaid: 0 });
    p.jobs += 1; p.owed += owed; if (!b.assistant_paid) p.unpaid += owed;
    if (b.status === 'done' && !b.checkin_at) flags.push(`${b.code} ไม่มีเช็กอินในพอร์ทัล`);
    if (b.status === 'done' && b.transport_reported !== undefined && Number(b.transport_reported) !== Number(b.transport_cost || 0)) flags.push(`${b.code} ค่าเดินทางที่ผู้ช่วยแจ้ง ${b.transport_reported} ≠ ในระบบ ${b.transport_cost || 0}`);
    if (b.status === 'done' && b.actual_end && b.return_time && minutesOf(b.actual_end) - minutesOf(b.return_time) >= 30 && !(b.overtime_min > 0)) flags.push(`${b.code} กลับถึงบ้าน ${b.actual_end} เกินเวลาแพ็กเกจ แต่ไม่มีค่าล่วงเวลา`);
  }
  const shadows = all.filter((b) => b.shadow_assistant_id && b.status === 'done').map((b) => `${b.code} ${names[b.shadow_assistant_id] || ''} (งานคู่ ตั้งค่าตอบแทนเอง)`);
  const rows = Object.values(people);
  const total = rows.reduce((t, p) => t + p.unpaid, 0);
  const facts = { week: `${from} ถึง ${to}`, total_unpaid: total, people: rows, flags, shadow_jobs: shadows };
  const plain = `💰 ค่าตอบแทนผู้ช่วย ${thaiDate(from)}–${thaiDate(to)}\nค้างจ่ายรวม ${baht(total)} บาท\n${rows.map((p) => `• ${p.nickname} ${p.jobs} งาน ${baht(p.unpaid)} บาท`).join('\n') || '• ไม่มีงาน'}`
    + (flags.length ? `\n\nตรวจก่อนโอน:\n${flags.map((f) => '• ' + f).join('\n')}` : '') + (shadows.length ? `\n\nงานคู่: ${shadows.join(', ')}` : '');
  if (!rows.length && !flags.length) return { sent: false, text: '' };
  const r = await staffAgent(deps, 'bookkeeper', 'payroll', facts);
  // The model's text is kept only if every amount it mentions is one of the computed numbers.
  const allowed = new Set([total, ...rows.flatMap((p) => [p.owed, p.unpaid, p.jobs])].map(String));
  const nums = (r.text || '').replace(/,/g, '').match(/\d{3,}/g) || [];
  const text = r.text && nums.every((n) => allowed.has(n) || /^20\d\d$/.test(n)) ? `${r.text}\n\n(ตัวเลขจากระบบ)\n${plain}` : plain;
  const ok = await notifyOwner(deps, s, `${text}\nจ่ายแล้วกด "จ่ายแล้ว" ในหลังบ้าน → ค่าตอบแทนผู้ช่วย`);
  return { sent: ok, total, flags: flags.length };
}

// ---------- marketer ----------
const SEASON = {
  '01': 'ปีใหม่ ตรวจสุขภาพประจำปี', '02': 'ตรุษจีน วันวาเลนไทน์', '03': 'ปิดเทอม อากาศร้อน', '04': 'สงกรานต์ วันผู้สูงอายุแห่งชาติ (13 เม.ย.) รดน้ำดำหัว',
  '05': 'ต้นฝน ฉีดวัคซีนไข้หวัดใหญ่', '06': 'หน้าฝน', '07': 'เข้าพรรษา ทำบุญ', '08': 'วันแม่ (12 ส.ค.)', '09': 'หน้าฝน',
  '10': 'ออกพรรษา ทอดกฐิน', '11': 'ลอยกระทง อากาศเริ่มเย็น', '12': 'วันพ่อ (5 ธ.ค.) ปีใหม่ ตรวจสุขภาพก่อนสิ้นปี',
};

export async function marketing(deps, s, nowMs, input = {}) {
  if (s.agents_marketer_enabled === false) return { skipped: 'off' };
  const today = bkkToday(nowMs);
  const recent = (await deps.repo.listBookings({ from: addDays(today, -30), to: today })).filter((b) => b.status === 'done');
  const top = (key) => Object.entries(recent.reduce((m, b) => { const k = key(b); m[k] = (m[k] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  const scores = recent.map((b) => Number(b.review_score)).filter((n) => n >= 1 && n <= 5);
  const stats = {
    jobs_last_30_days: recent.length, top_purposes: top(purposeLabel), top_districts: top((b) => b.district),
    average_review: scores.length >= 3 ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null,
    packages: s.packages.map((p) => ({ name: p.name, hours: p.hours, price: p.price })), promo_percent: s.promo_remaining > 0 ? s.promo_percent : 0,
  };
  // An owner brief from the analyst page (POST insights/…/brief): title / segment / action, written by the analyst, picked by the owner.
  const b = input && input.brief && typeof input.brief === 'object' ? input.brief : null;
  const brief = b ? { title: String(b.title || '').slice(0, 140), segment: String(b.segment || '').slice(0, 120), action: String(b.action || '').slice(0, 500) } : null;
  const r = await staffAgent(deps, 'marketer', 'posts', { stats, season: SEASON[today.slice(5, 7)] || '', ...(brief ? { brief } : {}) });
  if (r.failed || !r.posts.length) return { sent: false };
  const ok = [], held = [];
  for (const p of [...r.posts, ...(r.winback ? [{ channel: 'winback', text: r.winback }] : [])]) {
    const problems = textProblems(p.text);
    const v = problems.length ? { verdict: 'block', reasons: problems } : await staffAgent(deps, 'reviewer', 'check', { text: p.text, purpose: `โพสต์การตลาด (${p.channel})`, facts: stats });
    (v.verdict === 'pass' ? ok : held).push({ ...p, reasons: v.reasons });
  }
  if (held.length) await countMetric(deps.repo, 'marketer.posts.rejected', nowMs, held.length);
  const label = { facebook: 'Facebook', instagram: 'Instagram', line_voom: 'LINE VOOM', winback: 'ชวนลูกค้าเก่า (ส่งเฉพาะคนที่ยินยอมรับข่าวสาร)' };
  const msgs = [`📣 ร่างโพสต์${brief ? `ตามโจทย์ "${brief.title}"` : 'สัปดาห์นี้'} ${ok.length} ชิ้น (ยังไม่ได้โพสต์ ตรวจแล้วโพสต์เอง)${held.length ? `\nผู้ตรวจตัดออก ${held.length} ชิ้น: ${held.map((p) => `${label[p.channel] || p.channel} (${p.reasons.join(', ') || 'ไม่ผ่าน'})`).join('; ')}` : ''}`,
    ...ok.slice(0, 4).map((p) => `【${label[p.channel] || p.channel}】\n${p.text}${p.image_idea ? `\n\n🖼 ไอเดียรูป: ${p.image_idea}` : ''}`)];
  const sent = await notifyOwner(deps, s, msgs.slice(0, 5));
  return { sent, drafts: ok.length, held: held.length };
}

export const STAFF_JOBS = {
  coordinate, 'family-report': familyReport, tiers: tierReview, 'screen-applicant': screenApplicant, payroll, marketing,
};

