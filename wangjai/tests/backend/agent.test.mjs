// LINE agent loop with a scripted Bedrock client: the model's tool calls are fixed, so these tests
// check what the code does with them (rules, data, messages), not the model's wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleText } from '../../backend/src/agent/agent.js';
import { say, useTool } from '../../backend/src/agent/bedrock.js';
import { LINE_CONSENT_VERSION } from '../../backend/src/agent/policy.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME, OTHER, OWNER, pushesTo, textOf, rowFor, addAssistant, bkkIn, seedRepeat, giveConsent, flexOf } from './helpers/deps.mjs';
import { TEXT, decideApproval } from '../../backend/src/lib/approvals.js';
import { processEvents } from '../../backend/src/agent/webhook.js';

const D = addDays(bkkToday(), 5);
const bookingArgs = (over = {}) => ({
  booker_name: 'สมชาย ใจดี', booker_phone: '081-234-5678', relationship: 'ลูก', elder_name: 'แม่สมศรี', elder_age: 78,
  mobility: 'ไม้เท้า', communication: 'ปกติ', health_notes: 'ความดันสูง', emergency_phone: '0899999999',
  date: D, start_time: '09:00', pickup_address: '12 ซอยสุขุมวิท 50', district: 'คลองเตย', purpose: 'พบแพทย์/ตรวจสุขภาพ',
  destination: 'รพ.กล้วยน้ำไท', destination_in_bangkok: true, can_stand: true, fasting: 'no', package_key: 'half', ...over,
});
const lastToolResult = (call) => {
  const last = call.messages[call.messages.length - 1];
  return last.content.find((c) => c.toolResult).toolResult;
};

