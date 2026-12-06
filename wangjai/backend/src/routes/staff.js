// Staff portal API (/api/staff/*) for assistants, and the job application form (/api/apply).
// Auth: "X-Access-Token: <portal token>" (or Authorization: Bearer; the page reads it from the #k= fragment of the personal link).
//
// Training (trainer + reviewer agents): lessons, code-graded quizzes, role-play scenarios graded by the
// reviewer, questions answered only from the handbook. Finished → owner approves → shadow job with a
// senior → the senior signs off the practical checklist → ready for jobs.
// Jobs (coordinator): confirm, check in, check out (note for the family), can't go, sign off a trainee.
import { json, fail, readJson, handleError, sameOrigin, clientIp, nowIso, accessToken } from '../lib/http.js';
import { hit } from '../lib/ratelimit.js';
import { loadSettings } from '../lib/settings.js';
import { notifyOwner } from '../lib/line.js';
import { audit, thaiDate, purposeLabel } from '../lib/bookings.js';
import { requestApproval } from '../lib/approvals.js';
import { autoAssign, siteUrl } from '../lib/ops.js';
import { tierProgress, listIncidents } from '../lib/tiers.js';
import { PHASE_LABEL, canMoveTo, validPoint, addPoint, ensureTrackToken, trackLink, ACTIVE_PHASES } from '../lib/tracking.js';
import { tierStats, tierOf, MENTOR_BONUS } from '../../../web/src/shared/tiers.js';
import {
  assistantByToken, loadProgress, saveProgress, moduleState, allComplete, staffAgent, queueJob, TRAINING_STATUS,
} from '../lib/staff.js';
import { MODULES, PRACTICAL, PASS_RULE, moduleById, publicModule, gradeQuiz, handbookText } from '../training/curriculum.js';
import { bkkToday, addDays, normalizePhone, DISTRICTS } from '../../../web/src/shared/booking-rules.js';

const MAX_TURNS = 8;
const AI_PER_HOUR = 60;
const EMERGENCY = /(ฉุกเฉิน|หมดสติ|ไม่หายใจ|หายใจไม่ออก|เจ็บหน้าอก|ชัก|ล้ม.*(หัว|ศีรษะ)|เลือดออกมาก|ปากเบี้ยว|แขนขาอ่อนแรง)/;
const str = (v, max) => String(v ?? '').trim().slice(0, max);

async function aiBudget(ctx, a) {
  return (await hit(ctx.repo, ctx.rateSalt, 'staff-ai', String(a.id), 3600)) <= AI_PER_HOUR;
}

// ---------- training ----------
async function me(ctx) {
  const a = ctx.assistant;
  const p = await loadProgress(ctx.repo, a.id);
  return json({
    ok: true, nickname: a.nickname, training_status: a.training_status || 'ready', training_label: TRAINING_STATUS[a.training_status || 'ready'],
    pass_rule: PASS_RULE, owner_note: p.owner_note || '', practical: PRACTICAL,
    modules: MODULES.map((m) => ({ id: m.id, title: m.title, minutes: m.minutes, ...moduleState(p, m) })),
    can_submit: a.training_status === 'training' && allComplete(p),
    tier: tierProgress(a, tierStats(a.id, await ctx.repo.listBookings(), await listIncidents(ctx.repo, a.id))),
  });
}

async function getModule(ctx) {
  const m = moduleById(ctx.params.mod);
  if (!m) return fail(404, 'ไม่พบบทเรียน');
  const p = await loadProgress(ctx.repo, ctx.assistant.id);
  const sess = (p.sessions || {})[m.id];
  return json({ ok: true, module: publicModule(m), state: moduleState(p, m), transcript: sess ? sess.transcript : null });
}

