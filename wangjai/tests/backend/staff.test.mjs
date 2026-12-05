// Back-office agents: trainer + staff portal, shadow job and sign-off, coordinator (check-in/out, family
// report, alerts), recruiter (apply + screening), bookkeeper (slips, payroll), marketer (posts).
// Agents are scripted: these tests check what code does with each answer, and that it fails closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handlePublic } from '../../backend/src/routes/public.js';
import { handleAdmin } from '../../backend/src/routes/admin.js';
import { decideApproval } from '../../backend/src/lib/approvals.js';
import { autoAssign, candidates } from '../../backend/src/lib/ops.js';
import { issuePortalToken, assistantByToken, staffAgent } from '../../backend/src/lib/staff.js';
import { STAFF_TASKS, runStaffTask, staffFallback, textProblems } from '../../backend/src/agent/staff.js';
import { MODULES, PRACTICAL, gradeQuiz, publicModule, handbookText } from '../../backend/src/training/curriculum.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { handleSlipImage } from '../../backend/src/lib/slips.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, OWNER, ME, pushesTo, textOf, rowFor, addAssistant } from './helpers/deps.mjs';

const SITE = 'https://wangjai.example';

/** Scripted staff agents: answers per "role/kind", in order. Missing → fail-closed fallback. */
function fakeStaff(script = {}) {
  const calls = [];
  return {
    calls,
    async staff(role, kind, input) {
      calls.push({ role, kind, input });
      const q = script[`${role}/${kind}`] || [];
      const v = q.length > 1 ? q.shift() : q[0];
      if (v instanceof Error) throw v;
      if (v === undefined) return staffFallback(role, kind, input);
      return typeof v === 'function' ? v(input) : v;
    },
  };
}

