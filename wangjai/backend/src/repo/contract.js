// Repository contract shared by the DynamoDB and in-memory implementations.
// All methods are async. Booking/assistant/expense ids are positive integers.
//
// settings      getSettings() -> object|null, saveSettings(obj)
// bookings      createBooking(row, { maxPerDay }) -> booking (with id, code) | null when the day is full
//               getBooking(id) -> booking|null
//               updateBooking(id, set, { maxPerDay, expect }) -> booking | null
//                 maxPerDay: when given and the change makes the booking active on a (new) date, the
//                            change only applies while that date is below capacity (null = full).
//                 expect:    { field: value } that must still hold (optimistic guard), else null.
//               listBookings({ from, to }) -> bookings sorted by date, start_time, id (all when no range)
//               listBookingsByLineUser(userId) -> bookings linked to that LINE user
//               activeCountsByDate(from, to) -> { 'YYYY-MM-DD': n } (non-cancelled bookings)
// assistants    listAssistants(), getAssistant(id), createAssistant(row), updateAssistant(id, row) -> a|null, deleteAssistant(id)
// expenses      listExpenses({ from, to }), getExpense(id), createExpense(row), updateExpense(id, row) -> e|null, deleteExpense(id)
// audit         addAudit({ at, actor, booking_id, action, detail }), listAudit(bookingId, limit), listAuditSince(iso)
// rate limits   rateHit(bucket, keyHash, window, add, ttlEpoch) -> count, ratePeek(bucket, keyHash, window), rateClear(bucket, keyHash)
// LINE chat     getConversation(userId) -> { turns: [], state: {} }, saveConversation(userId, conv)
// payments      createPayment(p) -> p (id), getPayment(id), updatePayment(id, set, expect) -> p|null,
//               findPaymentByRef(providerRef), listPaymentsForBooking(bookingId)
// refunds       createRefund(r) -> r (id), updateRefund(id, set) -> r, listRefunds({ status })
// approvals     createApproval(a) -> a (id APR-…), getApproval(id), updateApproval(id, set, expect) -> a|null,
//               listApprovals({ status, bookingId }) -> oldest first
// idempotency   onceOnly(key, ttlSec) -> true the first time a key is seen
// agent turns   getTurn(turnId) -> turn|null, saveTurn(turn, { expectVersion }) -> turn (version+1) | null on conflict
//               (one LINE message handled by the AgentCore concierge: state + effects shared with the tools Lambda, 1 day TTL)
// chat log      addChatLog({ date, at, ref, ... }), listChatLogs(date) -> entries of that Bangkok date (35 days TTL)
// audit reports saveAuditReport(date, report), getAuditReport(date) -> report|null
// records       getRecord(type, id), putRecord(type, id, obj, { ttlDays, expectVersion }) -> obj (version+1) | null on conflict,
//               listRecords(type), deleteRecord(type, id)   (training progress, job applications, …)

export const CONVERSATION_TTL_DAYS = 30;
export const MAX_TURNS = 20;
export const TURN_TTL_SEC = 86400;
export const CHATLOG_TTL_DAYS = 35;

export const isActive = (b) => b && b.status !== 'cancelled';
export const bookingCode = (id, prefix = 'WJ') => `${prefix}-` + String(id).padStart(4, '0');

export function sortBookings(list) {
  return list.sort((a, b) => a.date.localeCompare(b.date) || String(a.start_time).localeCompare(String(b.start_time)) || a.id - b.id);
}
