// In-memory repository for tests and the local dev server. Same contract as dynamo.js.
import { bookingCode, isActive, sortBookings, CONVERSATION_TTL_DAYS } from './contract.js';

const clone = (v) => (v == null ? v : structuredClone(v));

export function memoryRepo({ prefix = 'WJ' } = {}) {
  let settings = null;
  const seq = { booking: 0, assistant: 0, expense: 0, payment: 0, refund: 0, audit: 0, approval: 0 };
  const bookings = new Map(), assistants = new Map(), expenses = new Map(), payments = new Map(), refunds = new Map(), approvals = new Map();
  const auditLog = [], rate = new Map(), convs = new Map(), once = new Map();
  const turns = new Map(), chatLogs = [], auditReports = new Map(), records = new Map();

  const activeOn = (date, exceptId) => [...bookings.values()].filter((b) => b.date === date && isActive(b) && b.id !== exceptId).length;

  return {
    kind: 'memory',
    async getSettings() { return clone(settings); },
    async saveSettings(s) { settings = clone(s); },

    async createBooking(row, { maxPerDay } = {}) {
      if (maxPerDay != null && isActive(row) && activeOn(row.date) >= maxPerDay) return null;
      const id = ++seq.booking;
      const b = { ...clone(row), id, code: bookingCode(id, prefix), version: 1 };
      bookings.set(id, b);
      return clone(b);
    },
    async getBooking(id) { return clone(bookings.get(Number(id)) || null); },
    async updateBooking(id, set, { maxPerDay, expect } = {}) {
      const old = bookings.get(Number(id));
      if (!old) return null;
      if (expect) for (const [k, v] of Object.entries(expect)) if ((old[k] ?? null) !== (v ?? null)) return null;
      const next = { ...old, ...clone(set), id: old.id, code: old.code, version: (old.version || 0) + 1 };
      const gainsDay = isActive(next) && (!isActive(old) || next.date !== old.date);
      if (maxPerDay != null && gainsDay && activeOn(next.date, old.id) >= maxPerDay) return null;
      bookings.set(old.id, next);
      return clone(next);
    },
    async listBookings({ from, to } = {}) {
      return sortBookings([...bookings.values()].filter((b) => (!from || b.date >= from) && (!to || b.date <= to)).map(clone));
    },
    async listBookingsByLineUser(userId) {
      return sortBookings([...bookings.values()].filter((b) => userId && b.line_user_id === userId).map(clone));
    },
    async activeCountsByDate(from, to) {
      const out = {};
      for (const b of bookings.values()) if (isActive(b) && b.date >= from && b.date <= to) out[b.date] = (out[b.date] || 0) + 1;
      return out;
    },

    async listAssistants() { return [...assistants.values()].sort((a, b) => a.id - b.id).map(clone); },
    async getAssistant(id) { return clone(assistants.get(Number(id)) || null); },
    async createAssistant(row) { const id = ++seq.assistant; const a = { ...clone(row), id }; assistants.set(id, a); return clone(a); },
    async updateAssistant(id, row) { const a = assistants.get(Number(id)); if (!a) return null; const n = { ...a, ...clone(row), id: a.id }; assistants.set(a.id, n); return clone(n); },
    async deleteAssistant(id) { assistants.delete(Number(id)); },

    async listExpenses({ from, to } = {}) {
      return [...expenses.values()].filter((e) => (!from || e.date >= from) && (!to || e.date <= to))
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id).map(clone);
    },
    async getExpense(id) { return clone(expenses.get(Number(id)) || null); },
    async createExpense(row) { const id = ++seq.expense; const e = { ...clone(row), id }; expenses.set(id, e); return clone(e); },
    async updateExpense(id, row) { const e = expenses.get(Number(id)); if (!e) return null; const n = { ...e, ...clone(row), id: e.id }; expenses.set(e.id, n); return clone(n); },
    async deleteExpense(id) { expenses.delete(Number(id)); },

    async addAudit(entry) { auditLog.push({ ...clone(entry), seq: ++seq.audit }); },
    async listAudit(bookingId, limit = 50) {
      return auditLog.filter((a) => a.booking_id === bookingId).sort((a, b) => b.seq - a.seq).slice(0, limit)
        .map(({ at, actor, action, detail }) => ({ at, actor, action, detail }));
    },
    async listAuditSince(iso) {
      return auditLog.filter((a) => a.at >= iso).sort((a, b) => a.seq - b.seq).map(({ seq: _s, ...a }) => clone(a));
    },

    async rateHit(bucket, key, win, add) { const k = `${bucket}|${key}|${win}`; const n = (rate.get(k) || 0) + add; rate.set(k, n); return n; },
    async ratePeek(bucket, key, win) { return rate.get(`${bucket}|${key}|${win}`) || 0; },
    async rateClear(bucket, key) { for (const k of [...rate.keys()]) if (k.startsWith(`${bucket}|${key}|`)) rate.delete(k); },

    async getConversation(userId) {
      const c = convs.get(userId);
      if (!c || c.expires < Date.now()) return { turns: [], state: {} };
      return clone({ turns: c.turns, state: c.state });
    },
    async saveConversation(userId, conv) {
      convs.set(userId, { ...clone(conv), expires: Date.now() + CONVERSATION_TTL_DAYS * 86400e3 });
    },

    async getTurn(turnId) { return clone(turns.get(turnId) || null); },
    async saveTurn(turn, { expectVersion = null } = {}) {
      const cur = turns.get(turn.turnId);
      if ((cur ? cur.version : null) !== expectVersion) return null;
      const n = { ...clone(turn), version: (expectVersion || 0) + 1 };
      turns.set(turn.turnId, n);
      return clone(n);
    },
    async addChatLog(entry) { chatLogs.push(clone(entry)); },
    async listChatLogs(date) { return chatLogs.filter((e) => e.date === date).map(clone); },
    async saveAuditReport(date, report) { auditReports.set(date, clone(report)); },
    async getAuditReport(date) { return clone(auditReports.get(date) || null); },
    async getRecord(type, id) { return clone(records.get(`${type}#${id}`) || null); },
    async putRecord(type, id, obj, { expectVersion } = {}) {
      const key = `${type}#${id}`;
      const cur = records.get(key);
      if (expectVersion === null && cur) return null;
      if (expectVersion !== undefined && expectVersion !== null && (!cur || cur.version !== expectVersion)) return null;
      const x = { ...clone(obj), id: String(id), version: (Number(obj.version) || 0) + 1 };
      records.set(key, x);
      return clone(x);
    },
    async listRecords(type) { return [...records.entries()].filter(([k]) => k.startsWith(type + '#')).map(([, v]) => clone(v)); },
    async deleteRecord(type, id) { records.delete(`${type}#${id}`); },

    async createPayment(p) { const id = `PAY-${String(++seq.payment).padStart(6, '0')}`; const x = { ...clone(p), id }; payments.set(id, x); return clone(x); },
    async getPayment(id) { return clone(payments.get(id) || null); },
    async updatePayment(id, set, expect) {
      const p = payments.get(id);
      if (!p) return null;
      if (expect) for (const [k, v] of Object.entries(expect)) if ((p[k] ?? null) !== (v ?? null)) return null;
      const n = { ...p, ...clone(set) }; payments.set(id, n); return clone(n);
    },
    async findPaymentByRef(ref) { return clone([...payments.values()].find((p) => ref && p.provider_ref === ref) || null); },
    async listPaymentsForBooking(bookingId) { return [...payments.values()].filter((p) => p.booking_id === bookingId).map(clone); },

    async createRefund(r) { const id = `REF-${String(++seq.refund).padStart(6, '0')}`; const x = { ...clone(r), id }; refunds.set(id, x); return clone(x); },
    async updateRefund(id, set) { const r = refunds.get(id); if (!r) return null; const n = { ...r, ...clone(set) }; refunds.set(id, n); return clone(n); },
    async listRefunds({ status } = {}) { return [...refunds.values()].filter((r) => !status || r.status === status).map(clone); },

    async createApproval(a) { const id = `APR-${String(++seq.approval).padStart(6, '0')}`; const x = { ...clone(a), id }; approvals.set(id, x); return clone(x); },
    async getApproval(id) { return clone(approvals.get(id) || null); },
    async updateApproval(id, set, expect) {
      const a = approvals.get(id);
      if (!a) return null;
      if (expect) for (const [k, v] of Object.entries(expect)) if ((a[k] ?? null) !== (v ?? null)) return null;
      const n = { ...a, ...clone(set) }; approvals.set(id, n); return clone(n);
    },
    async listApprovals({ status, bookingId } = {}) {
      return [...approvals.values()].filter((a) => (!status || a.status === status) && (bookingId == null || a.booking_id === bookingId))
        .sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id)).map(clone);
    },

    async onceOnly(key) { if (once.has(key)) return false; once.set(key, true); return true; },
  };
}