const call = (deps, method, path, { token, body } = {}) => handlePublic(new Request(SITE + path, {
  method,
  headers: { ...(body ? { 'Content-Type': 'application/json', Origin: SITE } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
}), deps);

async function trainee(deps, over = {}) {
  const a = await addAssistant(deps.repo, { nickname: 'ใหม่', training_status: 'training', ...over });
  const { token } = await issuePortalToken(deps.repo, a.id);
  return { a, token };
}
const rightAnswers = (m) => m.quiz.map((q) => q.answer);
const passGrade = (input) => ({ pass: true, criteria: input.rubric.map((c) => ({ criterion: c, ok: true, note: '' })), feedback: 'ดีมาก' });

// ---------- tasks and helpers ----------
test('staff tasks: every normaliser fails closed on garbage', () => {
  for (const [role, kinds] of Object.entries(STAFF_TASKS)) {
    for (const kind of Object.keys(kinds)) {
      const r = staffFallback(role, kind, { rubric: ['a', 'b'] });
      assert.equal(r.failed, true);
      if (kind === 'grade') { assert.equal(r.pass, false); assert.equal(r.criteria.length, 2); }
      if (kind === 'check') assert.equal(r.verdict, 'block');
      if (kind === 'ask' || kind === 'family_report') assert.equal(r.needs_owner, true);
      if (kind === 'slip') assert.equal(r.is_slip, false);
    }
  }
});

test('reviewer grade: pass only when the model says pass AND every rubric line is ok', async () => {
  const rubric = ['a', 'b', 'c'];
  const run = (raw) => runStaffTask(async () => JSON.stringify(raw), { brandTh: 'วางใจ' }, 'reviewer', 'grade', { rubric });
  assert.equal((await run({ pass: true, criteria: [{ ok: true }, { ok: true }, { ok: true }] })).pass, true);
  assert.equal((await run({ pass: true, criteria: [{ ok: true }, { ok: false }, { ok: true }] })).pass, false);
  assert.equal((await run({ pass: true, criteria: [{ ok: true }, { ok: true }] })).pass, false, 'missing criterion = not ok');
  assert.equal((await run({ pass: false, criteria: [{ ok: true }, { ok: true }, { ok: true }] })).pass, false);
});

test('recruiter screen: a missing score turns the recommendation into maybe', async () => {
  const r = await runStaffTask(async () => JSON.stringify({ scores: { reliability: 5, empathy: 5, safety: 9, availability: 5 }, recommendation: 'interview' }), { brandTh: 'x' }, 'recruiter', 'screen', {});
  assert.equal(r.scores.safety, null);
  assert.equal(r.recommendation, 'maybe');
});

test('textProblems: phones, ID numbers and cure claims are caught by code', () => {
  assert.deepEqual(textProblems('สวัสดีค่ะ วันนี้คุณแม่ไปตรวจตามนัด'), []);
  assert.ok(textProblems('โทร 081-234-5678 ได้เลย').length);
  assert.ok(textProblems('รับประกันผล หายขาดแน่นอน').length);
});

test('curriculum: 9 modules, 4 questions each, valid answers; public view has no answers; handbook has every module', () => {
  assert.equal(MODULES.length, 9);
  for (const m of MODULES) {
    assert.equal(m.quiz.length, 4, m.id);
    for (const q of m.quiz) { assert.equal(q.choices.length, 4); assert.ok(q.answer >= 0 && q.answer < 4); assert.ok(q.why); }
    const pub = JSON.stringify(publicModule(m));
    assert.ok(!pub.includes('"answer"') && !pub.includes('"why"') && !pub.includes('persona'), m.id);
    assert.ok(handbookText().includes(m.title));
  }
  const m = MODULES[0];
  assert.equal(gradeQuiz(m, rightAnswers(m)).passed, true);
  assert.equal(gradeQuiz(m, [...rightAnswers(m).slice(0, 3), (m.quiz[3].answer + 1) % 4]).passed, false);
  assert.equal(gradeQuiz(m, null).correct, 0);
});

test('staffAgent: no model or an error → fail-closed default', async () => {
  assert.equal((await staffAgent({}, 'reviewer', 'check', {})).verdict, 'block');
  assert.equal((await staffAgent({ agents: fakeStaff({ 'reviewer/check': [new Error('down')] }) }, 'reviewer', 'check', {})).verdict, 'block');
});

// ---------- portal auth ----------
test('portal: only the current, unexpired token of a non-left assistant works; it is stored hashed', async () => {
  const deps = await makeDeps();
  const { a, token } = await trainee(deps);
  const stored = await deps.repo.getAssistant(a.id);
  assert.ok(!JSON.stringify(stored).includes(token), 'raw token never stored');
  assert.equal((await call(deps, 'GET', '/api/staff/me', { token })).status, 200);
  assert.equal((await call(deps, 'GET', '/api/staff/me', { token: token.slice(0, -1) + 'x' })).status, 401);
  assert.equal((await call(deps, 'GET', '/api/staff/me')).status, 401);
  const { token: fresh } = await issuePortalToken(deps.repo, a.id);
  assert.equal((await call(deps, 'GET', '/api/staff/me', { token })).status, 401, 'old link revoked');
  await deps.repo.updateAssistant(a.id, { status: 'left' });
  assert.equal(await assistantByToken(deps.repo, fresh), null);
  await deps.repo.updateAssistant(a.id, { status: 'active', portal_token_expires: '2020-01-01T00:00:00.000Z' });
  assert.equal(await assistantByToken(deps.repo, fresh), null, 'expired');
});

test('portal: writes need same origin and JSON', async () => {
  const deps = await makeDeps();
  const { token } = await trainee(deps);
  const res = await handlePublic(new Request(SITE + '/api/staff/ask', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' }), deps);
  assert.equal(res.status, 403);
});

// ---------- training flow ----------
test('training: quizzes graded by code, scenarios by the reviewer, then owner approval → shadow job → senior sign-off → ready', async () => {
  const deps = await makeDeps();
  deps.agents = fakeStaff({ 'trainer/roleplay': [{ reply: 'ก็ได้จ้ะหนู', done: false }], 'reviewer/grade': [passGrade] });
  const { a, token } = await trainee(deps);

  // Wrong quiz: not passed, and the right choice is not revealed.
  const m0 = MODULES[0];
  let r = await (await call(deps, 'POST', `/api/staff/modules/${m0.id}/quiz`, { token, body: { answers: [0, 0, 0, 0] } })).json();
  assert.equal(r.passed, false);
  assert.ok(r.results.every((x) => x.ok || x.why === ''));
  assert.equal((await (await call(deps, 'POST', '/api/staff/submit', { token, body: {} })).json()).ok, false, 'cannot submit early');

  for (const m of MODULES) {
    r = await (await call(deps, 'POST', `/api/staff/modules/${m.id}/quiz`, { token, body: { answers: rightAnswers(m) } })).json();
    assert.equal(r.passed, true, m.id);
    if (!m.scenario) continue;
    assert.equal((await call(deps, 'POST', `/api/staff/modules/${m.id}/scenario/grade`, { token, body: {} })).status, 400, 'needs 2 answers first');
    for (const msg of ['สวัสดีค่ะคุณยาย', 'หนูเข้าใจค่ะ เดี๋ยวเราค่อย ๆ ไปกันนะคะ']) {
      r = await (await call(deps, 'POST', `/api/staff/modules/${m.id}/scenario`, { token, body: { message: msg } })).json();
      assert.equal(r.reply, 'ก็ได้จ้ะหนู');
    }
    r = await (await call(deps, 'POST', `/api/staff/modules/${m.id}/scenario/grade`, { token, body: {} })).json();
    assert.equal(r.pass, true);
  }
  const grade = deps.agents.calls.find((c) => c.kind === 'grade');
  assert.deepEqual(grade.input.rubric, MODULES.find((m) => m.scenario).scenario.rubric, 'graded against the fixed rubric');
  const me = await (await call(deps, 'GET', '/api/staff/me', { token })).json();
  assert.deepEqual(me.modules.filter((x) => !x.complete), []);
  assert.ok(me.can_submit);

  r = await (await call(deps, 'POST', '/api/staff/submit', { token, body: {} })).json();
  assert.equal(r.training_status, 'awaiting_approval');
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.equal(apr.type, 'training');
  assert.ok(JSON.stringify(pushesTo(deps, OWNER)).includes('ผู้ช่วยใหม่เทรนครบ'));

  // Not ready yet: never the lead on a job.
  const senior = await addAssistant(deps.repo, { nickname: 'พี่ฝน' });
  const date = addDays(bkkToday(), 3);
  let b = await deps.repo.createBooking(rowFor({ status: 'paid', date }));
  assert.deepEqual((await candidates(deps, b)).map((x) => x.id), [senior.id]);

  await decideApproval(deps, apr.id, { decision: 'approve', by: 'admin' });
  assert.equal((await deps.repo.getAssistant(a.id)).training_status, 'awaiting_shadow');
  b = await autoAssign(deps, b, await loadSettings(deps.repo, deps.brand));
  assert.equal(b.assistant_id, senior.id);
  assert.equal(b.shadow_assistant_id, a.id, 'goes along with the senior');
  const b2 = await autoAssign(deps, await deps.repo.createBooking(rowFor({ status: 'paid', date: addDays(date, 1) })), await loadSettings(deps.repo, deps.brand));
  assert.equal(b2.shadow_assistant_id ?? null, null, 'one shadow job at a time');

  // The trainee sees the job as shadow; the senior signs off after check-in.
  const tj = await (await call(deps, 'GET', '/api/staff/jobs', { token })).json();
  assert.equal(tj.jobs[0].role, 'shadow');
  const { token: st } = await issuePortalToken(deps.repo, senior.id);
  await deps.repo.updateBooking(b.id, { checkin_at: new Date().toISOString() });
  r = await (await call(deps, 'POST', `/api/staff/jobs/${b.id}/signoff`, { token: st, body: { items: PRACTICAL.map((_, i) => i !== 2), note: 'ขึ้นรถยังไม่คล่อง' } })).json();
  assert.equal(r.passed, false);
  assert.equal((await deps.repo.getAssistant(a.id)).training_status, 'awaiting_shadow');
  // A second shadow job, all items signed → ready.
  const b3 = await autoAssign(deps, await deps.repo.createBooking(rowFor({ status: 'paid', date: addDays(date, 2) })), await loadSettings(deps.repo, deps.brand));
  assert.equal(b3.shadow_assistant_id, a.id);
  await deps.repo.updateBooking(b3.id, { checkin_at: new Date().toISOString() });
  r = await (await call(deps, 'POST', `/api/staff/jobs/${b3.id}/signoff`, { token: st, body: { items: PRACTICAL.map(() => true) } })).json();
  assert.equal(r.passed, true);
  const done = await deps.repo.getAssistant(a.id);
  assert.equal(done.training_status, 'ready');
  assert.equal(done.trained_date, bkkToday());
});

test('training: owner sends the trainee back with a note', async () => {
  const deps = await makeDeps();
  const { a, token } = await trainee(deps, { training_status: 'awaiting_approval' });
  const apr = await deps.repo.createApproval({ type: 'training', assistant_id: a.id, reasons: [], summary: '', status: 'pending', created_at: new Date().toISOString() });
  await decideApproval(deps, apr.id, { decision: 'reject', by: 'admin', note: 'ทบทวนบทฉุกเฉิน' });
  const me = await (await call(deps, 'GET', '/api/staff/me', { token })).json();
  assert.equal(me.training_status, 'training');
  assert.equal(me.owner_note, 'ทบทวนบทฉุกเฉิน');
});

test('trainer ask: handbook answer checked by the reviewer; blocked or unknown goes to the owner; emergency line added by code', async () => {
  const deps = await makeDeps();
  const { token } = await trainee(deps);
  deps.agents = fakeStaff({ 'trainer/ask': [{ answer: 'อยู่ข้างที่อ่อนแรง', needs_owner: false, module: 'การพยุง' }], 'reviewer/check': [{ verdict: 'pass', reasons: [] }] });
  let r = await (await call(deps, 'POST', '/api/staff/ask', { token, body: { question: 'พยุงคุณยายอยู่ข้างไหน' } })).json();
  assert.equal(r.answer, 'อยู่ข้างที่อ่อนแรง');
  assert.equal(r.sent_to_owner, false);
  assert.ok(deps.agents.calls[0].input.handbook.includes(MODULES[0].title), 'answers only from the handbook');

  deps.agents = fakeStaff({ 'trainer/ask': [{ answer: 'ให้กินยาครึ่งเม็ด', needs_owner: false }], 'reviewer/check': [{ verdict: 'block', reasons: ['คำแนะนำเรื่องยา'] }] });
  r = await (await call(deps, 'POST', '/api/staff/ask', { token, body: { question: 'คุณยายลืมกินยา ทำไงดี' } })).json();
  assert.ok(!r.answer.includes('ครึ่งเม็ด'));
  assert.equal(r.sent_to_owner, true);
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('คุณยายลืมกินยา'));

  deps.agents = null;
  r = await (await call(deps, 'POST', '/api/staff/ask', { token, body: { question: 'คุณตาหมดสติ ทำยังไง' } })).json();
  assert.ok(r.answer.startsWith('ถ้าเกิดขึ้นตอนนี้: โทร 1669'));
  assert.equal(r.sent_to_owner, true, 'no model → owner');
});

// ---------- coordinator ----------
test('coordinator: confirm, check in, check out → owner summary (no money change) → checked family report to LINE', async () => {
  const deps = await makeDeps();
  const asst = await addAssistant(deps.repo);
  const { token } = await issuePortalToken(deps.repo, asst.id);
  const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: bkkToday(), assistant_id: asst.id, line_user_id: ME }));
  deps.agents = fakeStaff({ 'coordinator/family_report': [{ text: 'สวัสดีค่ะ วันนี้คุณแม่ตรวจเรียบร้อย หมอนัดอีก 3 เดือนค่ะ', needs_owner: false }], 'reviewer/check': [{ verdict: 'pass', reasons: [] }] });

  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/checkout`, { token, body: { note: 'x'.repeat(30), actual_end: '12:00', transport: 0 } })).status, 409, 'check in first');
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/confirm`, { token, body: {} })).status, 200);
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/checkin`, { token, body: {} })).status, 200);
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/checkout`, { token, body: { note: 'สั้น', actual_end: '12:00' } })).status, 400);
  const res = await call(deps, 'POST', `/api/staff/jobs/${b.id}/checkout`, { token, body: { note: 'หมอบอกว่าความดันดีขึ้น นัดอีก 3 เดือน คุณแม่อารมณ์ดี', actual_end: '12:40', transport: 180 } });
  assert.equal(res.status, 200);
  const u = await deps.repo.getBooking(b.id);
  assert.equal(u.status, 'paid', 'owner marks done');
  assert.equal(u.transport_cost, 0, 'reported transport is not applied automatically');
  assert.equal(u.transport_reported, 180);
  assert.equal(u.family_report_status, 'sent');
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('ค่าเดินทางที่ผู้ช่วยแจ้ง 180'));
  assert.ok(textOf(pushesTo(deps, ME).flatMap((p) => p.messages)).includes('หมอนัดอีก 3 เดือน'));
  const check = deps.agents.calls.find((c) => c.kind === 'check');
  assert.ok(JSON.stringify(check.input.facts).includes('ความดันดีขึ้น'), 'reviewer checks against the note');
  assert.ok(!JSON.stringify(check.input.facts).includes(b.booker_phone), 'no phone sent to the agents');
  // Idempotent: the catch-up job does not send it again.
  await runJob(deps, 'coordinate');
  assert.equal(pushesTo(deps, ME).length, 1);
});

