// Market-opportunity analyst: anonymous counts only, code flags invented numbers, the reviewer checks,
// the owner turns a suggestion into a marketer brief. Off by default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analystInput, inputNumbers, unsupportedNumbers, checkReport, weekOf } from '../../backend/src/scheduler/analyst-jobs.js';
import { STAFF_TASKS, staffFallback } from '../../backend/src/agent/staff.js';
import { insights, runInsights, briefFromInsight } from '../../backend/src/routes/admin-other.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { loadSettings, AGENT_FLAGS, AGENT_ROLES } from '../../backend/src/lib/settings.js';
import { CHARACTERS } from '../../backend/src/lib/activity.js';
import { PAUSABLE } from '../../backend/src/scheduler/manager-jobs.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, OWNER, pushesTo, textOf, rowFor, addAssistant } from './helpers/deps.mjs';

function fakeStaff(script = {}) {
  const calls = [];
  return {
    calls,
    async staff(role, kind, input) {
      calls.push({ role, kind, input });
      const q = script[`${role}/${kind}`] || [];
      const v = q.length > 1 ? q.shift() : q[0];
      if (v === undefined) return staffFallback(role, kind, input);
      return typeof v === 'function' ? v(input) : v;
    },
  };
}

async function seed(deps) {
  const today = bkkToday();
  await deps.repo.createBooking(rowFor({ date: addDays(today, -3), status: 'done', heard_from: 'Facebook', line_user_id: 'U' + '5'.repeat(32), review_score: 5 }));
  await deps.repo.createBooking(rowFor({ date: addDays(today, -10), status: 'done', heard_from: 'Facebook', line_user_id: 'U' + '5'.repeat(32) }));
  await deps.repo.createBooking(rowFor({ date: addDays(today, -4), status: 'cancelled', cancelled_by: 'customer', cancel_hours_before: 5, heard_from: 'Google', booker_phone: '0823456789' }));
  await deps.repo.createBooking(rowFor({ date: addDays(today, 5), status: 'paid' }));
  await addAssistant(deps.repo, { nickname: 'เอ' });
}

const GOOD = (input) => ({
  opportunities: [
    { title: 'ลูกค้าจาก Facebook กลับมาซ้ำ', evidence: `Facebook ${input.lead_sources.Facebook} นัด`, segment: 'ลูกหลานที่ทำงาน', suggested_action: 'โพสต์เรื่องรายงานถึงครอบครัว', effort: 'S', expected_impact: 'จองซ้ำมากขึ้น', confidence: 'medium' },
    { title: 'ตลาดใหญ่มาก', evidence: 'คนไทยอยู่คนเดียว 4500000 คน', segment: 'คนอยู่ลำพัง', suggested_action: 'ยิงโฆษณา', effort: 'L', expected_impact: 'โต 37%', confidence: 'high' },
  ],
  risks: ['ข้อมูลยังน้อย'],
  experiments: [{ hypothesis: 'โพสต์รายงานครอบครัวเพิ่มการจอง', metric: 'จำนวนนัดจาก Facebook', duration: '2 สัปดาห์' }],
});

test('analyst is off by default, is in the cast, flags, roles and can be paused by the manager', async () => {
  const deps = await makeDeps();
  const s = await loadSettings(deps.repo, deps.brand);
  assert.equal(s.agents_analyst_enabled, false);
  assert.ok(AGENT_FLAGS.includes('agents_analyst_enabled') && AGENT_ROLES.includes('analyst'));
  assert.equal(CHARACTERS.find((c) => c.role === 'analyst').name, 'ดาว');
  assert.equal(PAUSABLE.analyst, 'agents_analyst_enabled');
  deps.agents = fakeStaff();
  assert.equal((await runJob(deps, 'analyst')).skipped, 'off');
  assert.equal(deps.agents.calls.length, 0);
  const r = await runInsights({ ...deps, request: new Request('https://x', { method: 'POST', body: '{}' }) });
  assert.equal(r.status, 409);
});

