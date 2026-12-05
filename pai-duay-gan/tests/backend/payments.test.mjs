import test from 'node:test';
import assert from 'node:assert/strict';
import { handlePaymentWebhook } from '../../backend/src/payments/webhook.js';
import { opnProvider } from '../../backend/src/payments/opn.js';
import { requestUpfrontPayment } from '../../backend/src/lib/ops.js';
import { loadSettings } from '../../backend/src/lib/settings.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME, OWNER, pushesTo, textOf, rowFor, addAssistant } from './helpers/deps.mjs';

const hook = (deps, body) => handlePaymentWebhook(new Request('https://x/webhooks/payment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), deps);
const event = (id) => ({ object: 'event', key: 'charge.complete', data: { object: 'charge', id } });

async function opnBooking(deps) {
  const s = await loadSettings(deps.repo, deps.brand);
  const b = await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), 7), line_user_id: ME }));
  const r = await requestUpfrontPayment(deps, b, s);
  return { b, p: r.payment, msgs: r.messages };
}

test('Opn webhook → charge re-fetched → booking ชำระแล้ว + assistant auto-assigned + customer told', async () => {
  const deps = await makeDeps({ settings: { payment_provider: 'opn' } });
  const { b, p, msgs } = await opnBooking(deps);
  assert.equal(p.provider, 'opn');
  assert.ok(msgs.some((m) => m.type === 'image' && m.originalContentUrl.endsWith('qr.png')), 'Opn QR image sent');
  const fon = await addAssistant(deps.repo); // added after booking → assignment happens on payment
  // webhook arrives before the charge is actually paid: nothing happens
  let res = await (await hook(deps, event(p.provider_ref))).json();
  assert.equal(res.paid, false);
  assert.equal((await deps.repo.getBooking(b.id)).status, 'confirmed');
  deps.providers.opn.pay(p.provider_ref);
  res = await (await hook(deps, event(p.provider_ref))).json();
  assert.equal(res.paid, true);
  const after = await deps.repo.getBooking(b.id);
  assert.equal(after.status, 'paid');
  assert.equal(after.received_service, 1490);
  assert.equal(after.assistant_id, fon.id);
  assert.equal(after.payment_due_at, null);
  assert.equal((await deps.repo.getPayment(p.id)).status, 'paid');
  assert.match(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), /ได้รับชำระ 1,490 บาท/);
  // replay is harmless
  res = await (await hook(deps, event(p.provider_ref))).json();
  assert.equal(res.already, true);
  assert.equal((await deps.repo.getBooking(b.id)).received_service, 1490);
});

test('Opn webhook: unknown charge, forged body and amount mismatch are ignored', async () => {
  const deps = await makeDeps({ settings: { payment_provider: 'opn' } });
  const { b, p } = await opnBooking(deps);
  assert.equal((await (await hook(deps, event('chrg_unknown'))).json()).ignored, true);
  assert.equal((await (await hook(deps, { data: { object: 'charge', id: '../../etc' } })).json()).ignored, true);
  deps.providers.opn.charges.get(p.provider_ref).amount = 1;
  deps.providers.opn.pay(p.provider_ref);
  assert.equal((await (await hook(deps, event(p.provider_ref))).json()).mismatch, true);
  assert.equal((await deps.repo.getBooking(b.id)).status, 'confirmed');
});

test('no assistant free at payment time → booking kept, owner pushed', async () => {
  const deps = await makeDeps({ settings: { payment_provider: 'opn' } });
  const { b, p } = await opnBooking(deps);
  await addAssistant(deps.repo, { status: 'paused' });
  deps.providers.opn.pay(p.provider_ref);
  await hook(deps, event(p.provider_ref));
  const after = await deps.repo.getBooking(b.id);
  assert.equal(after.status, 'paid');
  assert.equal(after.assistant_id, null);
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ยังไม่มีผู้ช่วยว่าง/);
});

test('auto-assign picks the assistant with fewest jobs that week, respecting weekday/time window and same-day jobs', async () => {
  const deps = await makeDeps();
  const date = '2030-01-09'; // Wednesday
  const busy = await addAssistant(deps.repo, { nickname: 'งานเยอะ' });
  const offDay = await addAssistant(deps.repo, { nickname: 'ไม่ว่างพุธ', weekdays: '1,2,4,5' });
  const morning = await addAssistant(deps.repo, { nickname: 'เช้าเท่านั้น', avail_from: '06:00', avail_to: '08:00' });
  const free = await addAssistant(deps.repo, { nickname: 'ว่าง', district: 'บางนา' });
  await deps.repo.createBooking(rowFor({ date: '2030-01-07', assistant_id: busy.id }));
  await deps.repo.createBooking(rowFor({ date: '2030-01-08', assistant_id: busy.id }));
  await deps.repo.createBooking(rowFor({ date: '2030-01-08', assistant_id: free.id }));
  const { autoAssign } = await import('../../backend/src/lib/ops.js');
  const s = await loadSettings(deps.repo, deps.brand);
  let b = await deps.repo.createBooking(rowFor({ date, start_time: '09:00', status: 'confirmed' }));
  b = await autoAssign(deps, b, s);
  assert.equal(b.assistant_id, free.id, `got ${b.assistant_id}; offDay=${offDay.id} morning=${morning.id}`);
});

