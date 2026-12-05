// Tools behind AgentCore Gateway (one Lambda, four gateway targets). The target a call came through
// decides what the caller may do, not anything the model sends:
//   concierge-tools  all customer tools, write tools pass the reviewer gate (guardedRunTool)
//   reviewer-tools   read-only customer tools, for the reviewer to re-check prices / dates / bookings
//   brief-tools      read-only booking + customer history, for the owner_brief agent
//   owner-tools      read-only business data for the owner in Amazon Quick (chat agent / Flows)
// Each agent has its own gateway, and each runtime role may only invoke its own gateway (IAM).
import { TOOL_SPECS, guardedRunTool, runTool } from '../agent/tools.js';
import { loadSettings } from '../lib/settings.js';
import { STATUS, thaiDate, purposeLabel } from '../lib/bookings.js';
import { customerHistory, briefBooking } from '../scheduler/agent-jobs.js';
import { APPROVAL_TYPES, APPROVAL_STATUS } from '../lib/approvals.js';
import { computeMoney } from '../../../web/src/shared/pricing.js';
import { bkkToday, addDays, isYmd } from '../../../web/src/shared/booking-rules.js';
import { TOOL_NAME_DELIMITER } from './client.js';

const str = (description) => ({ type: 'string', ...(description ? { description } : {}) });
const obj = (properties, required = []) => ({ json: { type: 'object', properties, required, additionalProperties: false } });

export const READ_ONLY_CUSTOMER_TOOLS = ['get_service_info', 'check_availability', 'quote_price', 'get_my_bookings'];

export const BRIEF_TOOL_SPECS = [
  { name: 'get_booking_detail', description: 'รายละเอียดนัด (ไม่มีชื่อ เบอร์ ที่อยู่) จากรหัสนัด', inputSchema: obj({ booking_code: str('เช่น WJ-0012') }, ['booking_code']) },
  { name: 'get_customer_history', description: 'ประวัติลูกค้าของนัดนี้: จำนวนนัด เสร็จ ยกเลิก ข้อร้องเรียน การไม่อนุมัติ', inputSchema: obj({ booking_code: str('เช่น WJ-0012') }, ['booking_code']) },
];

export const OWNER_TOOL_SPECS = [
  { name: 'owner_list_bookings', description: 'รายการนัดในช่วงวันที่ (สูงสุด 62 วัน) ไม่มีชื่อ เบอร์ ที่อยู่', inputSchema: obj({ from: str('YYYY-MM-DD'), to: str('YYYY-MM-DD') }, ['from', 'to']) },
  { name: 'owner_booking_detail', description: 'รายละเอียดนัดจากรหัส ไม่มีชื่อ เบอร์ ที่อยู่', inputSchema: obj({ code: str('เช่น WJ-0012') }, ['code']) },
  { name: 'owner_pending_approvals', description: 'รายการที่รอเจ้าของอนุมัติ พร้อมความเห็นผู้ช่วยเจ้าของ (ถ้ามี)', inputSchema: obj({}) },
  { name: 'owner_month_summary', description: 'สรุปเดือน: จำนวนนัด ยอดรับ ค่าผู้ช่วย กำไรขั้นต้น ยกเลิก แยกตามธุระและเขต', inputSchema: obj({ month: str('YYYY-MM') }, ['month']) },
  { name: 'owner_assistant_schedule', description: 'ตารางงานผู้ช่วยในวันที่ระบุ', inputSchema: obj({ date: str('YYYY-MM-DD') }, ['date']) },
  { name: 'owner_audit_report', description: 'ผลผู้ตรวจย้อนหลังของวันที่ระบุ', inputSchema: obj({ date: str('YYYY-MM-DD') }, ['date']) },
];

const specsByName = (list) => Object.fromEntries(list.map((s) => [s.name, s]));
const CUSTOMER = specsByName(TOOL_SPECS);

/** Targets and the tool specs each one exposes (also used by the CDK stack to build the gateway targets). */
export const GATEWAY_TARGETS = {
  'concierge-tools': { role: 'concierge', specs: TOOL_SPECS, needsTurn: true },
  'reviewer-tools': { role: 'reviewer', specs: READ_ONLY_CUSTOMER_TOOLS.map((n) => CUSTOMER[n]), needsTurn: true },
  'brief-tools': { role: 'owner_brief', specs: BRIEF_TOOL_SPECS, needsTurn: false },
  'owner-tools': { role: 'owner', specs: OWNER_TOOL_SPECS, needsTurn: false },
};