async function quiz(ctx) {
  const m = moduleById(ctx.params.mod);
  if (!m) return fail(404, 'ไม่พบบทเรียน');
  const body = await readJson(ctx.request);
  const r = gradeQuiz(m, body.answers);
  const p = await loadProgress(ctx.repo, ctx.assistant.id);
  const x = (p.modules[m.id] ||= {});
  x.quiz_attempts = (x.quiz_attempts || 0) + 1;
  if (r.passed && !x.quiz_passed_at) x.quiz_passed_at = nowIso();
  await saveProgress(ctx.repo, p);
  // Only say which answers were wrong and why; the right choice is not revealed.
  return json({ ok: true, ...r, results: r.results.map((x) => ({ ok: x.ok, why: x.ok ? x.why : '' })), state: moduleState(p, m) });
}

async function scenarioTurn(ctx) {
  const m = moduleById(ctx.params.mod);
  if (!m || !m.scenario) return fail(404, 'บทนี้ไม่มีสถานการณ์จำลอง');
  const body = await readJson(ctx.request);
  const message = str(body.message, 600);
  if (!message) return fail(400, 'พิมพ์คำตอบก่อน');
  if (!(await aiBudget(ctx, ctx.assistant))) return fail(429, 'ใช้งานถี่เกินไป พักสักครู่แล้วลองใหม่');
  const p = await loadProgress(ctx.repo, ctx.assistant.id);
  const sess = ((p.sessions ||= {})[m.id] ||= { transcript: [{ role: 'persona', text: m.scenario.opening }], done: false });
  const turns = sess.transcript.filter((t) => t.role === 'trainee').length;
  if (sess.done || turns >= MAX_TURNS) return fail(409, 'บทสนทนานี้จบแล้ว กด "ส่งให้ตรวจ" หรือ "เริ่มใหม่"');
  sess.transcript.push({ role: 'trainee', text: message });
  const r = await staffAgent(ctx, 'trainer', 'roleplay', {
    scenario: { persona: m.scenario.persona, situation: m.scenario.situation }, transcript: sess.transcript,
  }, { sessionKey: `trainee-${ctx.assistant.id}` });
  if (r.failed) { sess.transcript.pop(); return fail(503, 'ระบบฝึกสนทนาไม่พร้อมตอนนี้ ลองใหม่ภายหลัง'); }
  sess.transcript.push({ role: 'persona', text: r.reply });
  sess.done = r.done || turns + 1 >= MAX_TURNS;
  await saveProgress(ctx.repo, p);
  return json({ ok: true, reply: r.reply, done: sess.done, transcript: sess.transcript });
}

async function scenarioGrade(ctx) {
  const m = moduleById(ctx.params.mod);
  if (!m || !m.scenario) return fail(404, 'บทนี้ไม่มีสถานการณ์จำลอง');
  const p = await loadProgress(ctx.repo, ctx.assistant.id);
  const sess = (p.sessions || {})[m.id];
  if (!sess || sess.transcript.filter((t) => t.role === 'trainee').length < 2) return fail(400, 'ตอบอย่างน้อย 2 ครั้งก่อนส่งตรวจ');
  if (!(await aiBudget(ctx, ctx.assistant))) return fail(429, 'ใช้งานถี่เกินไป พักสักครู่แล้วลองใหม่');
  const r = await staffAgent(ctx, 'reviewer', 'grade', { rubric: m.scenario.rubric, situation: m.scenario.situation, transcript: sess.transcript });
  if (r.failed) return fail(503, 'ระบบตรวจไม่พร้อมตอนนี้ ลองใหม่ภายหลัง (คำตอบของคุณยังอยู่)');
  const x = (p.modules[m.id] ||= {});
  x.scenario_attempts = (x.scenario_attempts || 0) + 1;
  if (r.pass && !x.scenario_passed_at) x.scenario_passed_at = nowIso();
  delete p.sessions[m.id];
  await saveProgress(ctx.repo, p);
  return json({ ok: true, pass: r.pass, criteria: r.criteria, feedback: r.feedback, state: moduleState(p, m) });
}

