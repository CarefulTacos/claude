// LINE agent loop with a scripted Bedrock client: the model's tool calls are fixed, so these tests
// check what the code does with them (rules, data, messages), not the model's wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleText } from '../../backend/src/agent/agent.js';
import { say, useTool } from '../../backend/src/agent/bedrock.js';
import { LINE_CONSENT_VERSION } from '../../backend/src/agent/policy.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME, OTHER, OWNER, pushesTo, textOf, rowFor, addAssistant, bkkIn } from './helpers/deps.mjs';

const D = addDays(bkkToday(), 5);
const bookingArgs = (over = {}) => ({
  booker_name: 'สมชาย ใจดี', booker_phone: '081-234-5678', relationship: 'ลูก', elder_name: 'แม่สมศรี', elder_age: 78,
  mobility: 'ไม้เท้า', communication: 'ปกติ', health_notes: 'ความดันสูง', emergency_phone: '0899999999',
  date: D, start_time: '09:00', pickup_address: '12 ซอยสุขุมวิท 50', district: 'คลองเตย', purpose: 'พบแพทย์/ตรวจสุขภาพ',
  destination: 'รพ.กล้วยน้ำไท', fasting: 'no', package_key: 'half', ...over,
});
const lastToolResult = (call) => {
  const last = call.messages[call.messages.length - 1];
  return last.content.find((c) => c.toolResult).toolResult;
};