/**
 * Gateway tool schemas use a JSON-schema subset (no enum, no additionalProperties): enum values move into
 * the description. Agents on AgentCore get a hidden `_ctx` argument ({ turnId }) added by the runtime code.
 */
export function gatewaySchema(schema, { withCtx = false } = {}) {
  const conv = (s) => {
    const out = { type: s.type || 'string' };
    const desc = [s.description, s.enum ? `ค่าที่ใช้ได้: ${s.enum.join(', ')}` : ''].filter(Boolean).join(' · ');
    if (desc) out.description = desc.slice(0, 500);
    if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, conv(v)]));
    if (s.required && s.required.length) out.required = s.required;
    if (s.items) out.items = conv(s.items);
    return out;
  };
  const out = conv(schema);
  out.properties ||= {};
  if (withCtx) out.properties._ctx = { type: 'object', description: 'ใส่โดยระบบ', properties: { turnId: { type: 'string' } } };
  return out;
}

export function splitToolName(full) {
  const s = String(full || '');
  const i = s.indexOf(TOOL_NAME_DELIMITER);
  return i < 0 ? { target: '', tool: s } : { target: s.slice(0, i), tool: s.slice(i + TOOL_NAME_DELIMITER.length) };
}

const maskBooking = (b, names = {}) => {
  const m = computeMoney(b);
  return {
    code: b.code, date: b.date, date_label: thaiDate(b.date), start_time: b.start_time, pickup_time: b.pickup_time || '', status: STATUS[b.status] || b.status,
    district: b.district, purpose: purposeLabel(b), package_key: b.package_key, second_person: !!b.second_person,
    assistant: b.assistant_id ? names[b.assistant_id] || `#${b.assistant_id}` : null,
    customer_total: m.customer_total, received: m.received, balance: m.balance, channel: b.channel,
  };
};

const OWNER = {
  async owner_list_bookings({ from, to }, deps) {
    if (!isYmd(from) || !isYmd(to) || to < from || addDays(from, 62) < to) return { ok: false, error: 'ช่วงวันที่ไม่ถูกต้อง (YYYY-MM-DD ไม่เกิน 62 วัน)' };
    const names = Object.fromEntries((await deps.repo.listAssistants()).map((a) => [a.id, a.nickname]));
    const list = (await deps.repo.listBookings({ from, to })).map((b) => maskBooking(b, names));
    return { ok: true, count: list.length, bookings: list.slice(0, 200) };
  },
  async owner_booking_detail({ code }, deps) {
    const b = (await deps.repo.listBookings()).find((x) => x.code === String(code || '').toUpperCase());
    if (!b) return { ok: false, error: 'ไม่พบรหัสนัด' };
    const approvals = await deps.repo.listApprovals({ bookingId: b.id });
    return { ok: true, booking: { ...briefBooking(b), money: computeMoney(b) }, approvals: approvals.map((a) => ({ id: a.id, type: APPROVAL_TYPES[a.type], status: APPROVAL_STATUS[a.status], reasons: a.reasons })) };
  },
  async owner_pending_approvals(_a, deps) {
    const list = await deps.repo.listApprovals({ status: 'pending' });
    return { ok: true, count: list.length, approvals: list.map((a) => ({ id: a.id, type: APPROVAL_TYPES[a.type], booking_code: a.booking_code, created_at: a.created_at, reasons: a.reasons, brief: a.brief || null })) };
  },
  async owner_month_summary({ month }, deps) {
    if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return { ok: false, error: 'month ต้องเป็น YYYY-MM' };
    const list = (await deps.repo.listBookings()).filter((b) => b.date.startsWith(month));
    const live = list.filter((b) => b.status !== 'cancelled');
    const sum = (arr, f) => arr.reduce((n, b) => n + (Number(f(computeMoney(b))) || 0), 0);
    const count = (arr, key) => arr.reduce((o, b) => { const k = key(b) || '-'; o[k] = (o[k] || 0) + 1; return o; }, {});
    const done = list.filter((b) => ['paid', 'done'].includes(b.status));
    return {
      ok: true, month, bookings: list.length, active: live.length, cancelled: list.length - live.length,
      by_status: count(list, (b) => STATUS[b.status] || b.status), by_purpose: count(live, purposeLabel), by_district: count(live, (b) => b.district),
      revenue_paid_or_done: sum(done, (m) => m.customer_total - m.transport), assistant_pay: sum(done, (m) => m.assistant_pay), gross_profit: sum(done, (m) => m.gross_profit),
    };
  },
  async owner_assistant_schedule({ date }, deps) {
    if (!isYmd(date)) return { ok: false, error: 'date ต้องเป็น YYYY-MM-DD' };
    const names = Object.fromEntries((await deps.repo.listAssistants()).map((a) => [a.id, a.nickname]));
    const list = (await deps.repo.listBookings({ from: date, to: date })).filter((b) => b.status !== 'cancelled');
    return { ok: true, date, jobs: list.map((b) => ({ ...maskBooking(b, names) })), unassigned: list.filter((b) => !b.assistant_id).map((b) => b.code) };
  },
  async owner_audit_report({ date }, deps) {
    if (!isYmd(date)) return { ok: false, error: 'date ต้องเป็น YYYY-MM-DD' };
    return { ok: true, report: (await deps.repo.getAuditReport(date)) || null };
  },
};