async function scenarioReset(ctx) {
  const m = moduleById(ctx.params.mod);
  if (!m || !m.scenario) return fail(404, 'บทนี้ไม่มีสถานการณ์จำลอง');
  const p = await loadProgress(ctx.repo, ctx.assistant.id);
  if (p.sessions) delete p.sessions[m.id];
  await saveProgress(ctx.repo, p);
  return json({ ok: true, transcript: [{ role: 'persona', text: m.scenario.opening }] });
}

/** Question to the trainer: answered from the handbook only, checked by the reviewer, owner asked otherwise. */
async function ask(ctx) {
  const body = await readJson(ctx.request);
  const question = str(body.question, 500);
  if (question.length < 3) return fail(400, 'พิมพ์คำถามก่อน');
  if (!(await aiBudget(ctx, ctx.assistant))) return fail(429, 'ใช้งานถี่เกินไป พักสักครู่แล้วลองใหม่');
  const urgent = EMERGENCY.test(question) ? 'ถ้าเกิดขึ้นตอนนี้: โทร 1669 ทันที แล้วโทรแจ้งญาติและเจ้าของ\n\n' : '';
  const handbook = handbookText();
  const r = await staffAgent(ctx, 'trainer', 'ask', { handbook, question });
  let answer = r.answer, toOwner = r.needs_owner || r.failed;
  if (answer && !toOwner) {
    const c = await staffAgent(ctx, 'reviewer', 'check', { text: answer, purpose: 'คำตอบถึงผู้ช่วยใหม่ (ต้องตรงกับคู่มือ)', facts: handbook });
    if (c.verdict !== 'pass') { answer = ''; toOwner = true; }
  }
  if (toOwner) {
    const s = await loadSettings(ctx.repo, ctx.brand);
    await notifyOwner(ctx, s, `❓ ผู้ช่วย ${ctx.assistant.nickname} ถามในพอร์ทัล (คู่มือตอบไม่ได้): "${question}"`);
  }
  return json({
    ok: true, module: r.module || '',
    answer: urgent + (answer && !toOwner ? answer : 'เรื่องนี้ยังไม่มีคำตอบที่แน่ชัดในคู่มือ ส่งคำถามให้เจ้าของแล้ว เจ้าของจะติดต่อกลับค่ะ'),
    sent_to_owner: !!toOwner,
  });
}

async function submit(ctx) {
  const a = ctx.assistant;
  if (a.training_status !== 'training') return fail(409, 'ส่งได้เฉพาะช่วงกำลังเทรน');
  const p = await loadProgress(ctx.repo, a.id);
  if (!allComplete(p)) return fail(400, 'ยังเรียนไม่ครบทุกบท');
  const u = await ctx.repo.updateAssistant(a.id, { training_status: 'awaiting_approval', updated_at: nowIso() });
  p.submitted_at = nowIso();
  p.owner_note = '';
  await saveProgress(ctx.repo, p);
  const s = await loadSettings(ctx.repo, ctx.brand);
  const tries = MODULES.map((m) => { const x = p.modules[m.id] || {}; return `${m.title}: แบบทดสอบ ${x.quiz_attempts || 0} ครั้ง${m.scenario ? `, สถานการณ์ ${x.scenario_attempts || 0} ครั้ง` : ''}`; });
  await requestApproval(ctx, s, {
    type: 'training', extra: { assistant_id: a.id },
    reasons: ['ผ่านแบบทดสอบและสถานการณ์จำลองครบทุกบท', 'ถ้าอนุมัติ: งานแรกจะไปคู่กับรุ่นพี่ แล้วรุ่นพี่ยืนยันทักษะจริง'],
    summary: `${a.nickname} (เขต${a.district || '-'}) เทรนครบ ${MODULES.length} บท\n${tries.join('\n')}`,
  });
  return json({ ok: true, training_status: u.training_status });
}

// ---------- jobs ----------
const ACTIVE = ['confirmed', 'paid', 'done'];