test('coordinator: a blocked or unsafe report goes to the owner, never to the family', async () => {
  for (const script of [
    { 'coordinator/family_report': [{ text: 'คุณแม่ล้มที่ห้องน้ำค่ะ', needs_owner: true }] },
    { 'coordinator/family_report': [{ text: 'ปกติดีค่ะ', needs_owner: false }], 'reviewer/check': [{ verdict: 'block', reasons: ['ไม่ตรงบันทึก'] }] },
    { 'coordinator/family_report': [{ text: 'โทรหาหมอที่ 081-111-2222 ได้ค่ะ', needs_owner: false }], 'reviewer/check': [{ verdict: 'pass', reasons: [] }] },
    {},
  ]) {
    const deps = await makeDeps();
    deps.agents = fakeStaff(script);
    const asst = await addAssistant(deps.repo);
    const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: bkkToday(), assistant_id: asst.id, line_user_id: ME, checkin_at: new Date().toISOString(), checkout_at: new Date().toISOString(), checkout_note: 'บันทึก', actual_end: '12:00' }));
    const r = await runJob(deps, 'family-report', Date.now(), { bookingId: b.id });
    assert.equal(r.status, 'owner');
    assert.equal(pushesTo(deps, ME).length, 0);
    assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('ยังไม่ได้ส่ง'));
  }
});

