import { json, fail, readJson, HttpError, nowIso, clientIp } from '../lib/http.js';
import { configured, verifyPassword, makeSessionCookie, clearCookie } from '../lib/auth.js';
import { hit, peek, clear } from '../lib/ratelimit.js';
import { loadSettings, saveSettings, validateSettings } from '../lib/settings.js';
import { STATUS, audit, withMoney, purposeLabel } from '../lib/bookings.js';
import { withAssistantNames } from './admin-bookings.js';
import { decideApproval, APPROVAL_STATUS, APPROVAL_TYPES } from '../lib/approvals.js';
import { toCsv, csvResponse } from '../lib/csv.js';
import { issuePortalToken, revokePortalToken, portalLink, TRAINING_STATUS, queueJob } from '../lib/staff.js';
import { ledger, computeMoney, cancellationFor } from '../../../web/src/shared/pricing.js';
import { bkkToday, addDays, isYmd, isTime, normalizePhone, PURPOSES } from '../../../web/src/shared/booking-rules.js';
import { setTier, recordIncident, listIncidents, tierHistory, tierProgress } from '../lib/tiers.js';
import { TIERS, tierOf, tierStats, tierLabel } from '../../../web/src/shared/tiers.js';
import { CHARACTERS, TASK_LABEL, OUTCOME_LABEL, BUSY_STALE_MS, listActivity } from '../lib/activity.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const monthOf = (ymd) => ymd.slice(0, 7);
const isMonth = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const monthRange = (m) => [m + '-01', m + '-31'];

// ---------- auth ----------
const LOGIN_WINDOW = 900;    // 15 minutes
const LOGIN_MAX_PER_IP = 5;
const LOGIN_MAX_GLOBAL = 50;

export async function login({ request, repo, admin }) {
  if (!configured(admin)) return fail(503, 'ยังไม่ได้ตั้งค่ารหัสผ่าน');
  const ip = clientIp(request);
  const salt = admin.SESSION_SECRET;
  const [mine, all] = await Promise.all([peek(repo, salt, 'login', ip, LOGIN_WINDOW), peek(repo, salt, 'login', '*', LOGIN_WINDOW)]);
  if (mine >= LOGIN_MAX_PER_IP || all >= LOGIN_MAX_GLOBAL) {
    return fail(429, 'ใส่รหัสผิดหลายครั้งเกินไป กรุณารอ 15 นาทีแล้วลองใหม่');
  }
  const body = await readJson(request, 2048);
  const ok = await verifyPassword(String(body.password || ''), admin.ADMIN_PASSWORD_HASH);
  if (!ok) {
    const n = await hit(repo, salt, 'login', ip, LOGIN_WINDOW);
    await hit(repo, salt, 'login', '*', LOGIN_WINDOW);
    await sleep(Math.min(300 * n, 2000)); // slow down guessing
    return fail(401, 'รหัสผ่านไม่ถูกต้อง', { remaining: Math.max(0, LOGIN_MAX_PER_IP - n) });
  }
  await clear(repo, salt, 'login', ip);
  return json({ ok: true }, 200, { 'Set-Cookie': await makeSessionCookie(admin) });
}

export async function logout() {
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() });
}

// ---------- approvals ----------
export async function listApprovals({ repo, url }) {
  const status = url.searchParams.get('status');
  let list = await repo.listApprovals(APPROVAL_STATUS[status] ? { status } : {});
  if (!APPROVAL_STATUS[status]) list = list.reverse().slice(0, 100);
  const refunds = Object.fromEntries((await repo.listRefunds()).map((r) => [r.id, r]));
  return json({ ok: true, approvals: list.map((a) => ({ ...a, status_label: APPROVAL_STATUS[a.status], type_label: APPROVAL_TYPES[a.type], refund: a.refund_id ? refunds[a.refund_id] || null : null })), statuses: APPROVAL_STATUS, types: APPROVAL_TYPES });
}

export async function decide(ctx) {
  const body = await readJson(ctx.request);
  if (!['approve', 'reject'].includes(body.decision)) return fail(400, 'เลือกอนุมัติหรือไม่อนุมัติ');
  const r = await decideApproval(ctx, ctx.params.apr, { decision: body.decision, by: 'admin', note: String(body.note || '').slice(0, 300) });
  if (r.notFound) return fail(404, 'ไม่พบรายการ');
  if (r.already) return fail(409, `รายการนี้ตัดสินไปแล้ว (${APPROVAL_STATUS[r.approval.status]})`, { approval: r.approval });
  return json({ ok: true, approval: r.approval });
}

export async function session({ repo, brand }) {
  const s = await loadSettings(repo, brand);
  return json({ ok: true, today: bkkToday(), line_id: s.line_id, promptpay_id: s.promptpay_id, purposes: PURPOSES, brand: brand.brandTh });
}

