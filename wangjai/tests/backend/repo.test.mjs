// Repository contract: the same tests run against the in-memory and the DynamoDB implementation
// (the latter on a fake DocumentClient, since DynamoDB Local needs Docker/Java downloads that are
// not available here). Plus key-design checks on the DynamoDB items.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryRepo } from '../../backend/src/repo/memory.js';
import { dynamoRepo } from '../../backend/src/repo/dynamo.js';
import { fakeDynamo } from './helpers/fake-dynamo.mjs';
import { rowFor } from './helpers/deps.mjs';

const impls = {
  memory: () => ({ repo: memoryRepo({ prefix: 'WJ' }) }),
  dynamodb: () => { const db = fakeDynamo(); return { repo: dynamoRepo(db, 'test-table', { prefix: 'WJ' }), db }; },
};

for (const [name, make] of Object.entries(impls)) {
  test(`${name}: settings round-trip`, async () => {
    const { repo } = make();
    assert.equal(await repo.getSettings(), null);
    await repo.saveSettings({ max_per_day: 3, packages: [{ key: 'half' }] });
    assert.deepEqual(await repo.getSettings(), { max_per_day: 3, packages: [{ key: 'half' }] });
  });

  test(`${name}: booking ids, codes and capacity`, async () => {
    const { repo } = make();
    const a = await repo.createBooking(rowFor({ date: '2030-01-10' }), { maxPerDay: 2 });
    const b = await repo.createBooking(rowFor({ date: '2030-01-10' }), { maxPerDay: 2 });
    assert.equal(a.code, 'WJ-0001');
    assert.equal(b.code, 'WJ-0002');
    assert.equal(await repo.createBooking(rowFor({ date: '2030-01-10' }), { maxPerDay: 2 }), null, 'third on a full day');
    assert.ok(await repo.createBooking(rowFor({ date: '2030-01-10' })), 'no maxPerDay = no check (admin)');
    assert.deepEqual(await repo.activeCountsByDate('2030-01-01', '2030-01-31'), { '2030-01-10': 3 });
    // cancel frees a slot
    const c = await repo.updateBooking(a.id, { status: 'cancelled' });
    assert.equal(c.status, 'cancelled');
    assert.deepEqual(await repo.activeCountsByDate('2030-01-01', '2030-01-31'), { '2030-01-10': 2 });
    // un-cancel into a full day is refused with maxPerDay, allowed without
    assert.equal(await repo.updateBooking(a.id, { status: 'confirmed' }, { maxPerDay: 2 }), null);
    assert.equal((await repo.getBooking(a.id)).status, 'cancelled');
    // move to another date with capacity
    const moved = await repo.updateBooking(b.id, { date: '2030-01-11' }, { maxPerDay: 1 });
    assert.equal(moved.date, '2030-01-11');
    assert.equal(await repo.updateBooking(a.id, { status: 'confirmed', date: '2030-01-11' }, { maxPerDay: 1 }), null);
    assert.deepEqual(await repo.activeCountsByDate('2030-01-01', '2030-01-31'), { '2030-01-10': 1, '2030-01-11': 1 });
    // non-capacity update and code is immutable
    const u = await repo.updateBooking(b.id, { internal_notes: 'x', code: 'HACK' });
    assert.equal(u.code, 'WJ-0002');
    assert.equal(u.internal_notes, 'x');
    assert.equal(await repo.updateBooking(999, { internal_notes: 'x' }), null);
  });

  test(`${name}: optimistic expect guard`, async () => {
    const { repo } = make();
    const b = await repo.createBooking(rowFor());
    assert.equal(await repo.updateBooking(b.id, { assistant_id: 5 }, { expect: { assistant_id: 7 } }), null);
    assert.equal((await repo.updateBooking(b.id, { assistant_id: 5 }, { expect: { assistant_id: null } })).assistant_id, 5);
  });

  test(`${name}: list ranges, sort and LINE user`, async () => {
    const { repo } = make();
    await repo.createBooking(rowFor({ date: '2030-02-02', start_time: '10:00' }));
    await repo.createBooking(rowFor({ date: '2030-02-01', start_time: '09:00', line_user_id: 'Uabc' }));
    await repo.createBooking(rowFor({ date: '2030-02-02', start_time: '08:00', line_user_id: 'Uabc' }));
    await repo.createBooking(rowFor({ date: '2030-03-01' }));
    assert.deepEqual((await repo.listBookings()).map((b) => b.code), ['WJ-0002', 'WJ-0003', 'WJ-0001', 'WJ-0004']);
    assert.deepEqual((await repo.listBookings({ from: '2030-02-02', to: '2030-02-28' })).map((b) => b.code), ['WJ-0003', 'WJ-0001']);
    assert.deepEqual((await repo.listBookingsByLineUser('Uabc')).map((b) => b.code), ['WJ-0002', 'WJ-0003']);
    assert.deepEqual(await repo.listBookingsByLineUser('Unone'), []);
  });

  test(`${name}: assistants, expenses, audit`, async () => {
    const { repo } = make();
    const a = await repo.createAssistant({ nickname: 'ฝน', status: 'active' });
    assert.equal((await repo.updateAssistant(a.id, { nickname: 'ฝนใหม่' })).nickname, 'ฝนใหม่');
    assert.equal(await repo.updateAssistant(99, { nickname: 'x' }), null);
    assert.equal((await repo.listAssistants()).length, 1);
    await repo.deleteAssistant(a.id);
    assert.equal(await repo.getAssistant(a.id), null);
    const e1 = await repo.createExpense({ date: '2030-01-05', item: 'a', category: 'ประกัน', amount: 100 });
    await repo.createExpense({ date: '2030-02-05', item: 'b', category: 'ประกัน', amount: 200 });
    assert.deepEqual((await repo.listExpenses({ from: '2030-01-01', to: '2030-01-31' })).map((e) => e.item), ['a']);
    assert.deepEqual((await repo.listExpenses()).map((e) => e.item), ['b', 'a']);
    assert.equal((await repo.updateExpense(e1.id, { amount: 150 })).amount, 150);
    await repo.deleteExpense(e1.id);
    assert.equal(await repo.getExpense(e1.id), null);
    await repo.addAudit({ at: '2030-01-01T00:00:00.000Z', actor: 'admin', booking_id: 1, action: 'create', detail: 'one' });
    await repo.addAudit({ at: '2030-01-01T00:00:01.000Z', actor: 'admin', booking_id: 1, action: 'status', detail: 'two' });
    await repo.addAudit({ at: '2030-01-01T00:00:02.000Z', actor: 'admin', booking_id: null, action: 'settings', detail: 'g' });
    assert.deepEqual((await repo.listAudit(1)).map((x) => x.detail), ['two', 'one']);
    assert.deepEqual((await repo.listAuditSince('2030-01-01T00:00:01.000Z')).map((x) => x.detail), ['two', 'g']);
  });

  test(`${name}: rate limits, conversations, idempotency`, async () => {
    const { repo } = make();
    assert.equal(await repo.rateHit('login', 'h', 900, 1, 9999999999), 1);
    assert.equal(await repo.rateHit('login', 'h', 900, 1, 9999999999), 2);
    assert.equal(await repo.ratePeek('login', 'h', 900), 2);
    await repo.rateClear('login', 'h');
    assert.equal(await repo.ratePeek('login', 'h', 900), 0);
    assert.deepEqual(await repo.getConversation('U1'), { turns: [], state: {} });
    await repo.saveConversation('U1', { turns: [{ role: 'user', text: 'hi' }], state: { consent: { version: 'v' } } });
    assert.deepEqual(await repo.getConversation('U1'), { turns: [{ role: 'user', text: 'hi' }], state: { consent: { version: 'v' } } });
    assert.equal(await repo.onceOnly('ev1'), true);
    assert.equal(await repo.onceOnly('ev1'), false);
  });

  test(`${name}: payments and refunds`, async () => {
    const { repo } = make();
    const p = await repo.createPayment({ booking_id: 3, kind: 'upfront', amount: 1490, status: 'pending', created_at: '2030-01-01T00:00:00Z', provider_ref: null });
    assert.match(p.id, /^PAY-\d{6}$/);
    await repo.updatePayment(p.id, { provider_ref: 'chrg_1' });
    assert.equal((await repo.findPaymentByRef('chrg_1')).id, p.id);
    assert.equal(await repo.findPaymentByRef('chrg_none'), null);
    assert.equal((await repo.updatePayment(p.id, { status: 'paid' }, { status: 'pending' })).status, 'paid');
    assert.equal(await repo.updatePayment(p.id, { status: 'paid' }, { status: 'pending' }), null, 'second mark-paid is a no-op');
    assert.equal((await repo.listPaymentsForBooking(3)).length, 1);
    const r = await repo.createRefund({ booking_id: 3, amount: 745, status: 'pending_approval', created_at: '2030-01-02T00:00:00Z' });
    assert.equal((await repo.listRefunds({ status: 'pending_approval' })).length, 1);
    await repo.updateRefund(r.id, { status: 'manual_done' });
    assert.equal((await repo.listRefunds({ status: 'pending_approval' })).length, 0);
  });
}