test('coordinator: 20:00 unconfirmed alert and late check-in alert, once each', async () => {
  const deps = await makeDeps();
  const asst = await addAssistant(deps.repo);
  const today = bkkToday();
  await deps.repo.createBooking(rowFor({ status: 'paid', date: addDays(today, 1), assistant_id: asst.id }));
  await deps.repo.createBooking(rowFor({ status: 'paid', date: today, assistant_id: asst.id, pickup_time: '07:00' }));
  const at = (hm) => Date.parse(`${today}T${hm}:00+07:00`);
  let r = await runJob(deps, 'coordinate', at('07:10'));
  assert.equal(r.late.length, 0);
  r = await runJob(deps, 'coordinate', at('07:20'));
  assert.equal(r.late.length, 1);
  r = await runJob(deps, 'coordinate', at('20:05'));
  assert.equal(r.unconfirmed.length, 1);
  assert.equal(r.late.length, 0, 'not twice');
  r = await runJob(deps, 'coordinate', at('20:20'));
  assert.equal(r.unconfirmed.length, 0);
});

test("coordinator: can't go → unassigned, never re-assigned to the same person, owner told", async () => {
  const deps = await makeDeps();
  const a1 = await addAssistant(deps.repo, { nickname: 'หนึ่ง' });
  const a2 = await addAssistant(deps.repo, { nickname: 'สอง' });
  const { token } = await issuePortalToken(deps.repo, a1.id);
  const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: addDays(bkkToday(), 2), assistant_id: a1.id }));
  const r = await call(deps, 'POST', `/api/staff/jobs/${b.id}/cant-go`, { token, body: { reason: 'ป่วย' } });
  assert.equal(r.status, 200);
  const u = await deps.repo.getBooking(b.id);
  assert.equal(u.assistant_id, a2.id);
  assert.deepEqual(u.declined_by, [a1.id]);
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('ระบบจัด สอง แทนแล้ว'));
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/checkin`, { token, body: {} })).status, 404, 'no longer their job');
});

// ---------- recruiter ----------
const application = (over = {}) => ({
  nickname: 'แป้ง', full_name: 'แป้ง ทดสอบ', phone: '0891234567', line_id: 'pang', district: 'จตุจักร', weekdays: ['1', '3'], avail_from: '07:00', avail_to: '17:00',
  experience: 'ดูแลคุณยายที่บ้าน 3 ปี', why: 'ชอบดูแลผู้สูงอายุ', answers: ['ไม่ป้อนยาเอง จะถามญาติ', 'ให้นั่งพัก แจ้งพยาบาล โทรญาติ', 'แจ้งเจ้าของทันที'], consent: true, ...over,
});

test('recruiter: apply → screening without name/phone → owner card → hire creates a trainee with a portal link', async () => {
  const deps = await makeDeps();
  deps.agents = fakeStaff({ 'recruiter/screen': [{ scores: { reliability: 4, empathy: 5, safety: 5, availability: 3 }, strengths: ['รู้ขอบเขต'], concerns: [], interview_questions: [], recommendation: 'interview', summary: 'ดี' }] });
  assert.equal((await call(deps, 'POST', '/api/apply', { body: application({ consent: false }) })).status, 400);
  assert.equal((await call(deps, 'POST', '/api/apply', { body: application() })).status, 201);
  const [app] = await deps.repo.listRecords('application');
  assert.equal(app.status, 'screened');
  const sent = JSON.stringify(deps.agents.calls[0].input);
  for (const pii of ['แป้ง', '0891234567', 'pang']) assert.ok(!sent.includes(pii), `${pii} not sent to the recruiter`);
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.equal(apr.type, 'applicant');
  assert.ok(apr.reasons[0].includes('น่านัดสัมภาษณ์'));
  await decideApproval(deps, apr.id, { decision: 'approve', by: 'admin' });
  assert.equal((await deps.repo.getRecord('application', app.id)).status, 'interview');

  const admin = await adminCall(deps, 'POST', `/api/admin/applications/${app.id}/hire`);
  const body = await admin.json();
  assert.ok(body.link.startsWith(`${SITE}/staff/#k=`));
  const a = await assistantByToken(deps.repo, body.link.split('#k=')[1]);
  assert.equal(a.nickname, 'แป้ง');
  assert.equal(a.training_status, 'training');
});