async function myJobs(repo, a) {
  const list = await repo.listBookings({ from: addDays(bkkToday(), -1), to: addDays(bkkToday(), 14) });
  return list.filter((b) => ACTIVE.includes(b.status) && (b.assistant_id === a.id || b.shadow_assistant_id === a.id));
}

function jobView(b, a, names) {
  const lead = b.assistant_id === a.id;
  return {
    id: b.id, code: b.code, date: b.date, date_label: thaiDate(b.date), pickup_time: b.pickup_time || '', start_time: b.start_time,
    role: lead ? 'lead' : 'shadow', partner: lead ? names[b.shadow_assistant_id] || null : names[b.assistant_id] || null,
    purpose: purposeLabel(b), destination: b.destination, stops: b.stops || '', district: b.district, pickup_address: b.pickup_address, maps_link: b.maps_link || '',
    elder_name: b.elder_name, elder_age: b.elder_age, mobility: b.mobility, communication: b.communication, communication_other: b.communication_other || '',
    health_notes: b.health_notes || '', fasting: b.fasting, second_person: !!b.second_person, errands: b.errands || '', transport_mode: b.transport_mode || '',
    booker_name: b.booker_name, booker_phone: b.booker_phone, emergency_phone: b.emergency_phone, package_name: b.package_name,
    confirmed_at: b.assistant_confirmed_at || null, checkin_at: b.checkin_at || null, checkout_at: b.checkout_at || null,
    done: b.status === 'done', needs_signoff: lead && !!b.shadow_assistant_id && !b.shadow_signoff,
    tier_requested: b.tier_requested || 'common',
    phase: b.phase || null, phase_label: b.phase ? PHASE_LABEL[b.phase] : '', phase_times: b.phase_times || {},
    tracking: lead && ACTIVE_PHASES.includes(b.phase) && b.date === bkkToday(),
  };
}

async function jobs(ctx) {
  const names = Object.fromEntries((await ctx.repo.listAssistants()).map((x) => [x.id, x.nickname]));
  return json({ ok: true, jobs: (await myJobs(ctx.repo, ctx.assistant)).map((b) => jobView(b, ctx.assistant, names)), practical: PRACTICAL });
}

async function leadJob(ctx) {
  const b = await ctx.repo.getBooking(ctx.params.id);
  if (!b || b.assistant_id !== ctx.assistant.id || !['confirmed', 'paid'].includes(b.status)) return null;
  return b;
}

async function confirmJob(ctx) {
  const b = await leadJob(ctx);
  if (!b) return fail(404, 'ไม่พบงานนี้');
  if (!b.assistant_confirmed_at) {
    await ctx.repo.updateBooking(b.id, { assistant_confirmed_at: nowIso(), updated_at: nowIso() });
    await audit(ctx.repo, 'assistant', b.id, 'assistant', `${ctx.assistant.nickname} ยืนยันรับงาน`);
  }
  return json({ ok: true });
}

async function checkin(ctx) {
  const b = await leadJob(ctx);
  if (!b) return fail(404, 'ไม่พบงานนี้');
  if (b.date !== bkkToday()) return fail(409, 'เช็กอินได้เฉพาะวันงาน');
  if (!b.checkin_at) {
    const at = nowIso();
    const phase = canMoveTo(b.phase, 'in_service') ? { phase: 'in_service', phase_times: { ...(b.phase_times || {}), in_service: at } } : {};
    await ctx.repo.updateBooking(b.id, { checkin_at: at, assistant_confirmed_at: b.assistant_confirmed_at || at, ...phase, updated_at: at });
    await audit(ctx.repo, 'assistant', b.id, 'assistant', `${ctx.assistant.nickname} เช็กอิน (ถึงบ้านลูกค้า)`);
  }
  return json({ ok: true });
}

