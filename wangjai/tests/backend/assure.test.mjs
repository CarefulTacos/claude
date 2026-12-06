// Wangjai Assure: plan prices, the subscriber's own consent, LINE linking, and the escalation ladder
// (check-in → reminder → calls → emergency contacts → owner dispatch approval), closed by any "สบายดี".
import test from 'node:test';
import assert from 'node:assert/strict';
import { assurePrice, dispatchFee, escalationLadder, ASSURE_PLANS } from '../../web/src/shared/assure-plans.js';
import {
  validateSubscriber, createSub, saveSub, issueLinkCodes, handleAssureText, handleAssurePostback, assureTick, getSub, onboardingGaps, assureOverview,
} from '../../backend/src/lib/assure.js';
import { makeCaller, toE164 } from '../../backend/src/lib/assure-caller.js';
import { decideApproval } from '../../backend/src/lib/approvals.js';
import { processEvents } from '../../backend/src/agent/webhook.js';
import { loadSettings, validateSettings } from '../../backend/src/lib/settings.js';
import { listActivity } from '../../backend/src/lib/activity.js';
import { makeDeps, OWNER, ME, OTHER, pushesTo } from './helpers/deps.mjs';

const BKK9 = Date.UTC(2026, 11, 7, 2, 0); // 2026-12-07 09:00 Bangkok
const MIN = 60e3;

const form = (over = {}) => ({
  plan: 'premium', billing: 'monthly', language: 'th',
  people: [{ nickname: 'ยายศรี', phone: '0811111111' }],
  checkin_times: ['09:00'],
  contacts: [{ name: 'ลูกสาว', relation: 'ลูก', phone: '0822222222' }],
  keyholder: { name: 'นิติบุคคลคอนโด', phone: '021234567', note: 'ตึก B ชั้น 1' },
  address: '99 ซอยทดสอบ เขตบางรัก', medical_card: 'ความดันสูง (ลับ)', consent_subscriber: true, consent_method: 'phone_recorded',
  ...over,
});

async function activeSub(deps, over = {}) {
  const { errors, value } = validateSubscriber(form(over));
  assert.deepEqual(errors, {});
  const sub = await createSub(deps.repo, value);
  const codes = await issueLinkCodes(deps.repo, sub);
  const s = await loadSettings(deps.repo, deps.brand);
  const person = codes.find((c) => c.who === 'person');
  const contact = codes.find((c) => c.who === 'contact');
  assert.ok((await handleAssureText(deps, s, { userId: ME, text: `รหัส ${person.code}` }, BKK9 - 3600e3)).messages[0].includes('ยินดีต้อนรับ'));
  await handleAssureText(deps, s, { userId: OTHER, text: contact.code }, BKK9 - 3600e3);
  const linked = await getSub(deps.repo, sub.id);
  assert.equal(linked.people[0].line_user_id, ME);
  assert.equal(linked.contacts[0].line_user_id, OTHER);
  linked.status = 'active';
  await saveSub(deps.repo, linked);
  return linked;
}
const tick = async (deps, ms) => assureTick(deps, await loadSettings(deps.repo, deps.brand), ms);
const checksOf = async (deps) => deps.repo.listRecords('assure-check');

test('plans and prices: monthly, annual = 10 months, onboarding waived on Signature, dispatch fees', () => {
  assert.deepEqual(ASSURE_PLANS.map((p) => [p.key, p.monthly]), [['essential', 690], ['premium', 1490], ['signature', 3900]]);
  assert.equal(assurePrice('essential').first, 690 + 1500);
  assert.equal(assurePrice('premium', 'annual').period, 14900);
  assert.equal(assurePrice('signature').onboarding, 0);
  assert.equal(dispatchFee('essential', 0), 1200);
  assert.equal(dispatchFee('premium', 0), 0);
  assert.equal(dispatchFee('premium', 1), 1200);
  assert.equal(dispatchFee('signature', 1), 0);
  assert.deepEqual(escalationLadder('essential'), { remind: 60, call1: 1440, call2: 1470, contacts: 1500, dispatch: 1560 });
  assert.equal(escalationLadder('signature').call1, 180);
});

test('subscriber form: own consent required, plan limits, quiet-hour check-in times, onboarding gaps', () => {
  let r = validateSubscriber(form({ consent_subscriber: false }));
  assert.ok(r.errors.consent_subscriber);
  r = validateSubscriber(form({ plan: 'essential', checkin_times: ['09:00', '18:00'] }));
  assert.ok(r.errors.checkin_times, 'essential has 1 check-in a day');
  r = validateSubscriber(form({ checkin_times: ['22:30'] }));
  assert.ok(r.errors.checkin_times, 'no check-ins at night');
  r = validateSubscriber(form({ people: [{ nickname: 'ก', phone: '0811111111' }, { nickname: 'ข', phone: '0811111112' }] }));
  assert.ok(r.errors.people, 'premium is for one person');
  r = validateSubscriber(form());
  assert.equal(r.value.consent.subscriber, true);
  assert.deepEqual(onboardingGaps(r.value), []);
  assert.deepEqual(onboardingGaps({ ...r.value, keyholder: {} }), ['ผู้ถือกุญแจ/นิติบุคคลอาคาร']);
});

