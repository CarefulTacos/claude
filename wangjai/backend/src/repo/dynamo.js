// DynamoDB single-table repository (AWS SDK v3 DocumentClient). Same contract as memory.js.
//
// Key design (table: PK, SK; GSI1: GSI1PK, GSI1SK; GSI2: GSI2PK, GSI2SK; TTL attribute: ttl)
//   settings     PK=SETTINGS              SK=app
//   counters     PK=COUNTER               SK=<name>                 n (atomic ADD)
//   booking      PK=BOOKING#<id9>         SK=META     GSI1=BOOKING / <date>#<id9>     GSI2=LINEUSER#<uid> / <date>#<id9>
//   day count    PK=DAY#<date>            SK=COUNT    GSI1=DAY / <date>              n = non-cancelled bookings that day
//   audit        PK=BOOKING#<id9>|AUDIT#GLOBAL  SK=AUDIT#<iso>#<rand>  GSI1=AUDIT / <iso>#<rand>
//   assistant    PK=ASSISTANT#<id9>       SK=META     GSI1=ASSISTANT / <id9>
//   expense      PK=EXPENSE#<id9>         SK=META     GSI1=EXPENSE / <date>#<id9>
//   payment      PK=PAYMENT#<id>          SK=META     GSI1=BOOKINGPAY#<id9> / <created>  GSI2=PAYREF#<provider ref> / P
//   refund       PK=REFUND#<id>           SK=META     GSI1=REFUND / <created>
//   approval     PK=APPROVAL#<id>         SK=META     GSI1=APPROVAL / <created>#<id>   (rev = optimistic version)
//   rate limit   PK=RL#<bucket>#<hash>    SK=W#<window>               count, ttl
//   LINE chat    PK=CONV#<uid>            SK=STATE                    turns, state, ttl (30 days)
//   agent turn   PK=TURN#<turnId>         SK=STATE                    state, effects, transcript, version, ttl (1 day)
//   chat log     PK=CHATLOG#<YYYY-MM-DD>  SK=<iso>#<ref>              one LINE reply, for the nightly auditor, ttl (35 days)
//   audit report PK=AUDITREPORT           SK=<YYYY-MM-DD>             nightly auditor result
//   record       PK=REC#<type>            SK=<id>                     training, application, … (optional ttl)
//   idempotency  PK=ONCE#<key>            SK=ONCE                     ttl
// Capacity is enforced with the DAY item inside the same transaction as the booking write, so two
// bookings racing for the last slot cannot both succeed.
import {
  GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand, TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { bookingCode, isActive, sortBookings, CONVERSATION_TTL_DAYS, TURN_TTL_SEC, CHATLOG_TTL_DAYS } from './contract.js';

const pad = (n) => String(n).padStart(9, '0');
const KEY_ATTRS = ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'ttl', 'entity'];
const strip = (item) => {
  if (!item) return null;
  const out = { ...item };
  for (const k of KEY_ATTRS) delete out[k];
  return out;
};
const bookingKeys = (b) => ({
  PK: `BOOKING#${pad(b.id)}`, SK: 'META', entity: 'booking',
  GSI1PK: 'BOOKING', GSI1SK: `${b.date}#${pad(b.id)}`,
  ...(b.line_user_id ? { GSI2PK: `LINEUSER#${b.line_user_id}`, GSI2SK: `${b.date}#${pad(b.id)}` } : {}),
});
const isConditionFail = (err) => err && (err.name === 'ConditionalCheckFailedException' || err.name === 'TransactionCanceledException');