// ---------- dashboard ----------
function sumLedger(rows) {
  const t = { bookings: 0, revenue: 0, transport: 0, assistant_cost: 0, gross: 0, reviews: 0, review_sum: 0 };
  for (const b of rows) {
    const l = ledger(b);
    if (l.counted) t.bookings++;
    t.revenue += l.revenue; t.transport += l.transport; t.assistant_cost += l.assistant_cost; t.gross += l.gross;
    if (b.review_score) { t.reviews++; t.review_sum += b.review_score; }
  }
  return t;
}

export async function dashboard({ repo }) {
  const today = bkkToday();
  const week = addDays(today, 7);
  const month = monthOf(today);
  const approvalsPending = await repo.listApprovals({ status: 'pending' });
  const [all, assistants, exps, refunds] = await Promise.all([
    repo.listBookings(), repo.listAssistants(), repo.listExpenses({ from: month + '-01', to: month + '-31' }), repo.listRefunds({ status: 'to_transfer' }),
  ]);
  const rows = await withAssistantNames(repo, all);
  const schedule = rows.filter((b) => b.date >= today && b.date <= week && b.status !== 'cancelled');
  const fresh = rows.filter((b) => b.status === 'new');
  const unpaid = rows.filter((b) => b.status === 'confirmed' || b.status === 'done');
  const unassigned = rows.filter((b) => !b.assistant_id && ['new', 'confirmed', 'paid'].includes(b.status) && b.date >= today);
  const followups = rows.filter((b) => b.next_appointment && b.next_appointment >= today && b.next_appointment <= addDays(today, 14)
    && !rows.some((x) => x.booker_phone === b.booker_phone && x.id !== b.id && x.status !== 'cancelled' && x.date >= today))
    .sort((a, b) => a.next_appointment.localeCompare(b.next_appointment))
    .map(({ id, code, booker_name, booker_phone, elder_name, next_appointment }) => ({ id, code, booker_name, booker_phone, elder_name, next_appointment }));
  const insurance = assistants.filter((a) => a.status !== 'left' && a.insurance_expiry && a.insurance_expiry <= addDays(today, 30))
    .sort((a, b) => a.insurance_expiry.localeCompare(b.insurance_expiry)).map(({ id, nickname, insurance_expiry }) => ({ id, nickname, insurance_expiry }));
  const monthRows = rows.filter((b) => b.date.startsWith(month));
  const k = sumLedger(monthRows);
  const expTotal = exps.reduce((s, e) => s + e.amount, 0);
  const kpi = {
    month, bookings: k.bookings, revenue: k.revenue, assistant_cost: k.assistant_cost, gross: k.gross,
    expenses: expTotal, net: k.gross - expTotal,
    pending: monthRows.filter((b) => b.status === 'new' || b.status === 'confirmed').length,
  };
  return json({
    ok: true, today, kpi,
    schedule: schedule.map(withMoney),
    new_requests: fresh.map(withMoney),
    unpaid: unpaid.map(withMoney).filter((b) => b.status === 'confirmed' || b.money.balance > 0),
    unassigned: unassigned.map(withMoney),
    followups, insurance,
    refunds_pending: refunds.sort((a, b) => a.created_at.localeCompare(b.created_at)),
    approvals_pending: approvalsPending,
  });
}

/** Owner confirms an approved refund was transferred by hand. */
export async function markRefundDone({ request, repo, params }) {
  await readJson(request);
  const list = await repo.listRefunds({ status: 'to_transfer' });
  const r = list.find((x) => x.id === params.ref);
  if (!r) return fail(404, 'ไม่พบรายการคืนเงิน');
  await repo.updateRefund(r.id, { status: 'manual_done', done_at: nowIso() });
  const b = await repo.getBooking(r.booking_id);
  if (b) await repo.updateBooking(b.id, { refund_paid: (b.refund_paid || 0) + r.amount, updated_at: nowIso() });
  await audit(repo, 'admin', r.booking_id, 'refund', `เจ้าของโอนคืนเงินแล้ว ${r.amount} บาท (${r.id})`);
  return json({ ok: true });
}

// ---------- assistants ----------
const A_STATUS = { active: 'พร้อมรับงาน', paused: 'พัก', left: 'เลิกแล้ว' };

export async function listAssistants({ repo }) {
  const [list, bookings] = await Promise.all([repo.listAssistants(), repo.listBookings()]);
  const jobs = {};
  for (const b of bookings) if (b.assistant_id && b.status !== 'cancelled') jobs[b.assistant_id] = (jobs[b.assistant_id] || 0) + 1;
  const order = { active: 0, paused: 1, left: 2 };
  const assistants = list.map((a) => ({ ...a, jobs: jobs[a.id] || 0 }))
    .sort((x, y) => (order[x.status] ?? 3) - (order[y.status] ?? 3) || x.nickname.localeCompare(y.nickname, 'th'));
  return json({
    ok: true,
    assistants: assistants.map(({ portal_token_hash, ...a }) => ({ ...a, tier: tierOf(a), tier_label: tierLabel(a.tier), has_portal: !!portal_token_hash && a.portal_token_expires > nowIso() })),
    statuses: A_STATUS, training_statuses: TRAINING_STATUS, tiers: Object.fromEntries(Object.entries(TIERS).map(([k, t]) => [k, t.label])),
  });
}

