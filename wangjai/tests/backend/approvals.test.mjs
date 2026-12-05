// Human-in-the-loop approvals: triggers, decisions, LINE postbacks, complaints, reminders/timeouts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleText } from '../../backend/src/agent/agent.js';
import { say, useTool } from '../../backend/src/agent/bedrock.js';
import { handleLineWebhook, processEvents } from '../../backend/src/agent/webhook.js';
import { decideApproval, approvalReminders, TEXT, holdReasons } from '../../backend/src/lib/approvals.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { handlePublic } from '../../backend/src/routes/public.js';
import { memoryRepo } from '../../backend/src/repo/memory.js';
import { dynamoRepo } from '../../backend/src/repo/dynamo.js';
import { fakeDynamo } from './helpers/fake-dynamo.mjs';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME, OTHER, OWNER, pushesTo, textOf, rowFor, addAssistant, seedRepeat, giveConsent, flexOf } from './helpers/deps.mjs';

const D = addDays(bkkToday(), 6);
const args = (over = {}) => ({
  booker_name: 'สมชาย ใจดี', booker_phone: '0812345678', relationship: 'ลูก', elder_name: 'แม่สมศรี', elder_age: 78,
  mobility: 'ไม้เท้า', communication: 'ปกติ', health_notes: 'ความดันสูง', emergency_phone: '0899999999',
  date: D, start_time: '09:00', pickup_address: '12 ซอยสุขุมวิท 50', district: 'คลองเตย', purpose: 'พบแพทย์/ตรวจสุขภาพ',
  destination: 'รพ.กล้วยน้ำไท', destination_in_bangkok: true, can_stand: true, fasting: 'no', package_key: 'half', ...over,
});
const toolResult = (deps, i) => deps.bedrock.calls[i].messages.at(-1).content.find((c) => c.toolResult).toolResult.content[0].json;

/** Repeat customer books with `over`; returns the create_booking tool result and the booking. */
async function bookAsRepeat(over) {
  const deps = await makeDeps({ responses: [useTool('create_booking', args(over)), say('รับเรื่องแล้วค่ะ')] });
  await seedRepeat(deps.repo, { booker_phone: '0812345678' });
  await giveConsent(deps.repo, ME);
  await addAssistant(deps.repo);
  const r = await handleText(deps, { userId: ME, text: 'จองค่ะ' });
  const res = toolResult(deps, 1);
  const [b] = (await deps.repo.listBookingsByLineUser(ME));
  return { deps, res, b, r };
}

const TRIGGERS = [
  ['risk keyword (after surgery)', { health_notes: 'เพิ่งผ่าตัดเข่าเดือนที่แล้ว' }, /ผ่าตัด/],
  ['risk keyword (dementia, gets lost)', { communication: 'อื่น ๆ', communication_other: 'อัลไซเมอร์ เคยหลงทาง' }, /อัลไซเมอร์/],
  ['purpose "อื่น ๆ"', { purpose: 'อื่น ๆ (ระบุ)', purpose_other: 'ไปดูคอนโด' }, /นอกเมนู/],
  ['destination outside Bangkok (agent asked)', { destination_in_bangkok: false, destination: 'บ้านญาติ' }, /นอกกรุงเทพฯ/],
  ['destination keyword outside Bangkok', { destination: 'รพ.พระนั่งเกล้า นนทบุรี' }, /นอกกรุงเทพฯ/],
  ['agent did not ask about the area', { destination_in_bangkok: undefined }, /ยังไม่ได้ยืนยันว่าปลายทางอยู่ในกรุงเทพฯ/],
  ['pickup at/after 18:00', { start_time: '18:30', purpose: 'วัด/ทำบุญ/ศาสนกิจ', destination: 'วัดปากน้ำ', fasting: '' }, /ช่วงเย็น/],
  ['return after 20:00 (estimated)', { start_time: '14:00', package_key: 'full' }, /กลับหลัง 20:00/],
  ['return after 20:00 (given)', { return_time: '20:30' }, /กลับหลัง 20:00/],
  ['more than 3 stops', { stops: 'ร้านยา\nธนาคาร\nตลาด\nร้านดอกไม้' }, /จุดแวะ 4 จุด/],
  ['2 persons', { second_person: true }, /ไป 2 ท่าน/],
];

for (const [name, over, re] of TRIGGERS) {
  test(`hold trigger: ${name} → held, no QR, no assistant, owner card`, async () => {
    const { deps, res, b, r } = await bookAsRepeat(over);
    assert.equal(res.status, 'held', JSON.stringify(res));
    assert.equal(b.status, 'new');
    assert.equal(b.assistant_id, null);
    assert.equal((await deps.repo.listPaymentsForBooking(b.id)).length, 0);
    const [apr] = await deps.repo.listApprovals({ status: 'pending' });
    assert.ok(apr.reasons.some((x) => re.test(x)), apr.reasons.join(' | '));
    assert.ok(!apr.reasons.some((x) => /ลูกค้าใหม่/.test(x)), 'repeat customer');
    assert.ok(r.messages[0].includes(TEXT.HOLD));
    assert.equal(flexOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)).length, 1);
  });
}