async function checkout(ctx) {
  const b = await leadJob(ctx);
  if (!b) return fail(404, 'ไม่พบงานนี้');
  if (!b.checkin_at) return fail(409, 'ยังไม่ได้เช็กอิน');
  if (b.checkout_at) return fail(409, 'เช็กเอาต์ไปแล้ว');
  const body = await readJson(ctx.request);
  const note = str(body.note, 2000);
  const end = str(body.actual_end, 5);
  const transport = Math.round(Number(body.transport) || 0);
  if (note.length < 20) return fail(400, 'เขียนบันทึกถึงครอบครัวอย่างน้อย 1–2 ประโยค (ไปไหน หมอว่าอย่างไร นัดครั้งหน้า สภาพทั่วไป)');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(end)) return fail(400, 'ใส่เวลาส่งกลับถึงบ้านจริง (เช่น 14:30)');
  if (transport < 0 || transport > 5000) return fail(400, 'ค่าเดินทางไม่ถูกต้อง');
  const at = nowIso();
  await ctx.repo.updateBooking(b.id, { checkout_at: at, checkout_note: note, actual_end: end, transport_reported: transport, phase: 'done', phase_times: { ...(b.phase_times || {}), done: at }, updated_at: at });
  await audit(ctx.repo, 'assistant', b.id, 'assistant', `${ctx.assistant.nickname} เช็กเอาต์ ส่งกลับถึงบ้าน ${end} ค่าเดินทางที่แจ้ง ${transport} บาท`);
  const s = await loadSettings(ctx.repo, ctx.brand);
  // Money is never changed automatically: the owner checks overtime/transport and presses "เสร็จสิ้น".
  await notifyOwner(ctx, s, `✅ ${b.code} ${ctx.assistant.nickname} ส่งกลับถึงบ้านแล้ว ${end} (นัดเริ่ม ${b.pickup_time || b.start_time})\nค่าเดินทางที่ผู้ช่วยแจ้ง ${transport} บาท\nตรวจค่าล่วงเวลา/ค่าเดินทาง แล้วกด "เสร็จสิ้น" ในหลังบ้าน`);
  if (s.agents_coordinator_enabled !== false) await queueJob(ctx, 'family-report', { bookingId: b.id }).catch((err) => console.warn('family report not queued', err.message));
  return json({ ok: true });
}

async function cantGo(ctx) {
  const b = await ctx.repo.getBooking(ctx.params.id);
  const me = ctx.assistant;
  if (!b || !['confirmed', 'paid'].includes(b.status) || (b.assistant_id !== me.id && b.shadow_assistant_id !== me.id)) return fail(404, 'ไม่พบงานนี้');
  if (b.checkin_at) return fail(409, 'เช็กอินแล้ว ถ้ามีปัญหาให้โทรหาเจ้าของ');
  const reason = str((await readJson(ctx.request)).reason, 300);
  if (!reason) return fail(400, 'บอกเหตุผลสั้น ๆ');
  const s = await loadSettings(ctx.repo, ctx.brand);
  if (b.shadow_assistant_id === me.id) {
    await ctx.repo.updateBooking(b.id, { shadow_assistant_id: null, updated_at: nowIso() });
    await audit(ctx.repo, 'assistant', b.id, 'assign', `${me.nickname} (งานคู่) ไปไม่ได้: ${reason}`);
    return json({ ok: true });
  }
  const declined = [...new Set([...(b.declined_by || []), me.id])];
  const u = await ctx.repo.updateBooking(b.id, { assistant_id: null, assistant_confirmed_at: null, declined_by: declined, updated_at: nowIso() }, { expect: { assistant_id: me.id } });
  if (!u) return fail(409, 'งานนี้เปลี่ยนแล้ว รีเฟรชหน้า');
  await audit(ctx.repo, 'assistant', b.id, 'assign', `${me.nickname} แจ้งไปไม่ได้: ${reason}`);
  const again = await autoAssign(ctx, u, s);
  const who = again.assistant_id ? (await ctx.repo.getAssistant(again.assistant_id)).nickname : null;
  await notifyOwner(ctx, s, `🔁 ${b.code} ${thaiDate(b.date)} ${b.pickup_time || b.start_time}: ${me.nickname} ไปไม่ได้ (${reason})\n${who ? `ระบบจัด ${who} แทนแล้ว` : '⚠️ ยังหาคนแทนไม่ได้ กรุณาจัดในหลังบ้าน'}`);
  return json({ ok: true });
}