export async function saveAssistant({ request, repo, params }) {
  const body = await readJson(request);
  const t = (k, max, req = false) => {
    const s = String(body[k] ?? '').trim();
    if (req && !s) throw new HttpError(400, `กรุณากรอก ${k === 'nickname' ? 'ชื่อเล่น' : k}`);
    if (s.length > max) throw new HttpError(400, `${k} ยาวเกินไป`);
    return s;
  };
  const d = (k) => { const s = String(body[k] ?? '').trim(); if (s && !isYmd(s)) throw new HttpError(400, `${k}: วันที่ไม่ถูกต้อง`); return s || null; };
  const tm = (k) => { const s = String(body[k] ?? '').trim(); if (s && !isTime(s)) throw new HttpError(400, `${k}: เวลาไม่ถูกต้อง`); return s; };
  const phone = t('phone', 20);
  if (phone && !normalizePhone(phone)) throw new HttpError(400, 'เบอร์โทรไม่ถูกต้อง');
  const weekdays = Array.isArray(body.weekdays) ? body.weekdays : String(body.weekdays ?? '').split(',');
  const wd = [...new Set(weekdays.map((x) => String(x).trim()).filter((x) => /^[0-6]$/.test(x)))].sort().join(',');
  const status = A_STATUS[body.status] ? body.status : 'active';
  const row = {
    nickname: t('nickname', 50, true), full_name: t('full_name', 120), phone: phone ? normalizePhone(phone) : '',
    line_id: t('line_id', 80), district: t('district', 60), weekdays: wd, avail_from: tm('avail_from'), avail_to: tm('avail_to'),
    background_checked: body.background_checked ? 1 : 0,
    trained_date: d('trained_date'), insurance_expiry: d('insurance_expiry'), status, notes: t('notes', 1000), updated_at: nowIso(),
    // Tier evidence the owner checks by hand (the tier itself only changes through the tier buttons/approvals).
    refresher_date: d('refresher_date'), cert_verified: body.cert_verified ? 1 : 0, cert_expiry: d('cert_expiry'), cert_name: t('cert_name', 120),
    // Owner can move an assistant along by hand (e.g. someone experienced): ready skips the course.
    ...(TRAINING_STATUS[body.training_status] ? { training_status: body.training_status } : {}),
  };
  if (row.avail_from && row.avail_to && row.avail_from > row.avail_to) throw new HttpError(400, 'เวลาเริ่มรับงานต้องก่อนเวลาสิ้นสุด');
  let a;
  if (params.id) {
    a = await repo.updateAssistant(params.id, row);
    if (!a) return fail(404, 'ไม่พบผู้ช่วย');
  } else {
    a = await repo.createAssistant({ ...row, created_at: row.updated_at });
  }
  return json({ ok: true, assistant: a });
}

/** New personal portal link (the old one stops working). The link is shown once to the owner to send privately. */
export async function portalLinkFor(ctx) {
  const r = await issuePortalToken(ctx.repo, ctx.params.id);
  if (!r) return fail(404, 'ไม่พบผู้ช่วย');
  await audit(ctx.repo, 'admin', null, 'assistant', `สร้างลิงก์พอร์ทัลใหม่ให้ ${r.assistant.nickname}`);
  const s = await loadSettings(ctx.repo, ctx.brand);
  return json({ ok: true, link: portalLink(ctx.siteUrl || s.site_origin || ctx.origin, r.token), expires: r.expires });
}
export async function revokePortal(ctx) {
  const a = await revokePortalToken(ctx.repo, ctx.params.id);
  if (!a) return fail(404, 'ไม่พบผู้ช่วย');
  await audit(ctx.repo, 'admin', null, 'assistant', `ปิดลิงก์พอร์ทัลของ ${a.nickname}`);
  return json({ ok: true });
}

// ---------- tiers (ผู้ช่วย / ผู้ช่วยชำนาญ / ผู้ช่วยอาวุโส) ----------
export async function assistantTier({ repo, params }) {
  const a = await repo.getAssistant(params.id);
  if (!a) return fail(404, 'ไม่พบผู้ช่วย');
  const incidents = await listIncidents(repo, a.id);
  const stats = tierStats(a.id, await repo.listBookings(), incidents);
  return json({ ok: true, progress: tierProgress(a, stats), history: (await tierHistory(repo, a.id)).events.slice().reverse(), incidents });
}

