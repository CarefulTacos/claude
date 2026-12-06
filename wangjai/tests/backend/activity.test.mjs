// Activity log for the AI team office page: every agent call and every chat turn becomes one code-made line
// (reference codes only, no names or phones); the team API shows the cast, who is busy, and the owner's names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { instrumentAgents } from '../../backend/src/lib/agent-health.js';
import { listActivity, refOf, markBusy, CHARACTERS, conciergeOutcome } from '../../backend/src/lib/activity.js';
import { handleText } from '../../backend/src/agent/agent.js';
import { team } from '../../backend/src/routes/admin-other.js';
import { validateSettings, loadSettings, saveSettings } from '../../backend/src/lib/settings.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { bkkToday } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME } from './helpers/deps.mjs';

const teamOf = async (deps, q = '') => (await team({ ...deps, url: new URL('https://x/api/admin/team' + q) })).json();

test('refOf keeps only reference codes', () => {
  assert.equal(refOf([{ code: 'WJ-0123', booker_name: 'สมชาย', phone: '0812345678' }]), 'WJ-0123');
  assert.equal(refOf([{ id: 'APP-MX12AB34' }]), 'APP-MX12AB34');
  assert.equal(refOf([{ name: 'สมศรี', phone: '0812345678' }]), '');
});

test('agent calls and chat turns are logged with outcome, ref and timing; no names', async () => {
  const deps = await makeDeps({ responses: [{ text: 'สวัสดีค่ะ' }] });
  const a = instrumentAgents({ async review() { return { verdict: 'hold' }; }, async staff() { throw new Error('down'); } }, deps.repo);
  await a.review('action', { booking: { code: 'WJ-0042', booker_name: 'สมชาย ใจดี' } });
  await assert.rejects(a.staff('coordinator', 'family_report', { code: 'WJ-0042' }));
  await handleText(deps, { userId: ME, text: 'สวัสดีค่ะ' });
  const rows = await listActivity(deps.repo, bkkToday());
  const by = (role) => rows.find((x) => x.role === role);
  assert.equal(by('reviewer').outcome, 'held');
  assert.equal(by('reviewer').ref, 'WJ-0042');
  assert.equal(by('coordinator').outcome, 'error');
  assert.equal(by('concierge').kind, 'chat');
  assert.match(by('concierge').ref, /^C[0-9a-f]{8}$/);
  assert.ok(!JSON.stringify(rows).includes('สมชาย'), 'no names in the log');
});

test('team API: cast with busy/idle/paused state and owner names; date range checked', async () => {
  const deps = await makeDeps();
  await markBusy(deps.repo, 'recruiter', 'screen', 'APP-ABCDEF12');
  const s = await loadSettings(deps.repo, deps.brand);
  await saveSettings(deps.repo, { ...s, agents_marketer_enabled: false, agents_paused: { agents_marketer_enabled: { at: new Date().toISOString(), reason: 'ล่ม 5/5' } }, agent_names: { concierge: 'น้องใจ' } }, deps.brand);
  const d = await teamOf(deps);
  assert.equal(d.characters.length, CHARACTERS.length);
  const c = Object.fromEntries(d.characters.map((x) => [x.role, x]));
  assert.equal(c.recruiter.now.state, 'busy');
  assert.equal(c.recruiter.now.label, 'อ่านใบสมัคร');
  assert.equal(c.marketer.paused.reason, 'ล่ม 5/5');
  assert.equal(c.concierge.name, 'น้องใจ');
  assert.equal(c.reviewer.name, 'ภูมิ');
  assert.equal(new Set(d.characters.map((x) => x.name)).size, CHARACTERS.length, 'every character has its own name');
  const bad = await team({ ...deps, url: new URL('https://x/api/admin/team?date=2020-01-01') });
  assert.equal(bad.statusCode || bad.status, 400);
});

test('agent_names validated: known roles only, max 20 chars, no markup', () => {
  const { value, errors } = validateSettings({ agent_names: { concierge: ' <b>ใจ</b> ', hacker: 'x' } }, {});
  assert.deepEqual(errors, {});
  assert.deepEqual(value.agent_names, { concierge: 'bใจ/b' });
  assert.ok(validateSettings({ agent_names: { manager: 'ก'.repeat(21) } }, {}).errors.agent_names);
});

test('manager rounds are logged (check, pause)', async () => {
  const deps = await makeDeps();
  await runJob(deps, 'manager-check');
  const rows = await listActivity(deps.repo, bkkToday());
  assert.ok(rows.some((x) => x.role === 'manager' && x.kind === 'check' && x.note.includes('ทุกคนปกติ')));
  assert.equal(conciergeOutcome('reply_blocked').outcome, 'blocked');
});