/** The senior on a shadow job confirms the trainee's practical skills (every item → ready). */
async function signoff(ctx) {
  const b = await ctx.repo.getBooking(ctx.params.id);
  if (!b || b.assistant_id !== ctx.assistant.id || !b.shadow_assistant_id || b.shadow_signoff) return fail(404, 'ไม่พบงานคู่ที่รอยืนยัน');
  if (!b.checkin_at) return fail(409, 'ยืนยันได้หลังเริ่มงาน');
  const body = await readJson(ctx.request);
  const items = PRACTICAL.map((_, i) => Array.isArray(body.items) && body.items[i] === true);
  const note = str(body.note, 500);
  const passed = items.every(Boolean);
  const at = nowIso();
  // A senior who signs off a trainee earns the mentor bonus on this job (added to their pay for the booking).
  const mentor = tierOf(ctx.assistant) === 'senior' ? { mentor_bonus: MENTOR_BONUS } : {};
  await ctx.repo.updateBooking(b.id, { shadow_signoff: { by: ctx.assistant.id, at, items, note, passed }, ...mentor, updated_at: at });
  const t = await ctx.repo.getAssistant(b.shadow_assistant_id);
  const s = await loadSettings(ctx.repo, ctx.brand);
  if (t && t.training_status === 'awaiting_shadow' && passed) {
    await ctx.repo.updateAssistant(t.id, { training_status: 'ready', trained_date: bkkToday(), updated_at: at });
    await audit(ctx.repo, 'assistant', b.id, 'training', `${ctx.assistant.nickname} ยืนยันทักษะของ ${t.nickname} ครบ: พร้อมรับงาน`);
    await notifyOwner(ctx, s, `🎓 ${t.nickname} ผ่านงานคู่กับ ${ctx.assistant.nickname} (${b.code}) พร้อมรับงานแล้ว${note ? `\nหมายเหตุ: ${note}` : ''}`);
  } else if (t) {
    const missing = PRACTICAL.filter((_, i) => !items[i]);
    await audit(ctx.repo, 'assistant', b.id, 'training', `${ctx.assistant.nickname} ยืนยันทักษะของ ${t.nickname} ยังไม่ครบ ${missing.length} ข้อ`);
    await notifyOwner(ctx, s, `📝 ${t.nickname} ยังไม่ผ่านงานคู่ (${b.code}) ขาด: ${missing.join(' / ')}${note ? `\nรุ่นพี่บอก: ${note}` : ''}\nระบบจะจัดงานคู่ให้อีกครั้งอัตโนมัติ`);
  }
  return json({ ok: true, passed });
}