/** Owner sets the tier by hand (promote, demote) or clears the review flag after an automatic drop. */
export async function changeTier(ctx) {
  const a = await ctx.repo.getAssistant(ctx.params.id);
  if (!a) return fail(404, 'ไม่พบผู้ช่วย');
  const body = await readJson(ctx.request);
  const to = String(body.tier || '');
  if (!TIERS[to]) return fail(400, 'ระดับไม่ถูกต้อง');
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (to === tierOf(a)) {
    const u = await ctx.repo.updateAssistant(a.id, { tier_review_pending: 0, updated_at: nowIso() });
    await audit(ctx.repo, 'admin', null, 'assistant', `${a.nickname}: ทบทวนแล้ว คงระดับ${tierLabel(to)}${reason ? ` (${reason})` : ''}`);
    return json({ ok: true, assistant: u });
  }
  if (!reason) return fail(400, 'ใส่เหตุผลสั้น ๆ (เก็บในประวัติระดับ)');
  return json({ ok: true, assistant: await setTier(ctx, a, to, { by: 'admin', reason }) });
}

/** A safety complaint the owner has confirmed: kept on file, automatic drop of one tier pending review. */
export async function addIncident(ctx) {
  const a = await ctx.repo.getAssistant(ctx.params.id);
  if (!a) return fail(404, 'ไม่พบผู้ช่วย');
  const body = await readJson(ctx.request);
  const note = String(body.note || '').trim();
  if (note.length < 5) return fail(400, 'บันทึกว่าเกิดอะไรขึ้น');
  const bookingId = body.booking_id ? Number(body.booking_id) : null;
  if (bookingId !== null && !(await ctx.repo.getBooking(bookingId))) return fail(400, 'ไม่พบนัดนี้');
  const s = await loadSettings(ctx.repo, ctx.brand);
  const r = await recordIncident(ctx, s, a, { bookingId, note, by: 'admin' });
  return json({ ok: true, ...r });
}

// ---------- job applications (recruiter) ----------
const APP_STATUS = { new: 'ใหม่', screened: 'รอเจ้าของดู', interview: 'นัดสัมภาษณ์', declined: 'ไม่รับ', hired: 'รับแล้ว' };
export async function listApplications({ repo }) {
  const list = (await repo.listRecords('application')).sort((a, b) => b.created_at.localeCompare(a.created_at));
  return json({ ok: true, applications: list.map((x) => ({ ...x, status_label: APP_STATUS[x.status] || x.status })), statuses: APP_STATUS });
}
/** Hire: the applicant becomes an assistant in training, with a portal link for the course. */
export async function hireApplicant(ctx) {
  const app = await ctx.repo.getRecord('application', ctx.params.app);
  if (!app) return fail(404, 'ไม่พบใบสมัคร');
  if (app.status === 'hired') return fail(409, 'รับคนนี้ไปแล้ว');
  const now = nowIso();
  const a = await ctx.repo.createAssistant({
    nickname: app.nickname, full_name: app.full_name, phone: app.phone, line_id: app.line_id, district: app.district, weekdays: app.weekdays.join(','),
    avail_from: app.avail_from || '', avail_to: app.avail_to || '', background_checked: 0, trained_date: null, insurance_expiry: null,
    status: 'active', training_status: 'training', notes: `รับจากใบสมัคร ${app.id}`, created_at: now, updated_at: now,
  });
  await ctx.repo.putRecord('application', app.id, { ...app, status: 'hired', assistant_id: a.id, decided_at: now }, { ttlDays: 180 });
  await audit(ctx.repo, 'admin', null, 'assistant', `รับผู้สมัคร ${app.nickname} เป็นผู้ช่วย (เริ่มเทรน)`);
  const r = await issuePortalToken(ctx.repo, a.id);
  const s = await loadSettings(ctx.repo, ctx.brand);
  return json({ ok: true, assistant: a, link: portalLink(ctx.siteUrl || s.site_origin || ctx.origin, r.token), expires: r.expires });
}
export async function deleteApplication({ repo, params }) {
  await repo.deleteRecord('application', params.app);
  return json({ ok: true });
}

export async function deleteAssistant({ repo, params }) {
  const used = (await repo.listBookings()).some((b) => b.assistant_id === params.id);
  if (used) return fail(409, 'ผู้ช่วยคนนี้มีประวัติงานแล้ว ลบไม่ได้ ให้เปลี่ยนสถานะเป็น "เลิกแล้ว" แทน');
  await repo.deleteAssistant(params.id);
  return json({ ok: true });
}

// ---------- payouts ----------
async function payoutRows(repo, month) {
  const rows = await withAssistantNames(repo, await repo.listBookings({ from: monthRange(month)[0], to: monthRange(month)[1] }));
  return rows.filter((b) => ['done', 'cancelled'].includes(b.status) && b.assistant_id)
    .map((b) => ({ ...b, owed: ledger(b).assistant_owed })).filter((b) => b.owed > 0);
}