test('more than 3 stops: the extra stops are kept in errands', async () => {
  const { b } = await bookAsRepeat({ stops: 'ร้านยา\nธนาคาร\nตลาด\nร้านดอกไม้' });
  assert.equal(b.stops.split('\n').length, 3);
  assert.match(b.errands, /จุดแวะเพิ่ม: ร้านดอกไม้/);
});

test('first booking by phone counts even from a new LINE account; cancelled history does not count', async () => {
  const repo = memoryRepo();
  const s = await loadSettings(repo, {});
  await repo.createBooking(rowFor({ status: 'cancelled', booker_phone: '0811111111' }));
  const draft = { ...rowFor({ booker_phone: '0811111111', line_user_id: ME }), id: 0 };
  const { isFirstBooking } = await import('../../backend/src/lib/approvals.js');
  assert.equal(await isFirstBooking(repo, draft), true);
  await repo.createBooking(rowFor({ status: 'done', booker_phone: '0811111111', line_user_id: OTHER }));
  assert.equal(await isFirstBooking(repo, draft), false, 'same phone, other LINE user');
  assert.deepEqual(holdReasons(rowFor(), s, { channel: 'line', destinationInBangkok: true }), [], 'plain repeat booking has no reasons');
});

test('owner rejects a held booking → cancelled (no charge), fixed polite message, promo slot returned', async () => {
  const { deps, b } = await bookAsRepeat({ second_person: true, use_launch_promo: true });
  assert.equal((await loadSettings(deps.repo, deps.brand)).promo_remaining, 9);
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  const r = await decideApproval(deps, apr.id, { decision: 'reject', by: 'admin', note: 'ไม่มีผู้ช่วยดูแล 2 ท่าน' });
  assert.equal(r.approval.status, 'rejected');
  const after = await deps.repo.getBooking(b.id);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.cancelled_by, 'business');
  assert.equal((await deps.repo.listRefunds()).length, 0);
  assert.equal(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), TEXT.REJECT(b.code));
  assert.equal((await loadSettings(deps.repo, deps.brand)).promo_remaining, 10);
  assert.ok((await deps.repo.listAudit(b.id)).some((x) => /ไม่อนุมัติ โดย admin — ไม่มีผู้ช่วยดูแล 2 ท่าน/.test(x.detail)));
});

const sign = (body) => createHmac('sha256', 'line-secret').update(body).digest('base64');
const postback = (userId, data, id) => ({ type: 'postback', webhookEventId: id, replyToken: 'rt-' + id, source: { type: 'user', userId }, postback: { data } });

test('LINE postback: non-owner ignored; owner approves; second tap is idempotent; forged id refused', async () => {
  const { deps, b } = await bookAsRepeat({ second_person: true });
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  const data = `apr=${apr.id}&d=approve`;
  // a customer replays the owner's button data
  const body = JSON.stringify({ events: [postback(ME, data, 'p1')] });
  const res = await handleLineWebhook(new Request('https://x/webhooks/line', { method: 'POST', headers: { 'X-Line-Signature': sign(body) }, body }), deps);
  assert.equal(res.status, 200);
  assert.deepEqual((await deps.background).map((r) => r.ignored), ['not owner']);
  assert.equal((await deps.repo.getApproval(apr.id)).status, 'pending');
  assert.equal((await deps.repo.getBooking(b.id)).status, 'new');

  let out = await processEvents(deps, [postback(OWNER, data, 'p2')]);
  assert.equal(out[0].status, 'approved');
  assert.equal((await deps.repo.getBooking(b.id)).status, 'confirmed');
  const payments = (await deps.repo.listPaymentsForBooking(b.id)).length;
  out = await processEvents(deps, [postback(OWNER, `apr=${apr.id}&d=reject`, 'p3')]);
  assert.equal(out[0].already, true);
  assert.equal((await deps.repo.getApproval(apr.id)).status, 'approved', 'first decision stands');
  assert.equal((await deps.repo.getBooking(b.id)).status, 'confirmed');
  assert.equal((await deps.repo.listPaymentsForBooking(b.id)).length, payments, 'no second QR');
  assert.match(deps.line.sent.at(-1).messages[0].text, /ตัดสินไปแล้ว: อนุมัติแล้ว/);
  out = await processEvents(deps, [postback(OWNER, 'apr=APR-999999&d=approve', 'p4'), postback(OWNER, 'apr=../x&d=approve', 'p5')]);
  assert.equal(out[1].ignored, 'bad data');
  assert.match(deps.line.sent.at(-1).messages[0].text, /ไม่พบรายการ APR-999999/);
});