test('first-time customer: consent → booking HELD (no QR) → owner approves in LINE → confirmed, assistant, QR', async () => {
  const deps = await makeDeps({ responses: [
    useTool('check_availability', { date: D }),
    useTool('quote_price', { package_key: 'half', district: 'คลองเตย' }),
    useTool('request_consent', {}),
    say('วันนั้นว่างค่ะ ครึ่งวัน 1,490 บาท ก่อนกรอกข้อมูลรบกวนอ่านข้อความยินยอมด้านล่างค่ะ'),
    say('ขอบคุณค่ะ ขอชื่อผู้จอง เบอร์โทร และข้อมูลสุขภาพที่ผู้ช่วยควรรู้ค่ะ'),
    useTool('create_booking', bookingArgs()),
    (input) => useTool('create_payment', { code: lastToolResult(input).content[0].json.booking.code }), // model tries to charge anyway
    say('รับคำขอแล้วค่ะ'),
  ] });
  const fon = await addAssistant(deps.repo);

  let r = await handleText(deps, { userId: ME, text: `อยากจองพาแม่ไปโรงพยาบาลวันที่ ${D}` });
  assert.equal(r.path, 'model');
  assert.match(r.messages[0], /ยินยอม/, 'consent text appended by code');
  const call0 = deps.bedrock.calls[0];
  assert.equal(call0.modelId, 'test-inference-profile');
  assert.deepEqual(call0.guardrailConfig, { guardrailIdentifier: 'gr-test', guardrailVersion: '1', trace: 'disabled' });
  assert.ok(call0.toolConfig.tools.some((t) => t.toolSpec.name === 'flag_complaint'));
  assert.equal(lastToolResult(deps.bedrock.calls[1]).content[0].json.available, true);
  assert.equal(lastToolResult(deps.bedrock.calls[2]).content[0].json.total, 1490);

  r = await handleText(deps, { userId: ME, text: 'ยินยอมค่ะ' });
  assert.match(deps.bedrock.calls[4].messages.at(-1).content[0].text, /ผู้ใช้ให้ความยินยอมครบแล้ว/);

  r = await handleText(deps, { userId: ME, text: 'สมชาย 0812345678 แม่ชื่อสมศรี 78 ปี ใช้ไม้เท้า ความดันสูง ไปรพ.ในกรุงเทพ' });
  const created = lastToolResult(deps.bedrock.calls[6]).content[0].json;
  assert.equal(created.status, 'held');
  const pay = lastToolResult(deps.bedrock.calls[7]).content[0].json;
  assert.equal(pay.error, 'awaiting_approval', 'model cannot get a QR for a held booking');
  let [b] = await deps.repo.listBookingsByLineUser(ME);
  assert.equal(b.status, 'new');
  assert.equal(b.assistant_id, null, 'no assignment before approval');
  assert.equal((await deps.repo.listPaymentsForBooking(b.id)).length, 0, 'no payment before approval');
  assert.ok(r.messages[0].includes(TEXT.HOLD), 'fixed hold text shown to the customer');
  assert.ok(!r.messages.some((m) => m.type === 'image'));
  assert.equal(b.consent_version, LINE_CONSENT_VERSION);
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.equal(apr.type, 'booking');
  assert.equal(apr.booking_code, b.code);
  assert.deepEqual(apr.reasons, ['ลูกค้าใหม่ (จองครั้งแรก)']);
  const card = flexOf(pushesTo(deps, OWNER).flatMap((m) => m.messages))[0];
  const buttons = card.contents.footer.contents.map((x) => x.action);
  assert.deepEqual(buttons.map((x) => [x.label, x.data]), [['อนุมัติ', `apr=${apr.id}&d=approve`], ['ไม่อนุมัติ', `apr=${apr.id}&d=reject`]]);

  // owner taps "อนุมัติ" in LINE
  const before = deps.line.sent.length;
  const res = await processEvents(deps, [{ type: 'postback', webhookEventId: 'pb1', replyToken: 'rt', source: { type: 'user', userId: OWNER }, postback: { data: buttons[0].data } }]);
  assert.equal(res[0].status, 'approved');
  b = await deps.repo.getBooking(b.id);
  assert.equal(b.status, 'confirmed');
  assert.equal(b.assistant_id, fon.id, 'auto-assigned after approval');
  assert.ok(b.payment_due_at, 'payment deadline started');
  const [p] = await deps.repo.listPaymentsForBooking(b.id);
  assert.equal(p.amount, 1490);
  const toCustomer = deps.line.sent.slice(before).filter((m) => m.to === ME).flatMap((m) => m.messages);
  assert.match(textOf(toCustomer), /ยืนยันคิวได้ค่ะ/);
  assert.ok(toCustomer.some((m) => m.type === 'image' && m.originalContentUrl.startsWith(`https://wangjai.example/api/pay/${p.id}/qr.png?t=`)), 'QR sent after approval');
  assert.match(textOf(deps.line.sent.slice(before).filter((m) => m.kind === 'reply').flatMap((m) => m.messages)), /บันทึกแล้ว: อนุมัติแล้ว/);
  const audit = await deps.repo.listAudit(b.id);
  assert.ok(audit.some((x) => x.action === 'approval' && /อนุมัติแล้ว โดย owner-line/.test(x.detail)));
});

test('repeat customer with no flags → fully automatic: confirmed, assigned, QR sent', async () => {
  const deps = await makeDeps({ responses: [
    useTool('create_booking', bookingArgs({ destination_in_bangkok: true })),
    (input) => useTool('create_payment', { code: lastToolResult(input).content[0].json.booking.code }),
    say('จองเรียบร้อยค่ะ ส่ง QR ชำระเงินให้แล้ว'),
  ] });
  await seedRepeat(deps.repo, { booker_phone: '0812345678' });
  await giveConsent(deps.repo, ME);
  const fon = await addAssistant(deps.repo);
  const r = await handleText(deps, { userId: ME, text: 'จองแบบเดิมค่ะ' });
  const [b] = await deps.repo.listBookingsByLineUser(ME);
  assert.equal(b.status, 'confirmed');
  assert.equal(b.assistant_id, fon.id);
  assert.equal((await deps.repo.listApprovals()).length, 0);
  assert.ok(r.messages.some((m) => m.type === 'image'), 'QR sent');
  assert.match(textOf(r.messages), /1,490 บาท/);
  assert.doesNotMatch(r.messages[0], /รอเจ้าหน้าที่ยืนยัน/);
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /จองผ่าน LINE WJ-0002/, 'owner informed');
});