test('full ladder: check-in, reminder, two calls, contacts, owner dispatch approval → dispatch record', async () => {
  const deps = await makeDeps();
  const calls = [];
  deps.assureCaller = { provider: 'test', async call(x) { calls.push(x); return { ok: true, status: 'placed', provider: 'test' }; } };
  const sub = await activeSub(deps);

  await tick(deps, BKK9 - 30 * MIN);
  assert.equal((await checksOf(deps)).length, 0, 'not before the slot');
  await tick(deps, BKK9 + 5 * MIN);
  let [c] = await checksOf(deps);
  assert.equal(c.state, 'sent');
  const card = pushesTo(deps, ME).at(-1).messages[0];
  assert.equal(card.type, 'flex');
  assert.ok(JSON.stringify(card).includes(`as=ok&c=${c.id}`));
  assert.ok(JSON.stringify(card).includes('1669'), 'not-an-emergency line on every card');
  assert.ok(!JSON.stringify(deps.line.sent).includes('ความดันสูง'), 'medical card never sent');

  await tick(deps, BKK9 + 20 * MIN);
  assert.equal((await checksOf(deps))[0].state, 'sent', 'nothing before 60 min');
  await tick(deps, BKK9 + 66 * MIN);
  assert.equal((await checksOf(deps))[0].state, 'reminded');
  await tick(deps, BKK9 + 6 * 60 * MIN + 5 * MIN);
  assert.equal((await checksOf(deps))[0].state, 'calling');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, '0811111111');
  await tick(deps, BKK9 + 6 * 60 * MIN + 35 * MIN);
  assert.equal(calls.length, 2, 'second call');
  await tick(deps, BKK9 + 7 * 60 * MIN + 5 * MIN);
  c = (await checksOf(deps))[0];
  assert.equal(c.state, 'contacts');
  assert.ok(JSON.stringify(pushesTo(deps, OTHER).at(-1)).includes('as=unreach'));
  assert.equal(calls.at(-1).to, '0822222222', 'contact is called too');
  assert.ok(pushesTo(deps, OWNER).some((m) => JSON.stringify(m).includes('แจ้งผู้ติดต่อฉุกเฉินแล้ว')));

  await tick(deps, BKK9 + 8 * 60 * MIN + 5 * MIN);
  c = (await checksOf(deps))[0];
  assert.equal(c.state, 'escalated');
  const a = await deps.repo.getApproval(c.approval_id);
  assert.equal(a.type, 'assure_dispatch');
  assert.match(a.summary, /นิติบุคคลคอนโด/);
  assert.ok(!a.summary.includes('ความดันสูง'), 'medical card stays in the admin screen');
  await tick(deps, BKK9 + 9 * 60 * MIN);
  assert.equal((await deps.repo.listApprovals({ status: 'pending' })).length, 1, 'only one dispatch request');

  await decideApproval(deps, a.id, { decision: 'approve', by: 'admin' });
  c = (await checksOf(deps))[0];
  assert.equal(c.state, 'dispatched');
  const [d] = await deps.repo.listRecords('assure-dispatch');
  assert.equal(d.sub_id, sub.id);
  assert.equal(d.fee, 0, 'premium includes one dispatch a month');
  assert.ok((await deps.repo.getRecord('assure-incident', c.id)), 'incident kept for a year');
  const log = await listActivity(deps.repo, '2026-12-07');
  for (const k of ['checkin', 'remind', 'call', 'contacts', 'dispatch']) assert.ok(log.some((x) => x.role === 'guardian' && x.kind === k), k);
  assert.ok(!JSON.stringify(log).includes('ยายศรี'), 'no names in the office log');
});