test('complaint keyword → fixed reply, owner card, bot silent for N hours; emergency still answered; "not a complaint" releases', async () => {
  const deps = await makeDeps({ settings: { complaint_silence_hours: 12 }, responses: [say('ยินดีค่ะ')] });
  let r = await handleText(deps, { userId: ME, text: 'ผิดหวังมาก ผู้ช่วยมาสาย ขอคืนเงิน' });
  assert.equal(r.path, 'complaint');
  assert.deepEqual(r.messages, [TEXT.COMPLAINT]);
  assert.equal(deps.bedrock.calls.length, 0);
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.equal(apr.type, 'complaint');
  const card = flexOf(pushesTo(deps, OWNER).flatMap((m) => m.messages))[0];
  assert.match(JSON.stringify(card), /ผิดหวังมาก/);
  const conv = await deps.repo.getConversation(ME);
  const hours = (Date.parse(conv.state.owner_handling_until) - Date.now()) / 3600e3;
  assert.ok(hours > 11.9 && hours <= 12);

  r = await handleText(deps, { userId: ME, text: 'สวัสดีค่ะ จองใหม่ได้ไหม' });
  assert.equal(r.path, 'owner_handling');
  assert.deepEqual(r.messages, []);
  assert.equal(deps.bedrock.calls.length, 0, 'model not called during silence');
  r = await handleText(deps, { userId: ME, text: 'แม่หมดสติ' });
  assert.equal(r.path, 'emergency', 'emergency rule still works during silence');
  assert.match(r.messages[0], /1669/);

  // webhook does not send an empty reply while silent
  const before = deps.line.sent.filter((m) => m.kind === 'reply').length;
  await processEvents(deps, [{ type: 'message', webhookEventId: 'm1', replyToken: 'r', source: { type: 'user', userId: ME }, message: { type: 'text', text: 'ฮัลโหล' } }]);
  assert.equal(deps.line.sent.filter((m) => m.kind === 'reply').length, before);

  await decideApproval(deps, apr.id, { decision: 'reject', by: 'admin' }); // "ไม่ใช่ข้อร้องเรียน"
  r = await handleText(deps, { userId: ME, text: 'สวัสดีค่ะ' });
  assert.equal(r.path, 'model');
});

test('model flag_complaint → same fixed path (model text discarded)', async () => {
  const deps = await makeDeps({ responses: [useTool('flag_complaint', { reason: 'ลูกค้าบอกว่าผู้ช่วยพูดไม่สุภาพ' }), say('เดี๋ยวจะคืนเงินให้ค่ะ')] });
  const r = await handleText(deps, { userId: ME, text: 'คนที่มาพูดจาไม่ดีกับแม่เลย' });
  assert.equal(r.path, 'complaint');
  assert.deepEqual(r.messages, [TEXT.COMPLAINT]);
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.match(apr.reasons[0], /พูดไม่สุภาพ/);
});

test('web-form booking creates a booking approval card; admin confirm on the booking page settles it', async () => {
  const deps = await makeDeps();
  const body = JSON.stringify({ ...args(), booker_line: 'x', elder_age: '78', consent_terms: true, consent_health: true, consent_elder: true, transport_mode: 'assistant' });
  const res = await handlePublic(new Request('https://wangjai.example/api/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://wangjai.example' }, body }), { ...deps, env: {} });
  assert.equal(res.status, 201, await res.clone().text());
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.ok(apr.reasons[0].startsWith('จองผ่านเว็บ'));
  assert.ok(apr.reasons.includes('ลูกค้าใหม่ (จองครั้งแรก)'));
  const { closePendingApprovals } = await import('../../backend/src/lib/approvals.js');
  await closePendingApprovals(deps, apr.booking_id, 'approved', 'admin', 'ยืนยันจากหน้านัด');
  assert.equal((await deps.repo.getApproval(apr.id)).decided_by, 'admin');
});