test('recruiter: honeypot and a model outage are handled', async () => {
  const deps = await makeDeps();
  assert.equal((await call(deps, 'POST', '/api/apply', { body: application({ website: 'spam' }) })).status, 200);
  assert.equal((await deps.repo.listRecords('application')).length, 0);
  deps.agents = null;
  await call(deps, 'POST', '/api/apply', { body: application() });
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.ok(apr.reasons[0].includes('AI ไม่ได้ประเมิน'));
});

async function adminCall(deps, method, path, body) {
  const { hashPassword, makeSessionCookie } = await import('../../backend/src/lib/auth.js');
  const admin = { ADMIN_PASSWORD_HASH: await hashPassword('pw', 1000), SESSION_SECRET: 's'.repeat(40) };
  const cookie = (await makeSessionCookie(admin)).split(';')[0];
  const d = { ...deps, secrets: { ...deps.secrets, admin: async () => admin } };
  return handleAdmin(new Request(SITE + path, { method, headers: { Cookie: cookie, Origin: SITE, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : method === 'GET' ? undefined : '{}' }), d);
}

// ---------- bookkeeper ----------
test('bookkeeper slip: amount matches what the customer owes → owner card; approve → paid (never automatic)', async () => {
  const deps = await makeDeps();
  const b = await deps.repo.createBooking(rowFor({ status: 'confirmed', line_user_id: ME, date: addDays(bkkToday(), 4) }));
  deps.line.images['111'] = { bytes: 'aGVsbG8=', format: 'jpeg' };
  deps.readSlip = async () => ({ is_slip: true, amount: 1490, paid_at: '2026-12-05 10:00', receiver_name: 'วางใจ', receiver_account_tail: '5678', ref: 'R1' });
  const s = await loadSettings(deps.repo, deps.brand);
  const r = await handleSlipImage(deps, s, { userId: ME, messageId: '111' });
  assert.equal(r.path, 'slip');
  assert.equal((await deps.repo.getBooking(b.id)).status, 'confirmed', 'not paid until the owner confirms');
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.equal(apr.type, 'slip');
  assert.equal(apr.amount, 1490);
  await decideApproval(deps, apr.id, { decision: 'approve', by: 'admin' });
  const u = await deps.repo.getBooking(b.id);
  assert.equal(u.status, 'paid');
  assert.equal(u.received_service, 1490);
});

test('bookkeeper slip: wrong amount, wrong receiver, not a slip, or no reader → owner checks by hand', async () => {
  const deps = await makeDeps();
  await deps.repo.createBooking(rowFor({ status: 'confirmed', line_user_id: ME, date: addDays(bkkToday(), 4) }));
  deps.line.images['1'] = { bytes: 'aA==', format: 'png' };
  const s = await loadSettings(deps.repo, deps.brand);
  deps.readSlip = async () => ({ is_slip: true, amount: 1000, receiver_account_tail: '5678' });
  assert.equal((await handleSlipImage(deps, s, { userId: ME, messageId: '1' })).path, 'owner');
  deps.readSlip = async () => ({ is_slip: false });
  assert.equal((await handleSlipImage(deps, s, { userId: ME, messageId: '1' })).path, 'owner');
  delete deps.readSlip;
  assert.equal((await handleSlipImage(deps, s, { userId: ME, messageId: '1' })).path, 'owner');
  deps.readSlip = async () => ({ is_slip: true, amount: 1490, receiver_account_tail: '9999' });
  await handleSlipImage(deps, s, { userId: ME, messageId: '1' });
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.ok(apr.reasons.some((x) => x.includes('ไม่ตรงพร้อมเพย์ร้าน')));
  assert.equal((await deps.repo.listApprovals({})).filter((a) => a.type === 'slip').length, 1);
});

test('bookkeeper payroll: numbers come from code; a model text with other numbers is dropped', async () => {
  const deps = await makeDeps();
  const asst = await addAssistant(deps.repo, { nickname: 'ฝน' });
  const lastWeek = addDays(bkkToday(), -3);
  await deps.repo.createBooking(rowFor({ status: 'done', date: lastWeek, assistant_id: asst.id, received_service: 1490, transport_reported: 120, transport_cost: 0 }));
  deps.agents = fakeStaff({ 'bookkeeper/payroll': [{ text: 'สัปดาห์นี้ต้องจ่าย 9999 บาท' }] });
  const r = await runJob(deps, 'payroll');
  assert.equal(r.total, 750);
  assert.ok(r.flags >= 1, 'transport mismatch and missing check-in flagged');
  const text = textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages));
  assert.ok(text.includes('750') && !text.includes('9999'));
});