test('any "สบายดี" closes the check: button, text, contact confirmation (cancels a pending dispatch)', async () => {
  const deps = await makeDeps();
  const sub = await activeSub(deps, { plan: 'signature', checkin_times: ['09:00'] });
  const s = await loadSettings(deps.repo, deps.brand);
  await tick(deps, BKK9 + MIN);
  let [c] = await checksOf(deps);
  const r = await handleAssurePostback(deps, s, { userId: ME, data: `as=ok&c=${c.id}` }, BKK9 + 10 * MIN);
  assert.match(r.messages[0], /ขอบคุณ/);
  assert.equal((await checksOf(deps))[0].state, 'ok');
  await tick(deps, BKK9 + 5 * 60 * MIN);
  assert.equal((await checksOf(deps))[0].state, 'ok', 'no escalation after a reply');

  // next day: plain text "สบายดี"
  const day2 = BKK9 + 24 * 3600e3;
  await tick(deps, day2 + MIN);
  assert.equal((await checksOf(deps)).length, 2);
  assert.equal((await handleAssureText(deps, s, { userId: ME, text: 'สบายดีค่ะ' }, day2 + 30 * MIN)).messages[0].includes('ขอบคุณ'), true);
  assert.ok((await checksOf(deps)).every((x) => x.state === 'ok'));
  assert.equal(await handleAssureText(deps, s, { userId: ME, text: 'ok' }, day2 + 40 * MIN), null, 'no open check: the concierge answers');

  // day 3: escalates to dispatch request, then a contact confirms → approval cancelled
  const day3 = BKK9 + 48 * 3600e3;
  await tick(deps, day3 + MIN);
  for (const m of [3 * 60 + 5, 3 * 60 + 35, 4 * 60 + 5, 5 * 60 + 5]) await tick(deps, day3 + m * MIN);
  c = (await checksOf(deps)).find((x) => x.date === '2026-12-09');
  assert.equal(c.state, 'escalated');
  await handleAssurePostback(deps, s, { userId: OTHER, data: `as=safe&c=${c.id}` }, day3 + 5 * 60 * MIN + 10 * MIN);
  assert.equal((await deps.repo.getRecord('assure-check', c.id)).state, 'safe');
  assert.equal((await deps.repo.getApproval(c.approval_id)).status, 'rejected');
  // a stranger's postback is ignored
  const x = await handleAssurePostback(deps, s, { userId: 'U' + '9'.repeat(32), data: `as=ok&c=${c.id}` });
  assert.equal(x.ignored, 'not linked');
  assert.ok(sub.id);
});

test('quiet hours, away mode, contact "cannot reach" speeds up the dispatch request', async () => {
  const deps = await makeDeps();
  await activeSub(deps, { checkin_times: ['20:00'] });
  const s = await loadSettings(deps.repo, deps.brand);
  await tick(deps, Date.UTC(2026, 11, 7, 15, 30)); // 22:30 Bangkok: slot missed and night → nothing
  assert.equal((await checksOf(deps)).length, 0);
  const away = await handleAssureText(deps, s, { userId: ME, text: 'ไม่อยู่บ้าน 3 วัน' }, BKK9);
  assert.match(away.messages[0], /2026-12-10/);
  await tick(deps, Date.UTC(2026, 11, 8, 13, 5)); // 20:05 next day, away
  assert.equal((await checksOf(deps)).length, 0);
  assert.match((await handleAssureText(deps, s, { userId: ME, text: 'กลับบ้านแล้ว' }, BKK9)).messages[0], /ยินดีต้อนรับกลับ/);
  await tick(deps, Date.UTC(2026, 11, 8, 13, 5));
  const [c] = await checksOf(deps);
  assert.equal(c.state, 'sent');
  await handleAssurePostback(deps, s, { userId: OTHER, data: `as=unreach&c=${c.id}` }, Date.UTC(2026, 11, 8, 13, 30));
  const after = await deps.repo.getRecord('assure-check', c.id);
  assert.equal(after.state, 'escalated');
  assert.ok(after.approval_id);
});

test('LINE webhook routes Assure postbacks from subscribers (not only owners); switch off stops check-ins', async () => {
  const deps = await makeDeps();
  await activeSub(deps);
  await tick(deps, BKK9 + MIN);
  const [c] = await checksOf(deps);
  const [r] = await processEvents(deps, [{ type: 'postback', source: { type: 'user', userId: ME }, replyToken: 'rt', postback: { data: `as=ok&c=${c.id}` } }]);
  assert.equal(r.assure, true);
  assert.equal((await checksOf(deps))[0].state, 'ok');
  const s = await loadSettings(deps.repo, deps.brand);
  const { value } = validateSettings({ agents_assure_enabled: false }, s);
  const off = await assureTick(deps, value, BKK9 + 24 * 3600e3 + MIN);
  assert.equal(off.skipped, 'assure off');
  const ov = await assureOverview(deps.repo, BKK9 + 10 * MIN);
  assert.equal(ov.board[0].slots[0].icon, '✅');
});

test('voice caller: none logs only; connect needs IDs and sends E.164 without names', async () => {
  assert.equal(toE164('081-234-5678'), '+66812345678');
  assert.equal((await makeCaller({}).call({ to: '0812345678' })).status, 'skipped');
  assert.equal((await makeCaller({ assure_caller: 'connect' }, {}, async () => ({})).call({ to: '0812345678' })).status, 'failed');
  let sent;
  const c = makeCaller({ assure_caller: 'connect', connect_instance_id: 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12), connect_contact_flow_id: 'b', connect_source_phone: '+6620000000' }, {}, async (p) => { sent = p; return { ContactId: 'ct-1' }; });
  const r = await c.call({ to: '0812345678', purpose: 'checkin', ref: 'AS-ABCDEF~2026-12-07~0900' });
  assert.equal(r.status, 'placed');
  assert.equal(sent.DestinationPhoneNumber, '+66812345678');
  assert.deepEqual(Object.keys(sent.Attributes).sort(), ['lang', 'purpose', 'ref']);
  const { errors } = validateSettings({ assure_caller: 'phone', connect_source_phone: '021234' }, {});
  assert.ok(errors.assure_caller && errors.connect_source_phone);
});