// ---------- live location (only during a job, only the lead assistant) ----------
/** Switch phase: on_the_way → in_service (also checks in) → returning. done comes from check-out. */
async function phase(ctx) {
  const b = await leadJob(ctx);
  if (!b) return fail(404, 'ไม่พบงานนี้');
  if (b.date !== bkkToday()) return fail(409, 'เริ่มติดตามได้เฉพาะวันงาน');
  const body = await readJson(ctx.request);
  const to = String(body.phase || '');
  if (!canMoveTo(b.phase, to)) return fail(409, 'ขั้นตอนนี้ผ่านไปแล้ว หรือข้ามขั้นไม่ได้');
  const at = nowIso();
  const set = { phase: to, phase_times: { ...(b.phase_times || {}), [to]: at }, updated_at: at };
  if (to === 'in_service' && !b.checkin_at) { set.checkin_at = at; set.assistant_confirmed_at = b.assistant_confirmed_at || at; }
  const u = await ctx.repo.updateBooking(b.id, set, { expect: { phase: b.phase ?? null } });
  if (!u) return fail(409, 'สถานะเปลี่ยนแล้ว รีเฟรชหน้า');
  await audit(ctx.repo, 'assistant', b.id, 'assistant', `${ctx.assistant.nickname}: ${PHASE_LABEL[to]}`);
  let link = null;
  if (to === 'on_the_way') {
    const token = await ensureTrackToken(ctx.repo, u);
    const s = await loadSettings(ctx.repo, ctx.brand);
    link = trackLink(siteUrl(ctx, s), token);
    if (b.line_user_id && !b.track_link_sent_at) {
      const r = await ctx.line.push(b.line_user_id, `${ctx.assistant.nickname} กำลังเดินทางไปรับแล้วค่ะ (นัด ${b.code})\nดูสถานะและตำแหน่งล่าสุดได้ที่ลิงก์นี้ (ใช้ได้ถึง 12 ชั่วโมงหลังส่งถึงบ้าน):\n${link}`).catch(() => ({ ok: false }));
      if (r && r.ok) await ctx.repo.updateBooking(b.id, { track_link_sent_at: at });
    }
  }
  const p = validPoint(body);
  if (p) await addPoint(ctx.repo, u, p, to);
  return json({ ok: true, phase: to, phase_label: PHASE_LABEL[to] });
}

async function location(ctx) {
  const b = await leadJob(ctx);
  if (!b) return fail(404, 'ไม่พบงานนี้');
  if (b.date !== bkkToday() || !ACTIVE_PHASES.includes(b.phase)) return fail(409, 'ส่งตำแหน่งได้เฉพาะระหว่างงานเท่านั้น');
  if ((await hit(ctx.repo, ctx.rateSalt, 'staff-loc', String(b.id), 3600)) > 240) return fail(429, 'ส่งตำแหน่งถี่เกินไป');
  const p = validPoint(await readJson(ctx.request));
  if (!p) return fail(400, 'ตำแหน่งไม่ถูกต้อง');
  const r = await addPoint(ctx.repo, b, p, b.phase);
  return json({ ok: true, stored: r.stored });
}

// ---------- job application (public) ----------
const APPLY_QUESTIONS = [
  'ถ้าคุณยายที่พาไปโรงพยาบาลขอให้ช่วยแกะยาและป้อนยาให้ คุณจะทำอย่างไร',
  'ระหว่างรอคิว คุณตาบอกว่าเวียนหัวมาก หน้าซีด คุณจะทำอย่างไร',
  'ถ้าวันงานคุณป่วยกะทันหัน หรือรถติดมากจนจะไปไม่ทัน คุณจะทำอย่างไร',
];
export const APPLY_CONSENT_VERSION = 'apply-2026-12';