test('payment-expiry job cancels unpaid confirmed bookings after the deadline and tells the customer', async () => {
  const deps = await makeDeps();
  const { b, p } = await opnBooking(deps);
  const keep = await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), 7), line_user_id: ME, payment_due_at: new Date(Date.now() + 3600e3).toISOString() }));
  await deps.repo.updateBooking(b.id, { payment_due_at: new Date(Date.now() - 60e3).toISOString() });
  const r = await runJob(deps, 'payment-expiry');
  assert.deepEqual(r.cancelled.map((c) => c.code), [b.code]);
  const after = await deps.repo.getBooking(b.id);
  assert.equal(after.status, 'cancelled');
  assert.equal((await deps.repo.getPayment(p.id)).status, 'expired');
  assert.equal((await deps.repo.getBooking(keep.id)).status, 'confirmed');
  assert.match(textOf(pushesTo(deps, ME).flatMap((m) => m.messages)), /ยกเลิกอัตโนมัติ/);
  assert.equal((await deps.repo.listRefunds()).length, 0, 'nothing paid, nothing to refund');
});

test('opnProvider talks to the Opn API with Basic auth, satang amounts and PromptPay source', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/charges') && init.method === 'POST') return new Response(JSON.stringify({ object: 'charge', id: 'chrg_abc', status: 'pending', source: { scannable_code: { image: { download_uri: 'https://api.omise.co/charges/chrg_abc/documents/docu_1/downloads/qr.png' } } } }));
    if (url.endsWith('/charges/chrg_abc')) return new Response(JSON.stringify({ object: 'charge', id: 'chrg_abc', status: 'successful', paid: true, amount: 149000, metadata: { payment_id: 'PAY-000001' } }));
    if (url.endsWith('/charges/chrg_abc/refunds')) return new Response(JSON.stringify({ object: 'refund', id: 'rfnd_1' }));
    return new Response(JSON.stringify({ object: 'error', code: 'not_found' }), { status: 404 });
  };
  const opn = opnProvider({ getSecretKey: async () => 'skey_test_123', fetchImpl });
  const c = await opn.createCharge({ amount: 1490, paymentId: 'PAY-000001', code: 'WJ-0001' });
  assert.equal(c.provider_ref, 'chrg_abc');
  assert.match(c.qr_image_url, /qr\.png$/);
  const form = new URLSearchParams(calls[0].init.body);
  assert.equal(form.get('amount'), '149000');
  assert.equal(form.get('currency'), 'thb');
  assert.equal(form.get('source[type]'), 'promptpay');
  assert.equal(calls[0].init.headers.Authorization, 'Basic ' + Buffer.from('skey_test_123:').toString('base64'));
  const f = await opn.fetchCharge('chrg_abc');
  assert.deepEqual([f.paid, f.amount], [true, 1490]);
  assert.equal(await opn.fetchCharge('../evil'), null);
  assert.deepEqual(await opn.refund({ provider_ref: 'chrg_abc', amount: 745 }), { ok: true, ref: 'rfnd_1' });
  assert.equal(new URLSearchParams(calls.at(-1).init.body).get('amount'), '74500');
  assert.equal((await opn.refund({ provider_ref: 'chrg_missing', amount: 1 })).ok, false);
});

test('payment page API + QR PNG are token-protected', async () => {
  const { handlePublic } = await import('../../backend/src/routes/public.js');
  const deps = await makeDeps();
  const { p } = await opnBooking(deps); // static_promptpay by default
  const get = (u) => handlePublic(new Request('https://wangjai.example' + u), deps);
  let r = await get(`/api/pay/${p.id}?t=${p.token}`);
  const body = await r.json();
  assert.deepEqual([r.status, body.amount, body.code], [200, 1490, 'WJ-0001']);
  assert.match(body.emv_payload, /^000201/);
  assert.equal(body.health_notes, undefined);
  assert.equal((await get(`/api/pay/${p.id}?t=wrong`)).status, 404);
  r = await get(`/api/pay/${p.id}/qr.png?t=${p.token}`);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer()).slice(0, 4)], [137, 80, 78, 71]);
  assert.equal((await get(`/api/pay/${p.id}/qr.png`)).status, 404);
});