export async function payouts({ repo, url }) {
  const month = isMonth(url.searchParams.get('month')) ? url.searchParams.get('month') : monthOf(bkkToday());
  const rows = await payoutRows(repo, month);
  const by = {};
  for (const r of rows) {
    const p = (by[r.assistant_id] ||= { assistant_id: r.assistant_id, nickname: r.assistant_name, jobs: [], owed: 0, paid: 0 });
    p.jobs.push({ id: r.id, code: r.code, date: r.date, status: r.status, owed: r.owed, paid: !!r.assistant_paid });
    p.owed += r.owed;
    if (r.assistant_paid) p.paid += r.owed;
  }
  const list = Object.values(by).map((p) => ({ ...p, outstanding: p.owed - p.paid }));
  return json({ ok: true, month, payouts: list, total_owed: list.reduce((s, p) => s + p.owed, 0), total_outstanding: list.reduce((s, p) => s + p.outstanding, 0) });
}

export async function markPayout({ request, repo }) {
  const body = await readJson(request);
  const aid = Number(body.assistant_id);
  if (!Number.isInteger(aid) || !isMonth(body.month)) return fail(400, 'ข้อมูลไม่ครบ');
  const rows = (await payoutRows(repo, body.month)).filter((r) => r.assistant_id === aid && !r.assistant_paid);
  const now = nowIso();
  for (const r of rows) {
    await repo.updateBooking(r.id, { assistant_paid: 1, assistant_paid_at: now, updated_at: now });
    await audit(repo, 'admin', r.id, 'payout', `จ่ายผู้ช่วย ${r.assistant_name} ${r.owed} บาท (รอบ ${body.month})`);
  }
  return json({ ok: true, marked: rows.length, amount: rows.reduce((s, r) => s + r.owed, 0) });
}

// ---------- customers ----------
export async function customers({ repo, url }) {
  const today = bkkToday();
  const results = await repo.listBookings();
  const term = (url.searchParams.get('q') || '').trim().toLowerCase();
  const map = new Map();
  for (const b of results) {
    const c = map.get(b.booker_phone) || { booker_phone: b.booker_phone, booker_name: b.booker_name, elders: [], bookings: 0, cancelled: 0, last_date: null, next_date: null, next_appointment: null, total_spent: 0, last_id: null };
    c.booker_name = b.booker_name;
    if (!c.elders.includes(b.elder_name)) c.elders.push(b.elder_name);
    if (b.status === 'cancelled') c.cancelled++; else c.bookings++;
    if (b.status !== 'cancelled' && b.date <= today) { c.last_date = b.date; c.last_id = b.id; }
    if (b.status !== 'cancelled' && b.date > today && (!c.next_date || b.date < c.next_date)) c.next_date = b.date;
    if (b.next_appointment && b.next_appointment >= today && (!c.next_appointment || b.next_appointment < c.next_appointment)) c.next_appointment = b.next_appointment;
    const l = ledger(b);
    c.total_spent += l.revenue + l.transport;
    map.set(b.booker_phone, c);
  }
  let list = [...map.values()];
  if (term) list = list.filter((c) => (c.booker_name + ' ' + c.booker_phone + ' ' + c.elders.join(' ')).toLowerCase().includes(term));
  list.sort((a, b) => (b.last_date || b.next_date || '').localeCompare(a.last_date || a.next_date || ''));
  return json({ ok: true, customers: list });
}

// ---------- expenses ----------
export const EXPENSE_CATEGORIES = ['ใบอนุญาต/ภาษี', 'ประกัน', 'การตลาด', 'เว็บ/ระบบ', 'อบรม', 'อุปกรณ์', 'อื่น ๆ'];

export async function listExpenses({ repo, url }) {
  const month = url.searchParams.get('month');
  let results = isMonth(month) ? await repo.listExpenses({ from: monthRange(month)[0], to: monthRange(month)[1] }) : await repo.listExpenses();
  if (!isMonth(month)) results = results.slice(0, 500);
  return json({ ok: true, expenses: results, categories: EXPENSE_CATEGORIES, total: results.reduce((s, e) => s + e.amount, 0) });
}

export async function saveExpense({ request, repo, params }) {
  const b = await readJson(request);
  const date = String(b.date || '');
  const item = String(b.item || '').trim();
  const amount = Number(b.amount);
  if (!isYmd(date)) return fail(400, 'วันที่ไม่ถูกต้อง');
  if (!item || item.length > 200) return fail(400, 'กรุณากรอกรายการ');
  if (!EXPENSE_CATEGORIES.includes(b.category)) return fail(400, 'กรุณาเลือกหมวด');
  if (!Number.isInteger(amount) || amount < 0 || amount > 10000000) return fail(400, 'จำนวนเงินต้องเป็นจำนวนเต็มบาท');
  if (params.id) {
    const r = await repo.updateExpense(params.id, { date, item, category: b.category, amount });
    if (!r) return fail(404, 'ไม่พบรายการ');
    return json({ ok: true, id: params.id });
  }
  const r = await repo.createExpense({ date, item, category: b.category, amount, created_at: nowIso() });
  return json({ ok: true, id: r.id }, 201);
}