test('dynamodb key design', async () => {
  const { repo, db } = impls.dynamodb();
  const b = await repo.createBooking(rowFor({ date: '2030-01-10', line_user_id: 'Uabc' }), { maxPerDay: 3 });
  const item = db.items.get(`BOOKING#000000001\u0000META`);
  assert.equal(item.GSI1PK, 'BOOKING');
  assert.equal(item.GSI1SK, '2030-01-10#000000001');
  assert.equal(item.GSI2PK, 'LINEUSER#Uabc');
  assert.equal(db.items.get('DAY#2030-01-10\u0000COUNT').n, 1);
  assert.equal(db.items.get('COUNTER\u0000booking').n, 1);
  // the booking write and the day counter are one transaction
  const tx = db.log.find((x) => x.name === 'TransactWriteCommand');
  assert.equal(tx.input.TransactItems.length, 2);
  assert.match(tx.input.TransactItems[1].Update.ConditionExpression, /n < :max/);
  // date change moves the day count
  await repo.updateBooking(b.id, { date: '2030-01-12' });
  assert.equal(db.items.get('DAY#2030-01-10\u0000COUNT').n, 0);
  assert.equal(db.items.get('DAY#2030-01-12\u0000COUNT').n, 1);
  assert.equal(db.items.get(`BOOKING#000000001\u0000META`).GSI1SK, '2030-01-12#000000001');
  // conversation + rate-limit items carry a TTL
  await repo.saveConversation('U1', { turns: [], state: {} });
  const conv = db.items.get('CONV#U1\u0000STATE');
  assert.ok(conv.ttl > Date.now() / 1000 + 29 * 86400 && conv.ttl < Date.now() / 1000 + 31 * 86400);
  await repo.rateHit('booking', 'h', 3600, 1, 12345);
  assert.equal([...db.items.values()].find((x) => x.PK === 'RL#booking#h').ttl, 12345);
  // no full-table scans anywhere
  assert.ok(!db.log.some((x) => x.name === 'ScanCommand'));
});

test('dynamodb: a stale version is retried, not overwritten', async () => {
  const { repo, db } = impls.dynamodb();
  const b = await repo.createBooking(rowFor());
  // Simulate another writer bumping the version between our read and write once.
  const realSend = db.send.bind(db);
  let bumped = false;
  db.send = async (cmd) => {
    if (!bumped && cmd.constructor.name === 'TransactWriteCommand' && cmd.input.TransactItems[0].Put) {
      bumped = true;
      const key = `BOOKING#000000001\u0000META`;
      const it = db.items.get(key); it.version += 1; it.internal_notes = 'other writer';
    }
    return realSend(cmd);
  };
  const u = await repo.updateBooking(b.id, { review_score: 5 });
  assert.equal(u.review_score, 5);
  assert.equal(u.internal_notes, 'other writer', 'kept the concurrent change');
});