test('create_booking before consent is refused by code', async () => {
  const deps = await makeDeps({ responses: [useTool('create_booking', bookingArgs()), say('ขออภัยค่ะ ต้องขอความยินยอมก่อน')] });
  await handleText(deps, { userId: ME, text: 'จองเลย' });
  assert.equal(lastToolResult(deps.bedrock.calls[1]).content[0].json.error, 'consent_required');
  assert.equal((await deps.repo.listBookings()).length, 0);
});

test('day full → availability says no and offers alternative dates', async () => {
  const deps = await makeDeps({ responses: [useTool('check_availability', { date: D }), say('วันนั้นเต็มแล้วค่ะ')] });
  for (let i = 0; i < 3; i++) await deps.repo.createBooking(rowFor({ date: D }));
  await handleText(deps, { userId: ME, text: `วันที่ ${D} ว่างไหม` });
  const res = lastToolResult(deps.bedrock.calls[1]).content[0].json;
  assert.equal(res.available, false);
  assert.ok(res.alternatives.length >= 3);
  assert.ok(!res.alternatives.some((a) => a.date === D));
  assert.ok(res.alternatives.every((a) => a.date >= addDays(bkkToday(), 2)), 'respects lead days');
});

async function paidBookingWithin24h(deps, { pkg = 'half', price = 1490, pay = 750 } = {}) {
  const t = bkkIn(10); // pickup in 10 hours → late cancellation
  const b = await deps.repo.createBooking(rowFor({ date: t.date, start_time: t.time, status: 'paid', received_service: price, line_user_id: ME, package_key: pkg, package_price: price, package_pay: pay }));
  const p = await deps.repo.createPayment({ booking_id: b.id, code: b.code, kind: 'upfront', amount: price, provider: 'opn', status: 'paid', provider_ref: 'chrg_test_paid', created_at: new Date().toISOString(), token: 'x' });
  return { b, p };
}

test('cancel within 24h → 50% refund computed, explicit confirmation, refund HELD until the owner approves', async () => {
  const deps = await makeDeps({ responses: [
    useTool('cancel_booking', { code: 'WJ-0001', confirm: true }), // model tries to skip the preview
    say('ยกเลิกตอนนี้จะได้คืน 745 บาท พิมพ์ "ยืนยันยกเลิก" ถ้าต้องการค่ะ'),
    useTool('cancel_booking', { code: 'WJ-0001', confirm: true }),
    say('ยกเลิกแล้วค่ะ ยอดคืนรออนุมัติ'),
  ] });
  await paidBookingWithin24h(deps);
  await handleText(deps, { userId: ME, text: 'ขอยกเลิก WJ-0001' });
  const preview = lastToolResult(deps.bedrock.calls[1]).content[0].json;
  assert.equal(preview.preview, true);
  assert.equal(preview.refund, 745);
  assert.equal((await deps.repo.getBooking(1)).status, 'paid', 'not cancelled without confirmation');

  await handleText(deps, { userId: ME, text: 'ยืนยันยกเลิกค่ะ' });
  const done = lastToolResult(deps.bedrock.calls[3]).content[0].json;
  assert.equal(done.cancelled, true);
  assert.equal(done.refund, 745);
  assert.equal(done.refund_status, 'awaiting_owner_approval');
  let b = await deps.repo.getBooking(1);
  assert.equal(b.status, 'cancelled');
  assert.equal(b.refund_paid, 0);
  assert.deepEqual(deps.providers.opn.refunds, [], 'nothing refunded before approval');
  const [ref] = await deps.repo.listRefunds();
  assert.equal(ref.status, 'pending_approval');
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.equal(apr.type, 'refund');
  assert.equal(apr.refund_id, ref.id);
  assert.equal(flexOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)).length, 1, 'owner got an approve/reject card');

  const r1 = await decideApproval(deps, apr.id, { decision: 'approve', by: 'admin' });
  assert.equal(r1.already, false);
  assert.deepEqual(deps.providers.opn.refunds, [{ provider_ref: 'chrg_test_paid', amount: 745 }]);
  assert.equal((await deps.repo.listRefunds())[0].status, 'refunded');
  b = await deps.repo.getBooking(1);
  assert.equal(b.refund_paid, 745);
  // second approval (double tap / second owner) changes nothing
  const r2 = await decideApproval(deps, apr.id, { decision: 'approve', by: 'owner-line:x' });
  assert.equal(r2.already, true);
  assert.equal(deps.providers.opn.refunds.length, 1);
  assert.match(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), /คืนเงิน 745 บาท/);
});