// ---------- marketer ----------
test('marketer: only drafts that pass code + reviewer reach the owner; nothing is posted', async () => {
  const deps = await makeDeps();
  deps.agents = fakeStaff({
    'marketer/posts': [{ posts: [{ channel: 'facebook', text: 'พาคุณพ่อคุณแม่ไปหาหมออย่างอุ่นใจ' }, { channel: 'instagram', text: 'รับประกันผล หายขาด!' }, { channel: 'line_voom', text: 'วันพ่อนี้' }], winback: 'คิดถึงค่ะ', notes: [] }],
    'reviewer/check': [{ verdict: 'pass', reasons: [] }, { verdict: 'block', reasons: ['เกินจริง'] }, { verdict: 'pass', reasons: [] }],
  });
  const r = await runJob(deps, 'marketing');
  assert.equal(r.held, 2, 'cure claim (code) + reviewer block');
  assert.equal(r.drafts, 2);
  const input = JSON.stringify(deps.agents.calls[0].input);
  assert.ok(!input.includes('สมชาย') && !input.includes('0812345678'));
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('ยังไม่ได้โพสต์'));
});

test('settings: agent toggles switch the jobs off', async () => {
  const deps = await makeDeps({ settings: { agents_marketer_enabled: false, agents_bookkeeper_enabled: false } });
  deps.agents = fakeStaff();
  assert.equal((await runJob(deps, 'marketing')).skipped, 'off');
  assert.equal((await runJob(deps, 'payroll')).skipped, 'off');
  assert.equal(deps.agents.calls.length, 0);
});