test('analyst input: counts only, no names, phones, LINE ids, addresses or health notes', async () => {
  const deps = await makeDeps();
  await seed(deps);
  const s = await loadSettings(deps.repo, deps.brand);
  const input = await analystInput(deps, s, Date.now());
  const j = JSON.stringify(input);
  for (const pii of ['สมชาย', 'สมศรี', '0812345678', '0823456789', '0899999999', 'U5555', '12 ซอย 1', 'ความดัน', 'รพ.กล้วยน้ำไท', 'ไม้เท้า']) assert.ok(!j.includes(pii), `leaked ${pii}`);
  assert.equal(input.lead_sources.Facebook, 2);
  assert.equal(input.funnel.cancelled, 1);
  assert.equal(input.cancellations.under_24h_before_pickup, 1);
  assert.equal(input.repeat.came_back, 1);
  assert.equal(input.upcoming_next_30_days, 1);
  assert.equal(input.staff.active_assistants, 1);
  assert.equal(weekOf('2026-12-06'), '2026-11-30'); // Sunday → Monday of that week
});

test('number check: numbers not in the input are flagged', () => {
  const input = { a: 12, b: { c: 4.5 }, d: '2026-11-30' };
  const allowed = inputNumbers(input);
  assert.deepEqual(unsupportedNumbers('มี 12 นัด เฉลี่ย 4.5 ตั้งแต่ 2026-11-30 อีก 3 ข้อ', allowed), []);
  assert.deepEqual(unsupportedNumbers('โต 1,200 คน หรือ 37%', allowed), ['1200', '37']);
  const r = checkReport(STAFF_TASKS.analyst.report.normalize(JSON.stringify({ opportunities: [{ title: 'x', evidence: '12 นัด', suggested_action: 'y' }, { title: 'z', evidence: '99 นัด', suggested_action: 'y' }] })), input);
  assert.deepEqual(r.opportunities.map((o) => o.flagged), [false, true]);
});

test('report normaliser fails closed and cleans fields', () => {
  assert.deepEqual(staffFallback('analyst', 'report', {}).opportunities, []);
  const r = STAFF_TASKS.analyst.report.normalize(JSON.stringify({ opportunities: [{ title: 'a', evidence: 'b', suggested_action: 'c', effort: 'XL', confidence: 'sure' }, { title: 'no evidence' }] }));
  assert.equal(r.opportunities.length, 1);
  assert.equal(r.opportunities[0].effort, 'M');
  assert.equal(r.opportunities[0].confidence, 'low');
});

test('weekly report: saved with flags, reviewed, owner told; brief goes to the marketer', async () => {
  const deps = await makeDeps({ settings: { agents_analyst_enabled: true } });
  await seed(deps);
  deps.agents = fakeStaff({
    'analyst/report': [GOOD],
    'reviewer/check': [{ verdict: 'pass', reasons: [] }],
    'marketer/posts': [{ posts: [{ channel: 'facebook', text: 'รายงานถึงครอบครัวทุกครั้ง อุ่นใจแม้อยู่ไกล' }], winback: '', notes: [] }],
  });
  const r = await runJob(deps, 'analyst');
  assert.equal(r.opportunities, 2);
  assert.equal(r.flagged, 1, 'invented market numbers are flagged');
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('รายงานโอกาสตลาด'));

  const list = await (await insights(deps)).json();
  assert.equal(list.reports.length, 1);
  const rep = list.reports[0];
  assert.deepEqual(rep.opportunities.map((o) => o.flagged), [false, true]);

  const post = (index) => briefFromInsight({ ...deps, params: { ins: rep.id }, request: new Request('https://x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index }) }) });
  assert.equal((await post(1)).status, 409, 'flagged suggestion cannot become a brief');
  assert.equal((await post(0)).status, 200);
  const m = deps.agents.calls.find((c) => c.role === 'marketer');
  assert.equal(m.input.brief.title, 'ลูกค้าจาก Facebook กลับมาซ้ำ');
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('ตามโจทย์'));
  const after = await (await insights(deps)).json();
  assert.ok(after.reports[0].opportunities[0].brief_sent_at);
});