export async function deleteExpense({ repo, params }) {
  await repo.deleteExpense(params.id);
  return json({ ok: true });
}

// ---------- reports ----------
function monthsBack(n) {
  const today = bkkToday();
  let y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const out = [];
  for (let i = 0; i < n; i++) {
    out.unshift(`${y}-${String(m).padStart(2, '0')}`);
    m--; if (m === 0) { m = 12; y--; }
  }
  return out;
}

export async function reports({ repo, url }) {
  const n = Math.min(36, Math.max(1, Number(url.searchParams.get('months')) || 12));
  const months = monthsBack(n);
  const start = months[0] + '-01';
  const [allRows, exps] = await Promise.all([
    repo.listBookings({ from: start, to: months[months.length - 1] + '-31' }),
    repo.listExpenses({ from: start, to: '9999-12-31' }),
  ]);
  const rows = allRows.filter((b) => ['paid', 'done', 'cancelled'].includes(b.status));
  // Which purposes sell: requests (not cancelled) and paid/done bookings per purpose over the period.
  const byPurpose = Object.fromEntries(PURPOSES.map((p) => [p, { purpose: p, requests: 0, paid: 0, revenue: 0 }]));
  for (const b of allRows) {
    const p = (byPurpose[b.purpose || '-'] ||= { purpose: b.purpose || '-', requests: 0, paid: 0, revenue: 0 });
    if (b.status !== 'cancelled') p.requests++;
    const l = ledger(b);
    if (l.counted) { p.paid++; p.revenue += l.revenue; }
  }
  const purposes = Object.values(byPurpose).sort((x, y) => y.requests - x.requests || y.paid - x.paid);
  const expBy = {};
  for (const e of exps) expBy[monthOf(e.date)] = (expBy[monthOf(e.date)] || 0) + e.amount;
  const table = months.map((month) => {
    const t = sumLedger(rows.filter((b) => b.date.startsWith(month)));
    const expenses = expBy[month] || 0;
    return {
      month, bookings: t.bookings, revenue: t.revenue, transport: t.transport, assistant_cost: t.assistant_cost, gross: t.gross,
      expenses, net: t.gross - expenses, avg_review: t.reviews ? Math.round((t.review_sum / t.reviews) * 10) / 10 : null, reviews: t.reviews,
    };
  });
  const total = table.reduce((s, r) => {
    for (const k of ['bookings', 'revenue', 'transport', 'assistant_cost', 'gross', 'expenses', 'net', 'reviews']) s[k] += r[k];
    s.review_sum += (r.avg_review || 0) * r.reviews;
    return s;
  }, { bookings: 0, revenue: 0, transport: 0, assistant_cost: 0, gross: 0, expenses: 0, net: 0, reviews: 0, review_sum: 0 });
  total.avg_review = total.reviews ? Math.round((total.review_sum / total.reviews) * 10) / 10 : null;
  delete total.review_sum;
  return json({ ok: true, months: table.reverse(), total, purposes });
}