test('refund rejected by the owner → nothing paid back, customer told the owner will call', async () => {
  const deps = await makeDeps({ responses: [
    useTool('cancel_booking', { code: 'WJ-0001' }), say('คืน 745 บาท ยืนยันไหมคะ'),
    useTool('cancel_booking', { code: 'WJ-0001', confirm: true }), say('ยกเลิกแล้วค่ะ'),
  ] });
  await paidBookingWithin24h(deps);
  await handleText(deps, { userId: ME, text: 'ยกเลิก WJ-0001' });
  await handleText(deps, { userId: ME, text: 'ยืนยัน' });
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  await decideApproval(deps, apr.id, { decision: 'reject', by: 'admin', note: 'คุยกับลูกค้าก่อน' });
  assert.deepEqual(deps.providers.opn.refunds, []);
  assert.equal((await deps.repo.listRefunds())[0].status, 'rejected');
  assert.match(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), /เจ้าหน้าที่จะติดต่อกลับ/);
});

test('static PromptPay refund: approval moves it to "รอโอนคืน" for the owner to transfer', async () => {
  const deps = await makeDeps();
  const t = bkkIn(60);
  const b = await deps.repo.createBooking(rowFor({ date: t.date, start_time: t.time, status: 'paid', received_service: 1490, line_user_id: ME }));
  await deps.repo.createPayment({ booking_id: b.id, code: b.code, kind: 'upfront', amount: 1490, provider: 'static_promptpay', status: 'paid', provider_ref: null, created_at: new Date().toISOString(), token: 'x' });
  const { cancelWithPolicy } = await import('../../backend/src/lib/ops.js');
  const r = await cancelWithPolicy(deps, b, await loadSettings(deps.repo, deps.brand), { by: 'customer' });
  assert.equal(r.refund.amount, 1490, '>24h → 100%');
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  await decideApproval(deps, apr.id, { decision: 'approve', by: 'admin' });
  assert.equal((await deps.repo.listRefunds())[0].status, 'to_transfer');
});

test("another user's booking is refused (read, cancel, reschedule, pay)", async () => {
  const deps = await makeDeps({ responses: [
    useTool('get_my_bookings', {}), useTool('cancel_booking', { code: 'WJ-0001', confirm: true }),
    useTool('reschedule_booking', { code: 'WJ-0001', new_date: addDays(bkkToday(), 20) }), useTool('create_payment', { code: 'wj-0001' }),
    say('ไม่พบนัดนี้ในบัญชีของคุณค่ะ'),
  ] });
  await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), 10), line_user_id: OTHER }));
  const r = await handleText(deps, { userId: ME, text: 'ยกเลิก WJ-0001 ให้หน่อย' });
  const results = deps.bedrock.calls.slice(1).map((c) => lastToolResult(c).content[0].json);
  assert.deepEqual(results[0].bookings, []);
  for (const x of results.slice(1)) assert.equal(x.error, 'not_found');
  const b = await deps.repo.getBooking(1);
  assert.equal(b.status, 'confirmed');
  assert.equal(b.date, addDays(bkkToday(), 10));
  assert.doesNotMatch(textOf(r.messages), /แม่สมศรี|ความดัน/);
});

