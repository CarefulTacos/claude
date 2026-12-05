// Manager agent: counts every agent call and job run, pauses a clearly broken agent (never the reviewer),
// waits 24 h after the owner turns it back on, alerts once a day, and writes a checked morning report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { instrumentAgents, agentStats, countMetric } from '../../backend/src/lib/agent-health.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { staffFallback } from '../../backend/src/agent/staff.js';
import { makeDeps, OWNER, pushesTo, textOf } from './helpers/deps.mjs';

const ownerText = (deps) => textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages));
async function fail(deps, role, kind, n) { for (let i = 0; i < n; i++) await countMetric(deps.repo, `${role}.${kind}.failed`); }

test('instrumentAgents counts outcomes per role and kind, and still throws', async () => {
  const deps = await makeDeps();
  const raw = {
    async review(kind) { return kind === 'action' ? { verdict: 'hold' } : { verdict: 'pass' }; },
    async brief() { throw new Error('down'); },
    async staff(role, kind) { return kind === 'check' ? { verdict: 'block' } : staffFallback(role, kind, {}); },
  };
  const a = instrumentAgents(raw, deps.repo);
  await a.review('action', {}); await a.review('reply', {});
  await assert.rejects(a.brief({}));
  await a.staff('reviewer', 'check', {}); await a.staff('recruiter', 'screen', {});
  const s = await agentStats(deps.repo, Date.now());
  assert.equal(s['reviewer.action'].held, 1);
  assert.equal(s['reviewer.reply'].ok, 1);
  assert.equal(s['owner_brief.brief'].error, 1);
  assert.equal(s['reviewer.check'].blocked, 1);
  assert.equal(s['recruiter.screen'].failed, 1);
  assert.equal(instrumentAgents(a, deps.repo), a, 'not wrapped twice');
});

test('manager-check: broken agent paused and owner told; reviewer never paused but alerted once', async () => {
  const deps = await makeDeps();
  await fail(deps, 'recruiter', 'screen', 5);
  await fail(deps, 'reviewer', 'reply', 6);
  let r = await runJob(deps, 'manager-check');
  assert.deepEqual(r.paused, ['recruiter']);
  const s = await loadSettings(deps.repo, deps.brand);
  assert.equal(s.agents_recruiter_enabled, false);
  assert.ok(s.agents_paused.agents_recruiter_enabled.reason.includes('5/5'));
  assert.equal(s.agents_reviewer_enabled, true, 'the safety check is never switched off');
  const text = ownerText(deps);
  assert.ok(text.includes('พักผู้คัดกรองผู้สมัครแล้ว') && text.includes('🚨 ผู้ตรวจ'));
  r = await runJob(deps, 'manager-check');
  assert.equal(r.alerts.length, 0, 'no repeat alerts the same day');
});

test('manager-check: few calls or mostly ok → nothing happens', async () => {
  const deps = await makeDeps();
  await fail(deps, 'marketer', 'posts', 4);
  for (let i = 0; i < 10; i++) await countMetric(deps.repo, 'coordinator.family_report.ok');
  await fail(deps, 'coordinator', 'family_report', 3);
  const r = await runJob(deps, 'manager-check');
  assert.deepEqual(r.paused, []);
  assert.equal(pushesTo(deps, OWNER).length, 0);
});

test('manager-check: coordinator reports keep failing review → paused; owner re-enables → not paused again for 24 h', async () => {
  const deps = await makeDeps();
  for (let i = 0; i < 4; i++) { await countMetric(deps.repo, 'coordinator.family_report.ok'); await countMetric(deps.repo, 'coordinator.family_report.rejected'); }
  assert.deepEqual((await runJob(deps, 'manager-check')).paused, ['coordinator']);
  // Owner turns it back on in the admin settings (putSettings marks cleared_at).
  const { putSettings } = await import('../../backend/src/routes/admin-other.js');
  const req = new Request('https://x/api/admin/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agents_coordinator_enabled: true }) });
  assert.equal((await putSettings({ ...deps, request: req })).status, 200);
  const s = await loadSettings(deps.repo, deps.brand);
  assert.equal(s.agents_coordinator_enabled, true);
  assert.ok(s.agents_paused.agents_coordinator_enabled.cleared_at);
  assert.deepEqual((await runJob(deps, 'manager-check')).paused, []);
});

test('job runs are counted; failing jobs alert the owner', async () => {
  const deps = await makeDeps();
  const { JOBS } = await import('../../backend/src/scheduler/jobs.js');
  JOBS['test-boom'] = async () => { throw new Error('boom'); };
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(runJob(deps, 'test-boom'));
    assert.equal((await deps.repo.getRecord('jobrun', 'test-boom')).last_error, 'boom');
    await countMetric(deps.repo, 'job.digest.error', Date.now(), 2);
    const r = await runJob(deps, 'manager-check');
    assert.ok(r.alerts.some((a) => a.includes('digest')));
  } finally { delete JOBS['test-boom']; }
});

test('manager report: model text kept only if its numbers match the facts; otherwise the code text', async () => {
  const y = Date.now() - 24 * 3600e3;
  for (const [text, usedAi] of [['เมื่อวานผู้คัดกรองผู้สมัครล่ม 2 ครั้ง ควรตรวจ', true], ['ล่ม 97 ครั้ง', false]]) {
    const deps = await makeDeps();
    await fail(deps, 'recruiter', 'screen', 0);
    await countMetric(deps.repo, 'recruiter.screen.failed', y, 2);
    deps.agents = { async staff(role, kind) { return role === 'manager' ? { text } : staffFallback(role, kind, {}); } };
    const r = await runJob(deps, 'manager');
    assert.equal(r.used_ai, usedAi);
    assert.ok(ownerText(deps).includes(usedAi ? text : 'ผู้คัดกรองผู้สมัคร: 2 ครั้ง ล่ม 2'));
  }
});

test('manager switched off → no checks, no report', async () => {
  const deps = await makeDeps({ settings: { agents_manager_enabled: false } });
  await fail(deps, 'recruiter', 'screen', 9);
  assert.equal((await runJob(deps, 'manager-check')).skipped, 'off');
  assert.equal((await runJob(deps, 'manager')).skipped, 'off');
});