// ---------- CSV export ----------
export async function exportCsv({ repo, params, url }) {
  const from = isYmd(url.searchParams.get('from')) ? url.searchParams.get('from') : '0000-01-01';
  const to = isYmd(url.searchParams.get('to')) ? url.searchParams.get('to') : '9999-12-31';
  const stamp = bkkToday();
  if (params.type === 'bookings') {
    const results = await withAssistantNames(repo, await repo.listBookings({ from, to }));
    const rows = results.map((b) => {
      const m = computeMoney(b);
      const l = ledger(b);
      const c = b.status === 'cancelled' ? cancellationFor(b) : null;
      return [b.code, STATUS[b.status], b.date, b.start_time, b.pickup_time, b.booker_name, b.booker_phone, b.elder_name, b.second_person ? 2 : 1, b.district, purposeLabel(b), b.destination,
        b.package_name, m.service, m.discount_pct, m.discounted, b.overtime_min, m.overtime_fee, m.surcharge, m.transport, m.customer_total,
        m.assistant_pay, m.gross_profit, b.received_service, b.received_extra, c ? c.refund : 0, b.refund_paid, l.revenue, l.assistant_cost, l.gross,
        b.assistant_name || '', b.assistant_paid ? 'จ่ายแล้ว' : '', b.review_score ?? '', b.next_appointment || ''];
    });
    return csvResponse(`bookings-${stamp}.csv`, toCsv(['รหัส', 'สถานะ', 'วันนัด', 'เวลาถึงปลายทาง', 'เวลารับ', 'ผู้จอง', 'โทรผู้จอง', 'ผู้สูงอายุ', 'จำนวนท่าน', 'เขต', 'ธุระ', 'ปลายทาง',
      'แพ็กเกจ', 'ราคาแพ็กเกจ(รวม 2 ท่าน)', 'ส่วนลด%', 'ค่าบริการหลังลด', 'เกินเวลา(นาที)', 'ค่าเกินเวลา', 'ค่าบวกเพิ่ม', 'ค่ารถ', 'ยอดลูกค้ารวม',
      'ค่าผู้ช่วย', 'กำไรขั้นต้น', 'รับค่าบริการ', 'รับส่วนเพิ่ม', 'ยอดคืนตามนโยบาย', 'คืนเงินแล้ว', 'รายได้ลงบัญชี', 'ต้นทุนผู้ช่วยลงบัญชี', 'กำไรขั้นต้นลงบัญชี',
      'ผู้ช่วย', 'จ่ายผู้ช่วย', 'รีวิว', 'นัดครั้งหน้า'], rows));
  }
  if (params.type === 'expenses') {
    const results = (await repo.listExpenses({ from, to })).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    return csvResponse(`expenses-${stamp}.csv`, toCsv(['วันที่', 'รายการ', 'หมวด', 'จำนวนเงิน'], results.map((e) => [e.date, e.item, e.category, e.amount])));
  }
  if (params.type === 'payouts') {
    const results = (await withAssistantNames(repo, await repo.listBookings({ from, to }))).filter((b) => ['done', 'cancelled'].includes(b.status) && b.assistant_id);
    const rows = results.map((b) => ({ b, owed: ledger(b).assistant_owed })).filter((x) => x.owed > 0)
      .map(({ b, owed }) => [monthOf(b.date), b.assistant_name, b.code, b.date, STATUS[b.status], owed, b.assistant_paid ? 'จ่ายแล้ว' : 'ค้างจ่าย']);
    return csvResponse(`payouts-${stamp}.csv`, toCsv(['เดือน', 'ผู้ช่วย', 'รหัสนัด', 'วันนัด', 'สถานะ', 'ค่าผู้ช่วย', 'การจ่าย'], rows));
  }
  return fail(404, 'ไม่พบประเภทไฟล์');
}

// ---------- settings ----------
export async function getSettings({ repo, brand }) {
  return json({ ok: true, settings: await loadSettings(repo, brand) });
}
export async function putSettings({ request, repo, brand }) {
  const body = await readJson(request);
  const current = await loadSettings(repo, brand);
  const { errors, value } = validateSettings(body, current);
  if (Object.keys(errors).length) return fail(400, 'กรุณาตรวจสอบค่าที่กรอก', { errors });
  // The owner turned an agent the manager had paused back on: remember it so the manager waits 24 h before pausing again.
  const paused = { ...(value.agents_paused || {}) };
  for (const [flag, p] of Object.entries(paused)) if (current[flag] === false && value[flag] === true && !p.cleared_at) paused[flag] = { ...p, cleared_at: nowIso() };
  value.agents_paused = paused;
  await saveSettings(repo, value, brand);
  await audit(repo, 'admin', null, 'settings', 'แก้ไขการตั้งค่า');
  return json({ ok: true, settings: value });
}

// ---------- PDPA ----------
const daysParam = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 30 && n <= 3650 ? n : null; };
async function pdpaTargets(repo, days) {
  const before = addDays(bkkToday(), -days);
  const all = await repo.listBookings();
  return { before, all, targets: all.filter((b) => ['done', 'cancelled'].includes(b.status) && b.date < before && !b.anonymized_at) };
}

export async function pdpaPreview({ repo, brand, url }) {
  const s = await loadSettings(repo, brand);
  const days = daysParam(url.searchParams.get('days')) || s.pdpa_days;
  const { before, all, targets } = await pdpaTargets(repo, days);
  return json({ ok: true, days, before, count: targets.length, already: all.filter((b) => b.anonymized_at).length });
}

export async function pdpaAnonymize({ request, repo }) {
  const body = await readJson(request);
  const days = daysParam(body.days);
  if (!days) return fail(400, 'จำนวนวันต้องอยู่ระหว่าง 30-3650');
  if (body.confirm !== true) return fail(400, 'ต้องยืนยันก่อน');
  const { before, targets } = await pdpaTargets(repo, days);
  const now = nowIso();
  for (const b of targets) {
    await repo.updateBooking(b.id, { health_notes: '', elder_phone: null, emergency_phone: '', pickup_address: '[ลบแล้ว]', maps_link: '', communication_other: '', anonymized_at: now, updated_at: now });
  }
  await audit(repo, 'admin', null, 'pdpa', `ลบข้อมูลสุขภาพ/เบอร์/ที่อยู่ ของนัดก่อน ${before} จำนวน ${targets.length} รายการ`);
  return json({ ok: true, anonymized: targets.length });
}