test('full booking conversation → consent, booking confirmed, assistant assigned, payment QR sent', async () => {
  const deps = await makeDeps({ responses: [
    useTool('check_availability', { date: D }),
    useTool('quote_price', { package_key: 'half', district: 'คลองเตย' }),
    useTool('request_consent', {}),
    say('วันนั้นว่างค่ะ ครึ่งวัน 1,490 บาท ก่อนกรอกข้อมูลรบกวนอ่านข้อความยินยอมด้านล่างค่ะ'),
    say('ขอบคุณค่ะ ขอชื่อผู้จอง เบอร์โทร และข้อมูลสุขภาพที่ผู้ช่วยควรรู้ค่ะ'),
    useTool('create_booking', bookingArgs()),
    (input) => useTool('create_payment', { code: lastToolResult(input).content[0].json.booking.code }),
    say('จองเรียบร้อยค่ะ ส่ง QR ชำระเงินให้แล้ว'),
  ] });
  const fon = await addAssistant(deps.repo);

  let r = await handleText(deps, { userId: ME, text: `อยากจองพาแม่ไปโรงพยาบาลวันที่ ${D}` });
  assert.equal(r.path, 'model');
  assert.match(r.messages[0], /ยินยอม/, 'consent text appended by code');
  assert.match(r.messages[0], /ข้อมูลสุขภาพ/);
  const call0 = deps.bedrock.calls[0];
  assert.equal(call0.modelId, 'test-inference-profile');
  assert.deepEqual(call0.guardrailConfig, { guardrailIdentifier: 'gr-test', guardrailVersion: '1', trace: 'disabled' });
  assert.ok(call0.toolConfig.tools.some((t) => t.toolSpec.name === 'create_booking'));
  assert.equal(lastToolResult(deps.bedrock.calls[1]).content[0].json.available, true);
  assert.equal(lastToolResult(deps.bedrock.calls[2]).content[0].json.total, 1490);

  r = await handleText(deps, { userId: ME, text: 'ยินยอมค่ะ' });
  const consentCall = deps.bedrock.calls[4];
  assert.match(consentCall.messages.at(-1).content[0].text, /ผู้ใช้ให้ความยินยอมครบแล้ว/);
  assert.equal(consentCall.messages.length, 3, 'previous turn remembered (user, assistant, user)');

  r = await handleText(deps, { userId: ME, text: 'สมชาย 0812345678 แม่ชื่อสมศรี 78 ปี ใช้ไม้เท้า ความดันสูง' });
  const [b] = await deps.repo.listBookingsByLineUser(ME);
  assert.ok(b, 'booking created and linked to this LINE user');
  assert.equal(b.status, 'confirmed');
  assert.equal(b.channel, 'line');
  assert.equal(b.booker_phone, '0812345678');
  assert.equal(b.consent_version, LINE_CONSENT_VERSION);
  assert.match(b.consent_text, /ข้อมูลสุขภาพ/);
  assert.equal(b.assistant_id, fon.id, 'auto-assigned');
  assert.ok(b.payment_due_at, 'payment deadline started');
  const [p] = await deps.repo.listPaymentsForBooking(b.id);
  assert.equal(p.amount, 1490);
  assert.equal(p.status, 'pending');
  assert.equal(p.provider, 'static_promptpay');
  assert.match(p.emv_payload, /^000201010212/);
  const img = r.messages.find((m) => m.type === 'image');
  assert.ok(img && img.originalContentUrl.startsWith(`https://wangjai.example/api/pay/${p.id}/qr.png?t=`), 'QR image sent');
  assert.match(textOf(r.messages), /pay\.html\?p=PAY-/);
  assert.match(textOf(r.messages), /1,490 บาท/);
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /จองผ่าน LINE WJ-0001/, 'owner informed');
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

test('cancel within 24h → 50% refund, needs explicit confirmation, auto-refund under the limit', async () => {
  const deps = await makeDeps({ responses: [
    useTool('cancel_booking', { code: 'WJ-0001', confirm: true }), // model tries to skip the preview
    say('ยกเลิกตอนนี้จะได้คืน 745 บาท พิมพ์ "ยืนยันยกเลิก" ถ้าต้องการค่ะ'),
    useTool('cancel_booking', { code: 'WJ-0001', confirm: true }),
    say('ยกเลิกแล้วค่ะ คืนเงิน 745 บาทอัตโนมัติ'),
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
  assert.equal(done.refund_status, 'refunded_automatically');
  const b = await deps.repo.getBooking(1);
  assert.equal(b.status, 'cancelled');
  assert.equal(b.cancelled_by, 'customer');
  assert.equal(b.refund_paid, 745);
  assert.deepEqual(deps.providers.opn.refunds, [{ provider_ref: 'chrg_test_paid', amount: 745 }]);
  const [ref] = await deps.repo.listRefunds();
  assert.equal(ref.status, 'auto_done');
});

test('refund above auto_refund_limit is queued for the owner, not executed', async () => {
  const deps = await makeDeps({ settings: { auto_refund_limit: 500 }, responses: [
    useTool('cancel_booking', { code: 'WJ-0001' }), say('คืน 745 บาท ยืนยันไหมคะ'),
    useTool('cancel_booking', { code: 'WJ-0001', confirm: true }), say('ยกเลิกแล้วค่ะ'),
  ] });
  await paidBookingWithin24h(deps);
  await handleText(deps, { userId: ME, text: 'ยกเลิก WJ-0001' });
  await handleText(deps, { userId: ME, text: 'ยืนยัน' });
  const res = lastToolResult(deps.bedrock.calls[3]).content[0].json;
  assert.equal(res.refund_status, 'queued_for_owner');
  assert.deepEqual(deps.providers.opn.refunds, []);
  const [ref] = await deps.repo.listRefunds({ status: 'pending_owner' });
  assert.equal(ref.amount, 745);
  assert.match(ref.note, /เกินวงเงิน/);
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /รอคืนเงิน WJ-0001 745/);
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
    useTool('create_booking', bookingArgs({ discount_pct: 50, use_launch_promo: false })), say('จองแล้วค่ะ ราคาปกติ'),
    useTool('create_booking', bookingArgs({ booker_phone: '0899990000', discount_pct: 50, use_launch_promo: true })), say('จองแล้วค่ะ'),
  ] });
  const conv = await deps.repo.getConversation(ME);
  conv.state.consent = { version: LINE_CONSENT_VERSION, at: new Date().toISOString(), text: 'x' };
  await deps.repo.saveConversation(ME, conv);
  await handleText(deps, { userId: ME, text: 'ขอลด 50% ได้ไหม' });
  await handleText(deps, { userId: ME, text: 'งั้นใช้โปรเปิดตัว' });
  const [b1, b2] = await deps.repo.listBookingsByLineUser(ME);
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
