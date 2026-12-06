// Assistant tiers (eligibility, pricing, assignment, owner approval, incidents) and live location tracking
// (phases, location auth, retention, the family link).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handlePublic } from '../../backend/src/routes/public.js';
import { handleAdmin } from '../../backend/src/routes/admin.js';
import { decideApproval } from '../../backend/src/lib/approvals.js';
import { autoAssign, candidates } from '../../backend/src/lib/ops.js';
import { issuePortalToken } from '../../backend/src/lib/staff.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { LOCATION_TTL_DAYS, locType, canMoveTo, validPoint, bookingByTrackToken, familyView, MIN_POINT_GAP_MS } from '../../backend/src/lib/tracking.js';
import { TIERS, tierChecks, eligibleTier, tierStats, MENTOR_BONUS } from '../../web/src/shared/tiers.js';
import { snapshotRates, computeMoney, estimate, DEFAULT_SETTINGS } from '../../web/src/shared/pricing.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, OWNER, ME, pushesTo, textOf, rowFor, addAssistant } from './helpers/deps.mjs';
import { staffFallback } from '../../backend/src/agent/staff.js';

const SITE = 'https://wangjai.example';
const call = (deps, method, path, { token, body, auth } = {}) => handlePublic(new Request(SITE + path, {
  method,
  headers: { ...(body ? { 'Content-Type': 'application/json', Origin: SITE } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(auth ? { Authorization: auth } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
}), deps);
async function adminCall(deps, method, path, body) {
  const { hashPassword, makeSessionCookie } = await import('../../backend/src/lib/auth.js');
  const admin = { ADMIN_PASSWORD_HASH: await hashPassword('pw', 1000), SESSION_SECRET: 's'.repeat(40) };
  const cookie = (await makeSessionCookie(admin)).split(';')[0];
  const d = { ...deps, secrets: { ...deps.secrets, admin: async () => admin } };
  return handleAdmin(new Request(SITE + path, { method, headers: { Cookie: cookie, Origin: SITE, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : method === 'GET' ? undefined : '{}' }), d);
}
const DAY = 86400e3;
const ymdAgo = (days) => new Date(Date.now() - days * DAY + 7 * 3600e3).toISOString().slice(0, 10);
const doneJobs = async (repo, aid, n, score) => { for (let i = 0; i < n; i++) await repo.createBooking(rowFor({ status: 'done', date: addDays(bkkToday(), -10 - (i % 60)), assistant_id: aid, review_score: score })); };

// ---------- rules ----------
test('tiers: numbers in brand.config.json match the code', () => {
  const b = JSON.parse(readFileSync(new URL('../../brand.config.json', import.meta.url), 'utf8'));
  for (const k of ['common', 'experienced', 'senior']) {
    assert.equal(b.tiers[k].customer_pct, TIERS[k].customer_pct, k);
    assert.equal(b.tiers[k].pay_pct, TIERS[k].pay_pct, k);
  }
  assert.equal(b.tiers.mentor_bonus, MENTOR_BONUS);
});

test('tiers: experienced needs 30 jobs, rating 4.6, 90 clean days and a refresher', () => {
  const a = { refresher_date: ymdAgo(10) };
  const ok = { jobs: 30, rating: 4.6, ratings: 20, last_incident_at: null };
  assert.equal(tierChecks('experienced', ok, a).ok, true);
  assert.equal(tierChecks('experienced', { ...ok, jobs: 29 }).ok, false);
  assert.equal(tierChecks('experienced', { ...ok, rating: 4.59 }, a).ok, false);
  assert.equal(tierChecks('experienced', { ...ok, rating: null }, a).ok, false, 'no reviews = not proven');
  assert.equal(tierChecks('experienced', { ...ok, last_incident_at: new Date(Date.now() - 30 * DAY).toISOString() }, a).ok, false);
  assert.equal(tierChecks('experienced', { ...ok, last_incident_at: new Date(Date.now() - 91 * DAY).toISOString() }, a).ok, true);
  assert.equal(tierChecks('experienced', ok, {}).ok, false, 'refresher required');
  assert.equal(tierChecks('experienced', ok, { refresher_date: ymdAgo(400) }).ok, false, 'refresher older than a year');
});

test('tiers: senior also needs 12 months and a verified, unexpired certificate', () => {
  const stats = { jobs: 120, rating: 4.85, ratings: 90, last_incident_at: null };
  const a = { refresher_date: ymdAgo(5), activated_at: ymdAgo(400), cert_verified: 1, cert_expiry: addDays(bkkToday(), 100) };
  assert.equal(eligibleTier(stats, a), 'senior');
  assert.equal(eligibleTier(stats, { ...a, cert_verified: 0 }), 'experienced');
  assert.equal(eligibleTier(stats, { ...a, cert_expiry: ymdAgo(1) }), 'experienced', 'expired certificate');
  assert.equal(eligibleTier(stats, { ...a, activated_at: ymdAgo(200) }), 'experienced', 'under 12 months');
  assert.equal(eligibleTier({ ...stats, rating: 4.7 }, a), 'experienced');
  assert.equal(eligibleTier({ ...stats, jobs: 10 }, a), 'common');
});

test('tier stats count only done lead jobs and confirmed incidents of that assistant', () => {
  const s = tierStats(1, [
    { assistant_id: 1, status: 'done', review_score: 5 }, { assistant_id: 1, status: 'done', review_score: 4 }, { assistant_id: 1, status: 'done', review_score: null },
    { assistant_id: 1, status: 'paid', review_score: 1 }, { assistant_id: 2, status: 'done', review_score: 1 }, { shadow_assistant_id: 1, status: 'done', review_score: 1 },
  ], [{ assistant_id: 1, confirmed: true, at: '2026-01-01T00:00:00Z' }, { assistant_id: 2, confirmed: true, at: '2026-06-01T00:00:00Z' }]);
  assert.deepEqual(s, { jobs: 3, ratings: 2, rating: 4.5, last_incident_at: '2026-01-01T00:00:00Z' });
});

// ---------- money ----------
test('pricing: the family pays the requested tier premium, the assistant earns their own tier uplift', () => {
  const r = snapshotRates(DEFAULT_SETTINGS, 'half', 'senior');
  assert.equal(r.tier_requested, 'senior');
  assert.equal(r.tier_pct, 20);
  const m = computeMoney({ ...r, assistant_pay_pct: 30 });
  assert.equal(m.service, 1788);          // 1490 × 1.20
  assert.equal(m.base_pay, 975);          // 750 × 1.30
  const two = computeMoney({ ...snapshotRates(DEFAULT_SETTINGS, 'half', 'experienced'), second_person: 1, assistant_pay_pct: 15 });
  assert.equal(two.service, Math.round(1490 * 1.3 * 1.1));
  assert.equal(two.base_pay, Math.round(750 * 1.3 * 1.15));
  assert.equal(computeMoney({ ...snapshotRates(DEFAULT_SETTINGS, 'half'), mentor_bonus: MENTOR_BONUS }).base_pay, 950, 'mentor bonus on top');
  assert.equal(estimate(DEFAULT_SETTINGS, 'full', { tier: 'experienced' }).total, Math.round(2690 * 1.1));
  assert.equal(estimate(DEFAULT_SETTINGS, 'full', { tier: 'nonsense' }).total, 2690);
  // Old bookings without tier fields keep their prices.
  assert.equal(computeMoney({ package_price: 1490, package_pay: 750 }).service, 1490);
});

test('public config lists the tiers with their premium', async () => {
  const deps = await makeDeps();
  const cfg = await (await call(deps, 'GET', '/api/config')).json();
  assert.deepEqual(cfg.tiers.map((t) => [t.key, t.customer_pct]), [['common', 0], ['experienced', 10], ['senior', 20]]);
});

// ---------- assignment ----------
test('assignment only offers assistants of the requested tier or higher, and pay follows their tier', async () => {
  const deps = await makeDeps();
  const s = await loadSettings(deps.repo, deps.brand);
  const common = await addAssistant(deps.repo, { nickname: 'ทั่วไป' });
  const senior = await addAssistant(deps.repo, { nickname: 'อาวุโส', tier: 'senior' });
  const b = await deps.repo.createBooking(rowFor({ status: 'confirmed', date: addDays(bkkToday(), 5), tier_requested: 'experienced', tier_pct: 10 }));
  assert.deepEqual((await candidates(deps, b)).map((a) => a.nickname), ['อาวุโส']);
  const u = await autoAssign(deps, b, s);
  assert.equal(u.assistant_id, senior.id);
  assert.equal(u.assistant_pay_pct, 30);
  const plain = await deps.repo.createBooking(rowFor({ status: 'confirmed', date: addDays(bkkToday(), 6) }));
  assert.equal((await candidates(deps, plain)).length, 2, 'no tier asked: everyone');
  void common;
  // Nobody of that tier: the owner is told which tier is missing.
  const none = await deps.repo.createBooking(rowFor({ status: 'confirmed', date: addDays(bkkToday(), 5), tier_requested: 'senior', tier_pct: 20 }));
  const r = await autoAssign(deps, none, s);
  assert.equal(r.assistant_id ?? null, null);
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('ผู้ช่วยอาวุโสขึ้นไป'));
});

test('admin manual assignment copies the pay uplift and warns when below the requested tier', async () => {
  const deps = await makeDeps();
  const exp = await addAssistant(deps.repo, { nickname: 'ชำนาญ', tier: 'experienced' });
  const b = await deps.repo.createBooking(rowFor({ status: 'confirmed', date: addDays(bkkToday(), 5), tier_requested: 'senior', tier_pct: 20 }));
  assert.equal((await adminCall(deps, 'PATCH', `/api/admin/bookings/${b.id}`, { assistant_id: exp.id })).status, 200);
  assert.equal((await deps.repo.getBooking(b.id)).assistant_pay_pct, 15);
  const g = await (await adminCall(deps, 'GET', `/api/admin/bookings/${b.id}`)).json();
  assert.ok(g.warnings.some((w) => w.includes('ผู้ช่วยอาวุโส')));
  assert.equal(g.tracking.tier_requested, 'senior');
});

// ---------- nightly review + owner ----------
test('nightly tier review asks the owner once; approve promotes one step with history; reject waits 30 days', async () => {
  const deps = await makeDeps();
  const a = await addAssistant(deps.repo, { nickname: 'ดาว', refresher_date: ymdAgo(20) });
  await doneJobs(deps.repo, a.id, 30, 5);
  const r = await runJob(deps, 'tiers');
  assert.deepEqual(r.asked, [{ id: a.id, to: 'experienced' }]);
  assert.deepEqual((await runJob(deps, 'tiers')).asked, [], 'one open request');
  const [apr] = (await deps.repo.listApprovals({ status: 'pending' })).filter((x) => x.type === 'tier');
  await decideApproval(deps, apr.id, { decision: 'approve', by: 'admin' });
  const u = await deps.repo.getAssistant(a.id);
  assert.equal(u.tier, 'experienced');
  const t = await (await adminCall(deps, 'GET', `/api/admin/assistants/${a.id}/tier`)).json();
  assert.equal(t.history[0].to, 'experienced');
  assert.equal(t.progress.next.tier, 'senior');

  const b2 = await addAssistant(deps.repo, { nickname: 'ฟ้า', refresher_date: ymdAgo(20) });
  await doneJobs(deps.repo, b2.id, 31, 5);
  await runJob(deps, 'tiers');
  const apr2 = (await deps.repo.listApprovals({ status: 'pending' })).find((x) => x.type === 'tier' && x.assistant_id === b2.id);
  await decideApproval(deps, apr2.id, { decision: 'reject', by: 'admin' });
  assert.equal((await deps.repo.getAssistant(b2.id)).tier ?? 'common', 'common');
  assert.deepEqual((await runJob(deps, 'tiers')).asked, [], 'not asked again soon');
});

test('a confirmed safety incident drops one tier at once and flags a review; owner demotes with a reason', async () => {
  const deps = await makeDeps();
  const a = await addAssistant(deps.repo, { nickname: 'เมย์', tier: 'senior' });
  assert.equal((await adminCall(deps, 'POST', `/api/admin/assistants/${a.id}/incident`, { note: '' })).status, 400);
  assert.equal((await adminCall(deps, 'POST', `/api/admin/assistants/${a.id}/incident`, { note: 'ปล่อยให้ลูกค้าเดินคนเดียวแล้วเกือบล้ม' })).status, 200);
  let u = await deps.repo.getAssistant(a.id);
  assert.equal(u.tier, 'experienced');
  assert.equal(u.tier_review_pending, 1);
  assert.ok(textOf(pushesTo(deps, OWNER).flatMap((p) => p.messages)).includes('เหตุด้านความปลอดภัย'));
  assert.deepEqual((await runJob(deps, 'tiers')).asked, [], 'no promotion while under review');
  assert.equal((await adminCall(deps, 'POST', `/api/admin/assistants/${a.id}/tier`, { tier: 'common' })).status, 400, 'reason required');
  assert.equal((await adminCall(deps, 'POST', `/api/admin/assistants/${a.id}/tier`, { tier: 'common', reason: 'ต้องเทรนใหม่' })).status, 200);
  u = await deps.repo.getAssistant(a.id);
  assert.equal(u.tier, 'common');
  assert.equal(u.tier_review_pending, 0);
  const list = await (await adminCall(deps, 'GET', '/api/admin/assistants')).json();
  assert.equal(list.assistants.find((x) => x.id === a.id).tier_label, 'ผู้ช่วย');
});

test('a senior earns the mentor bonus when signing off a trainee; seniors lead shadow jobs once the team has one', async () => {
  const deps = await makeDeps();
  const s = await loadSettings(deps.repo, deps.brand);
  const senior = await addAssistant(deps.repo, { nickname: 'พี่ใหญ่', tier: 'senior' });
  const common = await addAssistant(deps.repo, { nickname: 'กลาง' });
  const t = await addAssistant(deps.repo, { nickname: 'ใหม่', training_status: 'awaiting_shadow' });
  const notSenior = await deps.repo.createBooking(rowFor({ status: 'confirmed', date: addDays(bkkToday(), 4), assistant_id: common.id }));
  assert.equal((await autoAssign(deps, notSenior, s)).shadow_assistant_id ?? null, null, 'common lead: no trainee');
  const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: bkkToday(), assistant_id: senior.id }));
  const u = await autoAssign(deps, b, s);
  assert.equal(u.shadow_assistant_id, t.id);
  await deps.repo.updateBooking(b.id, { checkin_at: new Date().toISOString() });
  const { token } = await issuePortalToken(deps.repo, senior.id);
  const { PRACTICAL } = await import('../../backend/src/training/curriculum.js');
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/signoff`, { token, body: { items: PRACTICAL.map(() => true) } })).status, 200);
  const done = await deps.repo.getBooking(b.id);
  assert.equal(done.mentor_bonus, MENTOR_BONUS);
  assert.equal(computeMoney(done).base_pay, done.package_pay + MENTOR_BONUS);
});

test('portal /me shows the tier and progress to the next one', async () => {
  const deps = await makeDeps();
  const a = await addAssistant(deps.repo, { nickname: 'ดาว' });
  await doneJobs(deps.repo, a.id, 12, 5);
  const { token } = await issuePortalToken(deps.repo, a.id);
  const me = await (await call(deps, 'GET', '/api/staff/me', { token })).json();
  assert.equal(me.tier.tier, 'common');
  assert.equal(me.tier.next.tier, 'experienced');
  assert.equal(me.tier.next.checks.find((c) => c.key === 'jobs').have, 12);
});

// ---------- location ----------
test('phases move forward only; points are accepted only from the lead, on the day, during an active phase', async () => {
  assert.equal(canMoveTo(null, 'on_the_way'), true);
  assert.equal(canMoveTo('in_service', 'on_the_way'), false);
  assert.equal(canMoveTo('returning', 'done'), false, 'done only via check-out');
  assert.equal(canMoveTo(null, 'returning'), true, 'may skip ahead (e.g. forgot to press)');
  assert.equal(validPoint({ lat: 13.7563, lng: 100.5018, accuracy: 12 }).lat, 13.7563);
  assert.equal(validPoint({ lat: 91, lng: 0 }), null);
  assert.equal(validPoint({ lat: 0, lng: 0 }), null);
  assert.equal(validPoint({ lat: 'x', lng: 1 }), null);

  const deps = await makeDeps();
  const lead = await addAssistant(deps.repo, { nickname: 'ฝน' });
  const other = await addAssistant(deps.repo, { nickname: 'ฟ้า' });
  const { token } = await issuePortalToken(deps.repo, lead.id);
  const { token: otherToken } = await issuePortalToken(deps.repo, other.id);
  const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: bkkToday(), assistant_id: lead.id, line_user_id: ME }));
  const later = await deps.repo.createBooking(rowFor({ status: 'paid', date: addDays(bkkToday(), 3), assistant_id: lead.id }));
  const pt = { lat: 13.7563, lng: 100.5018, accuracy: 15 };

  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/location`, { token, body: pt })).status, 409, 'no phase yet');
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${later.id}/phase`, { token, body: { phase: 'on_the_way' } })).status, 409, 'not the day');
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/phase`, { token: otherToken, body: { phase: 'on_the_way' } })).status, 404, 'not their job');
  const r = await call(deps, 'POST', `/api/staff/jobs/${b.id}/phase`, { token, body: { phase: 'on_the_way', ...pt } });
  assert.equal(r.status, 200);
  let u = await deps.repo.getBooking(b.id);
  assert.equal(u.phase, 'on_the_way');
  assert.ok(u.track_token);
  assert.ok(u.last_pos && u.last_pos.lat === 13.7563);
  const sent = textOf(pushesTo(deps, ME).flatMap((p) => p.messages));
  assert.ok(sent.includes('/track/#t=' + u.track_token), 'family gets the link on LINE');
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/location`, { token: otherToken, body: pt })).status, 404);
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/location`, { token, body: { lat: 200, lng: 1 } })).status, 400);
  const quick = await (await call(deps, 'POST', `/api/staff/jobs/${b.id}/location`, { token, body: pt })).json();
  assert.equal(quick.stored, false, 'throttled: less than 20 s apart');

  // Points are kept 30 days (TTL) and only in the booking's own record type.
  const puts = [];
  const orig = deps.repo.putRecord;
  deps.repo.putRecord = (type, id, obj, opts) => { puts.push({ type, opts }); return orig.call(deps.repo, type, id, obj, opts); };
  await deps.repo.updateBooking(b.id, { last_pos: { ...u.last_pos, at: new Date(Date.now() - MIN_POINT_GAP_MS - 1000).toISOString() } });
  assert.equal((await (await call(deps, 'POST', `/api/staff/jobs/${b.id}/location`, { token, body: { lat: 13.75, lng: 100.5 } })).json()).stored, true);
  assert.deepEqual(puts.map((p) => [p.type, p.opts.ttlDays]), [[locType(b.id), LOCATION_TTL_DAYS]]);
  deps.repo.putRecord = orig;

  // in_service also checks in; check-out ends tracking.
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/phase`, { token, body: { phase: 'in_service' } })).status, 200);
  u = await deps.repo.getBooking(b.id);
  assert.ok(u.checkin_at);
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/phase`, { token, body: { phase: 'on_the_way' } })).status, 409, 'no going back');
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/phase`, { token, body: { phase: 'returning' } })).status, 200);
  deps.agents = { staff: async (role, kind, input) => staffFallback(role, kind, input) };
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/checkout`, { token, body: { note: 'คุณแม่ตรวจเรียบร้อย หมอนัดอีกสามเดือน อารมณ์ดี', actual_end: '13:00' } })).status, 200);
  u = await deps.repo.getBooking(b.id);
  assert.equal(u.phase, 'done');
  assert.ok(u.phase_times.done);
  assert.equal((await call(deps, 'POST', `/api/staff/jobs/${b.id}/location`, { token, body: pt })).status, 409, 'job over');

  // Admin sees the whole trail.
  const g = await (await adminCall(deps, 'GET', `/api/admin/bookings/${b.id}`)).json();
  assert.equal(g.tracking.trail.length, 2);
  assert.ok(g.tracking.link.startsWith('https://wangjai.example/track/#t='));
});

