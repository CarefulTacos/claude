import test from 'node:test';
import assert from 'node:assert/strict';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME, OTHER, OWNER, pushesTo, textOf, rowFor, addAssistant } from './helpers/deps.mjs';

const tomorrow = () => addDays(bkkToday(), 1);

test('19:00 reminders: purpose-aware night-before text, once per booking, only LINE-linked', async () => {
  const deps = await makeDeps();
  const fon = await addAssistant(deps.repo);
  await deps.repo.createBooking(rowFor({ date: tomorrow(), status: 'paid', line_user_id: ME, assistant_id: fon.id, pickup_time: '07:00', fasting: 'yes' }));
  await deps.repo.createBooking(rowFor({ date: tomorrow(), status: 'paid', line_user_id: OTHER, purpose: 'วัด/ทำบุญ/ศาสนกิจ', destination: 'วัดปากน้ำ', fasting: '' }));
  await deps.repo.createBooking(rowFor({ date: tomorrow(), status: 'paid' })); // web booking, no LINE
  await deps.repo.createBooking(rowFor({ date: tomorrow(), status: 'cancelled', line_user_id: ME }));
  const r = await runJob(deps, 'reminders');
  assert.equal(r.sent.length, 2);
  const med = textOf(pushesTo(deps, ME).flatMap((m) => m.messages));
  assert.match(med, /^พรุ่งนี้ ฝน จะไปถึงบ้าน 07:00/);
  assert.match(med, /บัตรโรงพยาบาล/);
  assert.match(med, /งดน้ำงดอาหาร/);
  const temple = textOf(pushesTo(deps, OTHER).flatMap((m) => m.messages));
  assert.match(temple, /กระเป๋าสตางค์/);
  assert.doesNotMatch(temple, /บัตรโรงพยาบาล/);
  assert.equal((await runJob(deps, 'reminders')).sent.length, 0, 'not sent twice');
});

test('post-visit: extra charges (transport + overtime) with QR after the job is done; thank-you when nothing extra', async () => {
  const deps = await makeDeps();
  await deps.repo.createBooking(rowFor({ date: bkkToday(), status: 'done', line_user_id: ME, received_service: 1043, discount_pct: 30, overtime_min: 20, transport_cost: 320 }));
  await deps.repo.createBooking(rowFor({ date: bkkToday(), status: 'done', line_user_id: OTHER, received_service: 1490 }));
  const r = await runJob(deps, 'post-visit');
  assert.equal(r.sent.length, 2);
  const mine = pushesTo(deps, ME)[0].messages;
  assert.match(textOf(mine), /ค่ารถ 320 \+ เกินเวลา 200 = 520/);
  assert.match(textOf(mine), /ขอบคุณที่ให้วางใจดูแลวันนี้/);
  assert.match(textOf(mine), /ยอดส่วนเพิ่มของนัด WJ-0001: 520 บาท/);
  assert.ok(mine.some((m) => m.type === 'image'), 'QR image for the extra amount');
  const pays = await deps.repo.listPaymentsForBooking(1);
  assert.deepEqual(pays.map((p) => [p.kind, p.amount]), [['extra', 520]]);
  assert.match(textOf(pushesTo(deps, OTHER)[0].messages), /ให้คะแนน 1-5/);
  assert.equal((await runJob(deps, 'post-visit')).sent.length, 0);
});

test('07:00 digest goes to the owner with today, unpaid, unassigned, refunds', async () => {
  const deps = await makeDeps();
  await deps.repo.createBooking(rowFor({ date: bkkToday(), status: 'paid', start_time: '09:00' }));
  await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), 3), status: 'confirmed' }));
  await deps.repo.createRefund({ booking_id: 1, code: 'WJ-0001', amount: 745, status: 'to_transfer', created_at: new Date().toISOString() });
  await deps.repo.createApproval({ type: 'booking', booking_id: 2, booking_code: 'WJ-0002', reasons: ['x'], summary: 's', created_at: new Date().toISOString(), status: 'pending' });
  const r = await runJob(deps, 'digest');
  assert.equal(r.sent, true);
  const text = textOf(pushesTo(deps, OWNER)[0].messages);
  assert.match(text, /นัดวันนี้ 1/);
  assert.match(text, /รอชำระ 1: WJ-0002/);
  assert.match(text, /ยังไม่มีผู้ช่วย 2/);
  assert.match(text, /รอโอนคืน 1: WJ-0001 745/);
  assert.match(text, /รออนุมัติ 1: การจอง WJ-0002/);
});

test('follow-up 14 days before the next appointment, only if nothing is booked yet', async () => {
  const deps = await makeDeps();
  const target = addDays(bkkToday(), 14);
  await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), -20), status: 'done', next_appointment: target, line_user_id: ME, booker_phone: '0811111111' }));
  await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), -20), status: 'done', next_appointment: target, line_user_id: OTHER, booker_phone: '0822222222' }));
  await deps.repo.createBooking(rowFor({ date: target, status: 'confirmed', booker_phone: '0822222222' })); // already booked
  const r = await runJob(deps, 'followups');
  assert.equal(r.sent.length, 1);
  assert.match(textOf(pushesTo(deps, ME)[0].messages), /อีก 2 สัปดาห์/);
  assert.equal((await runJob(deps, 'followups')).sent.length, 0);
});