export async function apply(ctx) {
  const { request, repo } = ctx;
  if (!sameOrigin(request)) return fail(403, 'ไม่อนุญาต');
  const body = await readJson(request);
  if (typeof body.website === 'string' && body.website.trim()) return json({ ok: true });
  if ((await hit(repo, ctx.rateSalt, 'apply', clientIp(request), 3600)) > 3) return fail(429, 'ส่งใบสมัครบ่อยเกินไป ลองใหม่ภายหลัง');
  const s = await loadSettings(repo, ctx.brand);
  if (s.agents_recruiter_enabled === false && s.apply_open === false) return fail(403, 'ยังไม่เปิดรับสมัคร');
  const e = {};
  const v = {
    nickname: str(body.nickname, 50), full_name: str(body.full_name, 120), phone: normalizePhone(str(body.phone, 20)), line_id: str(body.line_id, 80),
    district: str(body.district, 60), weekdays: [...new Set((Array.isArray(body.weekdays) ? body.weekdays : []).map(String).filter((x) => /^[0-6]$/.test(x)))].sort(),
    avail_from: str(body.avail_from, 5), avail_to: str(body.avail_to, 5), experience: str(body.experience, 1500), why: str(body.why, 1000),
    answers: APPLY_QUESTIONS.map((_, i) => str(Array.isArray(body.answers) ? body.answers[i] : '', 1000)),
  };
  if (!v.nickname) e.nickname = 'กรอกชื่อเล่น';
  if (!v.full_name) e.full_name = 'กรอกชื่อ-นามสกุล';
  if (!v.phone) e.phone = 'เบอร์โทรไม่ถูกต้อง';
  if (!DISTRICTS.includes(v.district)) e.district = 'เลือกเขตที่อยู่';
  if (!v.weekdays.length) e.weekdays = 'เลือกวันที่สะดวกอย่างน้อย 1 วัน';
  if (v.answers.some((x) => x.length < 10)) e.answers = 'ตอบคำถามสถานการณ์ทุกข้อ (อย่างน้อย 1 ประโยค)';
  if (body.consent !== true) e.consent = 'ต้องยินยอมก่อนส่ง';
  if (Object.keys(e).length) return fail(400, 'กรุณาตรวจสอบข้อมูล', { errors: e });
  const id = `APP-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  await repo.putRecord('application', id, { ...v, questions: APPLY_QUESTIONS, status: 'new', created_at: nowIso(), consent_version: APPLY_CONSENT_VERSION }, { ttlDays: 180, expectVersion: null });
  await queueJob(ctx, 'screen-applicant', { id }).catch((err) => console.warn('screen not queued', err.message));
  return json({ ok: true }, 201);
}
export const applyQuestions = () => json({ ok: true, questions: APPLY_QUESTIONS, districts: DISTRICTS, consent_version: APPLY_CONSENT_VERSION });

// ---------- router ----------
const ROUTES = [
  ['GET', /^\/api\/staff\/me$/, me],
  ['GET', /^\/api\/staff\/modules\/([a-z]+)$/, getModule],
  ['POST', /^\/api\/staff\/modules\/([a-z]+)\/quiz$/, quiz],
  ['POST', /^\/api\/staff\/modules\/([a-z]+)\/scenario$/, scenarioTurn],
  ['POST', /^\/api\/staff\/modules\/([a-z]+)\/scenario\/grade$/, scenarioGrade],
  ['POST', /^\/api\/staff\/modules\/([a-z]+)\/scenario\/reset$/, scenarioReset],
  ['POST', /^\/api\/staff\/ask$/, ask],
  ['POST', /^\/api\/staff\/submit$/, submit],
  ['GET', /^\/api\/staff\/jobs$/, jobs],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/confirm$/, confirmJob],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/checkin$/, checkin],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/checkout$/, checkout],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/cant-go$/, cantGo],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/signoff$/, signoff],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/phase$/, phase],
  ['POST', /^\/api\/staff\/jobs\/(\d{1,9})\/location$/, location],
];

export async function handleStaff(request, deps) {
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method.toUpperCase();
    const route = ROUTES.find(([, re]) => re.test(path));
    if (!route) return fail(404, 'ไม่พบ');
    if (route[0] !== method) return fail(405, 'Method not allowed');
    if (method !== 'GET') {
      if (!sameOrigin(request)) return fail(403, 'ไม่อนุญาต');
      if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) return fail(415, 'ต้องส่งข้อมูลแบบ JSON');
    }
    const ip = clientIp(request);
    const token = accessToken(request);
    const assistant = await assistantByToken(deps.repo, token);
    if (!assistant) {
      if ((await hit(deps.repo, deps.rateSalt, 'staff-auth', ip, 900)) > 20) return fail(429, 'ลองบ่อยเกินไป รอ 15 นาที');
      return fail(401, 'ลิงก์ไม่ถูกต้องหรือหมดอายุ ขอลิงก์ใหม่จากเจ้าของ');
    }
    const m = route[1].exec(path);
    const params = /^\d+$/.test(m[1] || '') ? { id: Number(m[1]) } : { mod: m[1] };
    return await route[2]({ ...deps, request, url, params, assistant });
  } catch (err) { return handleError(err); }
}