test('family link: last position only, wrong tokens refused, expires 12 h after done', async () => {
  const deps = await makeDeps();
  const a = await addAssistant(deps.repo, { nickname: 'ฝน', tier: 'experienced' });
  const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: bkkToday(), assistant_id: a.id }));
  const link = await (await adminCall(deps, 'POST', `/api/admin/bookings/${b.id}/track-link`)).json();
  const token = link.link.split('#t=')[1];
  assert.equal((await call(deps, 'GET', '/api/track', { auth: 'Bearer ' + token.slice(0, -2) + 'xx' })).status, 404);
  assert.equal((await call(deps, 'GET', '/api/track')).status, 404);
  let v = await (await call(deps, 'GET', '/api/track', { auth: 'Bearer ' + token })).json();
  assert.equal(v.phase, null);
  assert.equal(v.assistant.tier_label, 'ผู้ช่วยชำนาญ');
  assert.equal(v.last_pos, null);
  await deps.repo.putRecord(locType(b.id), 'x1', { lat: 13.1, lng: 100.1, at: new Date().toISOString() }, { ttlDays: 30 });
  await deps.repo.updateBooking(b.id, { phase: 'in_service', phase_times: { in_service: new Date().toISOString() }, last_pos: { lat: 13.2, lng: 100.2, acc: 10, at: new Date().toISOString() } });
  v = await (await call(deps, 'GET', '/api/track', { auth: 'Bearer ' + token })).json();
  assert.equal(v.phase_label, 'ให้บริการ');
  assert.deepEqual([v.last_pos.lat, v.last_pos.lng], [13.2, 100.2]);
  assert.ok(!JSON.stringify(v).includes('13.1'), 'no trail for the family');
  assert.ok(!JSON.stringify(v).includes(b.booker_phone) && !JSON.stringify(v).includes(b.pickup_address));
  // Done: no position any more; link dead 12 h later.
  await deps.repo.updateBooking(b.id, { phase: 'done', phase_times: { done: new Date(Date.now() - 11 * 3600e3).toISOString() } });
  v = await (await call(deps, 'GET', '/api/track', { auth: 'Bearer ' + token })).json();
  assert.equal(v.last_pos, null);
  await deps.repo.updateBooking(b.id, { phase_times: { done: new Date(Date.now() - 13 * 3600e3).toISOString() } });
  assert.equal(await bookingByTrackToken(deps.repo, token), null);
  assert.equal((await call(deps, 'GET', '/api/track', { auth: 'Bearer ' + token })).status, 404);
  assert.equal(familyView({ code: 'x', phase_times: {} }, null).timeline.length, 4);
});

test('family report gets phase times but never coordinates', async () => {
  const deps = await makeDeps();
  const a = await addAssistant(deps.repo);
  const b = await deps.repo.createBooking(rowFor({ status: 'paid', date: bkkToday(), assistant_id: a.id, line_user_id: ME, checkout_at: new Date().toISOString(), checkout_note: 'ตรวจเสร็จ หมอนัดอีกเดือน', actual_end: '12:00',
    phase_times: { on_the_way: '2026-12-06T01:00:00.000Z', done: '2026-12-06T05:00:00.000Z' }, last_pos: { lat: 13.5, lng: 100.5, at: new Date().toISOString() } }));
  const calls = [];
  deps.agents = { staff: async (role, kind, input) => { calls.push({ role, kind, input }); return staffFallback(role, kind, input); } };
  await runJob(deps, 'family-report', Date.now(), { bookingId: b.id });
  const fr = calls.find((c) => c.kind === 'family_report');
  assert.deepEqual(fr.input.phase_times, { on_the_way: '08:00', done: '12:00' });
  assert.ok(!JSON.stringify(fr.input).includes('100.5'));
});