// ---------- AI team office (activity log, characters) ----------
/** GET team?date=YYYY-MM-DD: the cast with their current state, and that day's activity lines (code-made, no PII). */
export async function team({ repo, brand, url }) {
  const today = bkkToday();
  const date = url.searchParams.get('date') || today;
  if (!isYmd(date) || date > today || date < addDays(today, -30)) return fail(400, 'เลือกวันในช่วง 30 วันล่าสุด');
  const s = await loadSettings(repo, brand);
  const now = Object.fromEntries((await repo.listRecords('agentnow')).map((x) => [x.role, x]));
  const activities = (await listActivity(repo, date)).slice(0, 1500);
  const nowMs = Date.now();
  const characters = CHARACTERS.map((c) => {
    const n = now[c.role] || null;
    const busy = n && n.state === 'busy' && nowMs - Date.parse(n.started_at) < BUSY_STALE_MS;
    const p = c.flag ? (s.agents_paused || {})[c.flag] : null;
    return {
      role: c.role, name: (s.agent_names || {})[c.role] || c.name, default_name: c.name, title: c.title, zone: c.zone, does: c.does, cannot: c.cannot,
      enabled: c.flag ? s[c.flag] !== false : true, flag: c.flag,
      paused: c.flag && s[c.flag] === false && p && !p.cleared_at ? { at: p.at, reason: p.reason } : null,
      now: busy ? { state: 'busy', kind: n.kind, label: TASK_LABEL[`${c.role}.${n.kind}`] || n.kind, ref: n.ref, since: n.started_at }
        : { state: 'idle', last_at: n ? n.last_at || null : null, label: n && n.kind ? TASK_LABEL[`${c.role}.${n.kind}`] || n.kind : '', ref: n ? n.ref || '' : '', outcome: n ? n.outcome || '' : '' },
    };
  });
  return json({ ok: true, date, today, characters, activities, tasks: TASK_LABEL, outcomes: OUTCOME_LABEL });
}

// ---------- market-opportunity analyst (#/insights) ----------
/** GET insights: past reports, newest first (kept 400 days). */
export async function insights({ repo, brand }) {
  const s = await loadSettings(repo, brand);
  const list = (await repo.listRecords('insight')).map(({ version, ...x }) => x).sort((a, b) => b.id.localeCompare(a.id)).slice(0, 26);
  return json({ ok: true, enabled: s.agents_analyst_enabled === true, reports: list });
}
/** POST insights/run: ask the analyst now (only when the owner has turned it on). */
export async function runInsights(ctx) {
  const s = await loadSettings(ctx.repo, ctx.brand);
  if (s.agents_analyst_enabled !== true) return fail(409, 'เปิด "นักวิเคราะห์โอกาสตลาด" ในหน้าตั้งค่าก่อน');
  const r = await queueJob(ctx, 'analyst', {});
  await audit(ctx.repo, 'admin', null, 'analyst', 'สั่งให้นักวิเคราะห์ทำรายงานโอกาสตลาด');
  return json({ ok: true, queued: true, result: r && r.saved ? { saved: r.saved } : null });
}
/** POST insights/:ins/brief {index}: the owner turns one suggestion into a brief for the marketer (drafts come to the owner's LINE). */
export async function briefFromInsight(ctx) {
  const body = await readJson(ctx.request);
  const rec = await ctx.repo.getRecord('insight', ctx.params.ins);
  if (!rec) return fail(404, 'ไม่พบรายงาน');
  const i = Number(body.index);
  const o = Number.isInteger(i) ? (rec.opportunities || [])[i] : null;
  if (!o) return fail(400, 'เลือกข้อเสนอที่จะส่งให้ผู้ช่วยการตลาด');
  if (o.flagged) return fail(409, 'ข้อนี้มีตัวเลขที่ไม่มีในข้อมูล ส่งเป็นโจทย์ไม่ได้');
  const s = await loadSettings(ctx.repo, ctx.brand);
  if (s.agents_marketer_enabled === false) return fail(409, 'ผู้ช่วยการตลาดปิดอยู่');
  const opportunities = rec.opportunities.map((x, k) => (k === i ? { ...x, brief_sent_at: nowIso() } : x));
  await ctx.repo.putRecord('insight', rec.id, { ...rec, opportunities }, { ttlDays: 400 });
  await queueJob(ctx, 'marketing', { brief: { title: o.title, segment: o.segment, action: o.suggested_action } });
  await audit(ctx.repo, 'admin', null, 'analyst', `ส่งโจทย์ "${o.title}" ให้ผู้ช่วยการตลาด`);
  return json({ ok: true });
}