const BRIEF = {
  async get_booking_detail({ booking_code }, deps) {
    const b = (await deps.repo.listBookings()).find((x) => x.code === String(booking_code || '').toUpperCase());
    return b ? { ok: true, booking: briefBooking(b) } : { ok: false, error: 'ไม่พบรหัสนัด' };
  },
  async get_customer_history({ booking_code }, deps) {
    const b = (await deps.repo.listBookings()).find((x) => x.code === String(booking_code || '').toUpperCase());
    if (!b) return { ok: false, error: 'ไม่พบรหัสนัด' };
    return { ok: true, history: await customerHistory(deps.repo, { line_user_id: b.line_user_id, booker_phone: b.booker_phone, excludeId: b.id }) };
  },
};

async function withTurn(deps, turnId, fn) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const turn = turnId ? await deps.repo.getTurn(turnId) : null;
    if (!turn) return { ok: false, error: 'unknown_turn' };
    const before = turn.version;
    const result = await fn(turn);
    if (!result.write) return result.value;
    const saved = await deps.repo.saveTurn({ ...turn, state: result.state, effects: result.effects }, { expectVersion: before });
    if (saved) return result.value;
    // Another tool call of the same turn saved first: keep both sets of effects.
    const fresh = await deps.repo.getTurn(turnId);
    if (!fresh) return result.value;
    const effects = { ...fresh.effects };
    for (const [k, v] of Object.entries(result.effects)) effects[k] = Array.isArray(v) && Array.isArray(fresh.effects[k]) ? [...new Set([...fresh.effects[k], ...v].map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x)) : v ?? fresh.effects[k];
    if (await deps.repo.saveTurn({ ...fresh, state: { ...fresh.state, ...result.state }, effects }, { expectVersion: fresh.version })) return result.value;
  }
  return { ok: false, error: 'turn_busy' };
}

/** Entry point used by the gateway tools Lambda. */
export async function handleGatewayTool(deps, fullName, rawArgs) {
  const { target, tool } = splitToolName(fullName);
  const def = GATEWAY_TARGETS[target];
  if (!def || !def.specs.some((s) => s.name === tool)) return { ok: false, error: 'tool_not_allowed', tool: fullName };
  const { _ctx, ...args } = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const settings = await loadSettings(deps.repo, deps.brand);

  if (def.role === 'owner') return OWNER[tool](args, deps, settings);
  if (def.role === 'owner_brief') return BRIEF[tool](args, deps, settings);

  return withTurn(deps, _ctx && _ctx.turnId, async (turn) => {
    const t = {
      deps, settings, userId: turn.userId, displayName: turn.displayName, userText: turn.userText, transcript: turn.transcript,
      turnId: turn.turnId, state: structuredClone(turn.state || {}), effects: structuredClone(turn.effects || {}),
    };
    if (def.role === 'reviewer') return { write: false, value: await runTool(tool, args, t) };
    const value = await guardedRunTool(tool, args, t);
    return { write: true, value, state: t.state, effects: t.effects };
  });
}

export const todayInBangkok = (deps) => bkkToday(deps.now ? deps.now() : Date.now());