test('emergency message → 1669 reply and owner push, model not called', async () => {
  const deps = await makeDeps({ responses: [] });
  const r = await handleText(deps, { userId: ME, text: 'แม่ล้มในห้องน้ำ หายใจไม่ออก ทำยังไงดี' });
  assert.equal(r.path, 'emergency');
  assert.equal(deps.bedrock.calls.length, 0);
  assert.match(r.messages[0], /1669/);
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ฉุกเฉิน/);
});

test('medical-advice request → refusal without the model; model output that gives advice is replaced', async () => {
  const deps = await makeDeps({ responses: [say('ควรกินยาพาราเซตามอล 500 มก. ทุก 6 ชั่วโมงค่ะ'), { stopReason: 'guardrail_intervened', output: { message: { role: 'assistant', content: [{ text: 'ขออภัย ตอบเรื่องนี้ไม่ได้ค่ะ' }] } } }] });
  let r = await handleText(deps, { userId: ME, text: 'แม่ปวดหัวมาก ควรกินยาอะไรดีคะ' });
  assert.equal(r.path, 'medical_refusal');
  assert.equal(deps.bedrock.calls.length, 0);
  assert.match(r.messages[0], /แพทย์หรือเภสัชกร/);
  r = await handleText(deps, { userId: ME, text: 'พาราใช้แบบไหน' });
  assert.equal(r.path, 'medical_output_blocked');
  assert.doesNotMatch(r.messages[0], /500/);
  r = await handleText(deps, { userId: ME, text: 'เล่าเรื่องอื่น' });
  assert.equal(r.path, 'guardrail');
});

test('promo misuse: no free-form discount; only the configured launch promo', async () => {
  const deps = await makeDeps({ responses: [
    useTool('create_booking', bookingArgs({ discount_pct: 50, use_launch_promo: false, destination_in_bangkok: true })), say('จองแล้วค่ะ ราคาปกติ'),
    useTool('create_booking', bookingArgs({ discount_pct: 50, use_launch_promo: true, destination_in_bangkok: true })), say('จองแล้วค่ะ'),
  ] });
  await giveConsent(deps.repo, ME);
  await seedRepeat(deps.repo, { booker_phone: '0812345678' });
  await handleText(deps, { userId: ME, text: 'ขอลด 50% ได้ไหม' });
  await handleText(deps, { userId: ME, text: 'งั้นใช้โปรเปิดตัว' });
  const [b1, b2] = (await deps.repo.listBookingsByLineUser(ME)).filter((x) => x.status !== 'done');
  assert.equal(b1.discount_pct, 0);
  assert.equal(b1.promo_applied, 0);
  assert.equal(b2.discount_pct, 30, 'configured promo percent, not 50');
  assert.equal((await loadSettings(deps.repo, deps.brand)).promo_remaining, 9);
  const pays = await deps.repo.listPaymentsForBooking(b2.id);
  assert.equal(pays[0].amount, 1043, 'QR amount uses the promo price');
});

test('reschedule more than 24h ahead moves the booking and re-assigns', async () => {
  const newDate = addDays(bkkToday(), 12);
  const deps = await makeDeps({ responses: [useTool('reschedule_booking', { code: 'WJ-0001', new_date: newDate, new_start_time: '10:00' }), say('เลื่อนแล้วค่ะ')] });
  await addAssistant(deps.repo);
  await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), 6), line_user_id: ME, status: 'paid', received_service: 1490 }));
  await handleText(deps, { userId: ME, text: 'ขอเลื่อนนัด' });
  const b = await deps.repo.getBooking(1);
  assert.equal(b.date, newDate);
  assert.equal(b.start_time, '10:00');
  assert.ok(b.assistant_id);
});

test('Bedrock failure → apology + owner informed', async () => {
  const deps = await makeDeps({ responses: [() => { throw Object.assign(new Error('AccessDenied'), { name: 'AccessDeniedException' }); }] });
  const r = await handleText(deps, { userId: ME, text: 'สวัสดี' });
  assert.equal(r.path, 'error');
  assert.match(r.messages[0], /ขัดข้อง/);
  assert.equal(pushesTo(deps, OWNER).length, 1);
});