// ---------- reminders and timeouts ----------
const at = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+07:00`);

async function heldBookingCreated(deps, { date, createdMs }) {
  const b = await deps.repo.createBooking(rowFor({ date, status: 'new', line_user_id: ME }));
  return deps.repo.createApproval({ type: 'booking', booking_id: b.id, booking_code: b.code, line_user_id: ME, reasons: ['ลูกค้าใหม่ (จองครั้งแรก)'], summary: 's', created_at: new Date(createdMs).toISOString(), status: 'pending' });
}

test('approval reminders: every 2 h to the owner during 07:00–21:00, customer told once after 2 h', async () => {
  const deps = await makeDeps();
  const today = bkkToday();
  const apr = await heldBookingCreated(deps, { date: addDays(today, 7), createdMs: at(today, '08:00') });
  let r = await approvalReminders(deps, await loadSettings(deps.repo, deps.brand), at(today, '09:00'));
  assert.deepEqual([r.reminded, r.waiting], [[], []], 'not yet 2 h');
  r = await approvalReminders(deps, await loadSettings(deps.repo, deps.brand), at(today, '10:05'));
  assert.deepEqual(r.reminded, [apr.id]);
  assert.deepEqual(r.waiting, ['WJ-0001']);
  assert.equal(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), TEXT.STILL_WAITING('WJ-0001'));
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ยังมี 1 รายการรออนุมัติ/);
  r = await approvalReminders(deps, await loadSettings(deps.repo, deps.brand), at(today, '11:00'));
  assert.deepEqual([r.reminded, r.waiting], [[], []], 'next owner reminder only after another 2 h; customer only once');
  r = await approvalReminders(deps, await loadSettings(deps.repo, deps.brand), at(today, '12:10'));
  assert.deepEqual([r.reminded, r.waiting], [[apr.id], []]);
  r = await approvalReminders(deps, await loadSettings(deps.repo, deps.brand), at(today, '22:30'));
  assert.deepEqual(r.reminded, [], 'quiet after 21:00');
  assert.equal(pushesTo(deps, ME).length, 1);
  assert.equal((await deps.repo.getApproval(apr.id)).status, 'pending', 'keeps waiting');
});

test('held booking less than 24 h before pickup is auto-declined politely; refunds/complaints only remind', async () => {
  const deps = await makeDeps();
  const today = bkkToday();
  const tomorrow = addDays(today, 1);
  const apr = await heldBookingCreated(deps, { date: tomorrow, createdMs: at(today, '06:00') });
  const refundApr = await deps.repo.createApproval({ type: 'refund', reasons: ['x'], summary: 'คืนเงิน', created_at: new Date(at(today, '06:00')).toISOString(), status: 'pending' });
  // tomorrow 08:30 pickup; at 22:00 today it is 10.5 h away
  const r = await approvalReminders(deps, await loadSettings(deps.repo, deps.brand), at(today, '22:00'));
  assert.deepEqual(r.declined, ['WJ-0001']);
  const a = await deps.repo.getApproval(apr.id);
  assert.deepEqual([a.status, a.decided_by], ['rejected', 'system']);
  assert.equal((await deps.repo.getBooking(a.booking_id)).status, 'cancelled');
  assert.equal(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), TEXT.TIMEOUT('WJ-0001'));
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ปฏิเสธอัตโนมัติ WJ-0001/);
  assert.equal((await deps.repo.getApproval(refundApr.id)).status, 'pending', 'refund approvals are never auto-decided');
});

// ---------- repository ----------
for (const [name, make] of [['memory', () => memoryRepo()], ['dynamodb', () => dynamoRepo(fakeDynamo(), 'test-table')]]) {
  test(`${name}: approvals create/get/update(expect)/list`, async () => {
    const repo = make();
    const a = await repo.createApproval({ type: 'booking', booking_id: 3, reasons: ['r'], summary: 's', created_at: '2030-01-01T00:00:00.000Z', status: 'pending' });
    const c = await repo.createApproval({ type: 'complaint', booking_id: null, reasons: ['r'], summary: 's', created_at: '2030-01-02T00:00:00.000Z', status: 'pending' });
    assert.match(a.id, /^APR-\d{6}$/);
    assert.equal((await repo.getApproval(a.id)).type, 'booking');
    assert.deepEqual((await repo.listApprovals({ status: 'pending' })).map((x) => x.id), [a.id, c.id]);
    assert.deepEqual((await repo.listApprovals({ bookingId: 3 })).map((x) => x.id), [a.id]);
    assert.equal((await repo.updateApproval(a.id, { status: 'approved' }, { status: 'pending' })).status, 'approved');
    assert.equal(await repo.updateApproval(a.id, { status: 'rejected' }, { status: 'pending' }), null, 'second decision refused');
    assert.deepEqual((await repo.listApprovals({ status: 'pending' })).map((x) => x.id), [c.id]);
  });
}

test('no-lift rule in LINE: cannot stand or bed-bound → not booked, not sent to the owner, polite referral', async () => {
  const { NO_LIFT_MESSAGE } = await import('../../web/src/shared/booking-rules.js');
  for (const over of [{ can_stand: false }, { health_notes: 'ติดเตียง ต้องยกขึ้นรถ' }]) {
    const { deps, res, b } = await bookAsRepeat(over);
    assert.equal(res.error, 'out_of_scope');
    assert.ok(res.message.includes(NO_LIFT_MESSAGE));
    assert.equal(b, undefined, 'no booking');
    assert.equal((await deps.repo.listApprovals({})).length, 0, 'no approval card');
  }
});