export function dynamoRepo(doc, table, { prefix = 'WJ' } = {}) {
  const T = table;
  const send = (c) => doc.send(c);

  async function queryAll(input) {
    const out = [];
    let ExclusiveStartKey;
    do {
      const r = await send(new QueryCommand({ TableName: T, ...input, ExclusiveStartKey }));
      out.push(...(r.Items || []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return out;
  }
  const gsi1 = (pk, from, to) => queryAll(from == null
    ? { IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :pk', ExpressionAttributeValues: { ':pk': pk } }
    : { IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :a AND :b', ExpressionAttributeValues: { ':pk': pk, ':a': from, ':b': to } });

  async function nextId(name) {
    const r = await send(new UpdateCommand({
      TableName: T, Key: { PK: 'COUNTER', SK: name }, UpdateExpression: 'ADD n :one',
      ExpressionAttributeValues: { ':one': 1 }, ReturnValues: 'UPDATED_NEW',
    }));
    return Number(r.Attributes.n);
  }
  const dayUpdate = (date, delta, maxPerDay) => ({
    Update: {
      TableName: T, Key: { PK: `DAY#${date}`, SK: 'COUNT' },
      UpdateExpression: 'SET GSI1PK = :g, GSI1SK = :d ADD n :delta',
      ...(maxPerDay != null && delta > 0 ? { ConditionExpression: 'attribute_not_exists(n) OR n < :max' } : {}),
      ExpressionAttributeValues: { ':g': 'DAY', ':d': date, ':delta': delta, ...(maxPerDay != null && delta > 0 ? { ':max': maxPerDay } : {}) },
    },
  });
  async function getItem(PK, SK) {
    const r = await send(new GetCommand({ TableName: T, Key: { PK, SK }, ConsistentRead: true }));
    return r.Item || null;
  }
  const getEntity = async (prefix, id) => strip(await getItem(`${prefix}#${pad(id)}`, 'META'));

  return {
    kind: 'dynamodb',
    async getSettings() { const it = await getItem('SETTINGS', 'app'); return it ? it.data : null; },
    async saveSettings(s) { await send(new PutCommand({ TableName: T, Item: { PK: 'SETTINGS', SK: 'app', entity: 'settings', data: s } })); },

    async createBooking(row, { maxPerDay } = {}) {
      const id = await nextId('booking');
      const b = { ...row, id, code: bookingCode(id, prefix), version: 1 };
      const items = [{ Put: { TableName: T, Item: { ...b, ...bookingKeys(b) }, ConditionExpression: 'attribute_not_exists(PK)' } }];
      if (isActive(b)) items.push(dayUpdate(b.date, 1, maxPerDay));
      try {
        await send(new TransactWriteCommand({ TransactItems: items }));
      } catch (err) {
        if (isConditionFail(err)) return null; // day full (the id stays unused)
        throw err;
      }
      return b;
    },
    async getBooking(id) { return getEntity('BOOKING', id); },
    async updateBooking(id, set, { maxPerDay, expect } = {}) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const old = await getEntity('BOOKING', id);
        if (!old) return null;
        if (expect) for (const [k, v] of Object.entries(expect)) if ((old[k] ?? null) !== (v ?? null)) return null;
        const next = { ...old, ...set, id: old.id, code: old.code, version: (old.version || 0) + 1 };
        const items = [{ Put: {
          TableName: T, Item: { ...next, ...bookingKeys(next) },
          ConditionExpression: 'version = :v', ExpressionAttributeValues: { ':v': old.version || 0 },
        } }];
        const was = isActive(old), now = isActive(next);
        if (old.date === next.date) {
          if (was !== now) items.push(dayUpdate(next.date, now ? 1 : -1, maxPerDay));
        } else {
          if (was) items.push(dayUpdate(old.date, -1));
          if (now) items.push(dayUpdate(next.date, 1, maxPerDay));
        }
        try {
          await send(new TransactWriteCommand({ TransactItems: items }));
          return next;
        } catch (err) {
          if (!isConditionFail(err)) throw err;
          // Which condition failed? Re-read: if the version moved, retry; otherwise the day is full.
          const again = await getEntity('BOOKING', id);
          if (again && (again.version || 0) === (old.version || 0)) return null;
        }
      }
      throw new Error('booking update kept conflicting');
    },
    async listBookings({ from, to } = {}) {
      const items = from || to ? await gsi1('BOOKING', `${from || '0000-00-00'}#`, `${to || '9999-99-99'}#~`) : await gsi1('BOOKING');
      return sortBookings(items.map(strip));
    },
    async listBookingsByLineUser(userId) {
      if (!userId) return [];
      const items = await queryAll({ IndexName: 'GSI2', KeyConditionExpression: 'GSI2PK = :pk', ExpressionAttributeValues: { ':pk': `LINEUSER#${userId}` } });
      return sortBookings(items.map(strip));
    },
    async activeCountsByDate(from, to) {
      const out = {};
      for (const it of await gsi1('DAY', from, to)) if (it.n > 0) out[it.GSI1SK] = Number(it.n);
      return out;
    },

    async listAssistants() { return (await gsi1('ASSISTANT')).map(strip).sort((a, b) => a.id - b.id); },
    async getAssistant(id) { return getEntity('ASSISTANT', id); },
    async createAssistant(row) {
      const id = await nextId('assistant');
      const a = { ...row, id };
      await send(new PutCommand({ TableName: T, Item: { ...a, PK: `ASSISTANT#${pad(id)}`, SK: 'META', entity: 'assistant', GSI1PK: 'ASSISTANT', GSI1SK: pad(id) } }));
      return a;
    },
    async updateAssistant(id, row) {
      const old = await getEntity('ASSISTANT', id);
      if (!old) return null;
      const a = { ...old, ...row, id: old.id };
      await send(new PutCommand({ TableName: T, Item: { ...a, PK: `ASSISTANT#${pad(a.id)}`, SK: 'META', entity: 'assistant', GSI1PK: 'ASSISTANT', GSI1SK: pad(a.id) } }));
      return a;
    },
    async deleteAssistant(id) { await send(new DeleteCommand({ TableName: T, Key: { PK: `ASSISTANT#${pad(id)}`, SK: 'META' } })); },

    async listExpenses({ from, to } = {}) {
      const items = from || to ? await gsi1('EXPENSE', `${from || '0000-00-00'}#`, `${to || '9999-99-99'}#~`) : await gsi1('EXPENSE');
      return items.map(strip).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
    },
    async getExpense(id) { return getEntity('EXPENSE', id); },
    async createExpense(row) {
      const id = await nextId('expense');
      const e = { ...row, id };
      await send(new PutCommand({ TableName: T, Item: { ...e, PK: `EXPENSE#${pad(id)}`, SK: 'META', entity: 'expense', GSI1PK: 'EXPENSE', GSI1SK: `${e.date}#${pad(id)}` } }));
      return e;
    },
    async updateExpense(id, row) {
      const old = await getEntity('EXPENSE', id);
      if (!old) return null;
      const e = { ...old, ...row, id: old.id };
      await send(new PutCommand({ TableName: T, Item: { ...e, PK: `EXPENSE#${pad(e.id)}`, SK: 'META', entity: 'expense', GSI1PK: 'EXPENSE', GSI1SK: `${e.date}#${pad(e.id)}` } }));
      return e;
    },
    async deleteExpense(id) { await send(new DeleteCommand({ TableName: T, Key: { PK: `EXPENSE#${pad(id)}`, SK: 'META' } })); },

    async addAudit(entry) {
      const sk = `${entry.at}#${Math.random().toString(36).slice(2, 10)}`;
      const PK = entry.booking_id ? `BOOKING#${pad(entry.booking_id)}` : 'AUDIT#GLOBAL';
      await send(new PutCommand({ TableName: T, Item: { ...entry, PK, SK: `AUDIT#${sk}`, entity: 'audit', GSI1PK: 'AUDIT', GSI1SK: sk } }));
    },
    async listAudit(bookingId, limit = 50) {
      const r = await send(new QueryCommand({
        TableName: T, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)',
        ExpressionAttributeValues: { ':pk': `BOOKING#${pad(bookingId)}`, ':p': 'AUDIT#' }, ScanIndexForward: false, Limit: limit,
      }));
      return (r.Items || []).map(({ at, actor, action, detail }) => ({ at, actor, action, detail }));
    },
    async listAuditSince(iso) { return (await gsi1('AUDIT', iso, '9999')).map(strip); },

    async rateHit(bucket, key, win, add, ttl) {
      const r = await send(new UpdateCommand({
        TableName: T, Key: { PK: `RL#${bucket}#${key}`, SK: `W#${win}` }, UpdateExpression: 'SET #ttl = :ttl ADD #c :add',
        ExpressionAttributeNames: { '#ttl': 'ttl', '#c': 'count' }, ExpressionAttributeValues: { ':ttl': ttl, ':add': add }, ReturnValues: 'UPDATED_NEW',
      }));
      return Number(r.Attributes.count);
    },
    async ratePeek(bucket, key, win) { const it = await getItem(`RL#${bucket}#${key}`, `W#${win}`); return it ? Number(it.count) : 0; },
    async rateClear(bucket, key) {
      const items = await queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `RL#${bucket}#${key}` } });
      for (const it of items) await send(new DeleteCommand({ TableName: T, Key: { PK: it.PK, SK: it.SK } }));
    },

    async getConversation(userId) {
      const it = await getItem(`CONV#${userId}`, 'STATE');
      if (!it || (it.ttl && it.ttl * 1000 < Date.now())) return { turns: [], state: {} };
      return { turns: it.turns || [], state: it.state || {} };
    },
    async saveConversation(userId, conv) {
      await send(new PutCommand({ TableName: T, Item: {
        PK: `CONV#${userId}`, SK: 'STATE', entity: 'conversation', turns: conv.turns, state: conv.state,
        ttl: Math.floor(Date.now() / 1000) + CONVERSATION_TTL_DAYS * 86400,
      } }));
    },

    async getTurn(turnId) {
      const it = await getItem(`TURN#${turnId}`, 'STATE');
      return it ? strip(it) : null;
    },
    async saveTurn(turn, { expectVersion = null } = {}) {
      const n = { ...turn, version: (expectVersion || 0) + 1 };
      try {
        await send(new PutCommand({
          TableName: T, Item: { ...n, PK: `TURN#${turn.turnId}`, SK: 'STATE', entity: 'turn', ttl: Math.floor(Date.now() / 1000) + TURN_TTL_SEC },
          ...(expectVersion == null
            ? { ConditionExpression: 'attribute_not_exists(PK)' }
            : { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': expectVersion } }),
        }));
      } catch (err) {
        if (isConditionFail(err)) return null;
        throw err;
      }
      return n;
    },
    async addChatLog(entry) {
      await send(new PutCommand({ TableName: T, Item: {
        ...entry, PK: `CHATLOG#${entry.date}`, SK: `${entry.at}#${entry.ref}`, entity: 'chatlog',
        ttl: Math.floor(Date.now() / 1000) + CHATLOG_TTL_DAYS * 86400,
      } }));
    },
    async listChatLogs(date) {
      return (await queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `CHATLOG#${date}` } })).map(strip);
    },
    async saveAuditReport(date, report) {
      await send(new PutCommand({ TableName: T, Item: { ...report, date, PK: 'AUDITREPORT', SK: date, entity: 'auditreport', ttl: Math.floor(Date.now() / 1000) + 400 * 86400 } }));
    },
    async getAuditReport(date) { return strip(await getItem('AUDITREPORT', date)); },

    async getRecord(type, id) { return strip(await getItem(`REC#${type}`, String(id))); },
    async putRecord(type, id, obj, { ttlDays, expectVersion } = {}) {
      const version = (Number(obj.version) || 0) + 1;
      const Item = { ...obj, id: String(id), version, PK: `REC#${type}`, SK: String(id), entity: `rec:${type}`, ...(ttlDays ? { ttl: Math.floor(Date.now() / 1000) + ttlDays * 86400 } : {}) };
      try {
        await send(new PutCommand({
          TableName: T, Item,
          ...(expectVersion === undefined ? {} : expectVersion === null
            ? { ConditionExpression: 'attribute_not_exists(PK)' }
            : { ConditionExpression: 'version = :v', ExpressionAttributeValues: { ':v': expectVersion } }),
        }));
      } catch (err) { if (err.name === 'ConditionalCheckFailedException') return null; throw err; }
      return strip(Item);
    },
    async listRecords(type) {
      return (await queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `REC#${type}` } })).map(strip);
    },
    async deleteRecord(type, id) { await send(new DeleteCommand({ TableName: T, Key: { PK: `REC#${type}`, SK: String(id) } })); },

    async createPayment(p) {
      const id = `PAY-${String(await nextId('payment')).padStart(6, '0')}`;
      const x = { ...p, id };
      await send(new PutCommand({ TableName: T, Item: paymentItem(x) }));
      return x;
    },
    async getPayment(id) { return strip(await getItem(`PAYMENT#${id}`, 'META')); },
    async updatePayment(id, set, expect) {
      const old = await this.getPayment(id);
      if (!old) return null;
      if (expect) for (const [k, v] of Object.entries(expect)) if ((old[k] ?? null) !== (v ?? null)) return null;
      const x = { ...old, ...set, rev: (old.rev || 0) + 1 };
      try {
        await send(new PutCommand({ TableName: T, Item: paymentItem(x), ConditionExpression: 'attribute_not_exists(rev) OR rev = :r', ExpressionAttributeValues: { ':r': old.rev || 0 } }));
      } catch (err) { if (isConditionFail(err)) return null; throw err; }
      return x;
    },
    async findPaymentByRef(ref) {
      if (!ref) return null;
      const items = await queryAll({ IndexName: 'GSI2', KeyConditionExpression: 'GSI2PK = :pk', ExpressionAttributeValues: { ':pk': `PAYREF#${ref}` } });
      return items.length ? this.getPayment(items[0].id) : null;
    },
    async listPaymentsForBooking(bookingId) { return (await gsi1(`BOOKINGPAY#${pad(bookingId)}`)).map(strip); },

    async createRefund(r) {
      const id = `REF-${String(await nextId('refund')).padStart(6, '0')}`;
      const x = { ...r, id };
      await send(new PutCommand({ TableName: T, Item: { ...x, PK: `REFUND#${id}`, SK: 'META', entity: 'refund', GSI1PK: 'REFUND', GSI1SK: x.created_at } }));
      return x;
    },
    async updateRefund(id, set) {
      const old = strip(await getItem(`REFUND#${id}`, 'META'));
      if (!old) return null;
      const x = { ...old, ...set };
      await send(new PutCommand({ TableName: T, Item: { ...x, PK: `REFUND#${id}`, SK: 'META', entity: 'refund', GSI1PK: 'REFUND', GSI1SK: x.created_at } }));
      return x;
    },
    async listRefunds({ status } = {}) { return (await gsi1('REFUND')).map(strip).filter((r) => !status || r.status === status); },

    async createApproval(a) {
      const id = `APR-${String(await nextId('approval')).padStart(6, '0')}`;
      const x = { ...a, id, rev: 1 };
      await send(new PutCommand({ TableName: T, Item: approvalItem(x), ConditionExpression: 'attribute_not_exists(PK)' }));
      return strip(x);
    },
    async getApproval(id) { return strip(await getItem(`APPROVAL#${id}`, 'META')); },
    async updateApproval(id, set, expect) {
      const old = await this.getApproval(id);
      if (!old) return null;
      if (expect) for (const [k, v] of Object.entries(expect)) if ((old[k] ?? null) !== (v ?? null)) return null;
      const x = { ...old, ...set, rev: (old.rev || 0) + 1 };
      try {
        // Conditional on the revision we read: two owners pressing "approve" at once cannot both win.
        await send(new PutCommand({ TableName: T, Item: approvalItem(x), ConditionExpression: 'rev = :r', ExpressionAttributeValues: { ':r': old.rev || 0 } }));
      } catch (err) { if (isConditionFail(err)) return null; throw err; }
      return x;
    },
    async listApprovals({ status, bookingId } = {}) {
      return (await gsi1('APPROVAL')).map(strip).filter((a) => (!status || a.status === status) && (bookingId == null || a.booking_id === bookingId));
    },

    async onceOnly(key, ttlSec = 7 * 86400) {
      try {
        await send(new PutCommand({ TableName: T, Item: { PK: `ONCE#${key}`, SK: 'ONCE', ttl: Math.floor(Date.now() / 1000) + ttlSec }, ConditionExpression: 'attribute_not_exists(PK)' }));
        return true;
      } catch (err) { if (isConditionFail(err)) return false; throw err; }
    },
  };

  function approvalItem(x) {
    return { ...x, PK: `APPROVAL#${x.id}`, SK: 'META', entity: 'approval', GSI1PK: 'APPROVAL', GSI1SK: `${x.created_at}#${x.id}` };
  }

  function paymentItem(x) {
    return {
      ...x, PK: `PAYMENT#${x.id}`, SK: 'META', entity: 'payment',
      GSI1PK: `BOOKINGPAY#${pad(x.booking_id)}`, GSI1SK: x.created_at,
      ...(x.provider_ref ? { GSI2PK: `PAYREF#${x.provider_ref}`, GSI2SK: 'P' } : {}),
    };
  }
}
