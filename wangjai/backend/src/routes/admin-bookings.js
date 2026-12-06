import { json, fail, readJson, HttpError, nowIso } from '../lib/http.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import { STATUS, audit, messages, hoursBefore, withMoney } from '../lib/bookings.js';
import { autoAssign, sendConfirmation } from '../lib/ops.js';
import { closePendingApprovals } from '../lib/approvals.js';
import { snapshotRates, computeMoney, cancellation, basePrices } from '../../../web/src/shared/pricing.js';
import { DISTRICTS, PURPOSES, FASTING, isYmd, isTime } from '../../../web/src/shared/booking-rules.js';
import { TIERS, tierOf, tierRank, tierLabel } from '../../../web/src/shared/tiers.js';
import { trail, trackLink, ensureTrackToken, PHASE_LABEL } from '../lib/tracking.js';
import { siteUrl } from '../lib/ops.js';

/** Bookings joined with the assistant nickname (what the old SQL LEFT JOIN returned). */
export async function withAssistantNames(repo, list) {
  const names = Object.fromEntries((await repo.listAssistants()).map((a) => [a.id, a.nickname]));
  return list.map((b) => ({ ...b, assistant_name: b.assistant_id ? names[b.assistant_id] ?? null : null }));
}

export async function list({ repo, url }) {
  const q = url.searchParams;
  const from = q.get('from') && isYmd(q.get('from')) ? q.get('from') : undefined;
  const to = q.get('to') && isYmd(q.get('to')) ? q.get('to') : undefined;
  let rows = await repo.listBookings({ from, to });
  const status = q.get('status');
  if (status && STATUS[status]) rows = rows.filter((b) => b.status === status);
  const purpose = q.get('purpose');
  if (purpose && PURPOSES.includes(purpose)) rows = rows.filter((b) => b.purpose === purpose);
  const asg = q.get('assistant');
  if (asg === 'none') rows = rows.filter((b) => !b.assistant_id);
  else if (asg && /^\d+$/.test(asg)) rows = rows.filter((b) => b.assistant_id === Number(asg));
  const term = (q.get('q') || '').trim().slice(0, 60);
  if (term) {
    const t = term.toLowerCase();
    const digits = term.replace(/\D/g, '');
    rows = rows.filter((b) => [b.code, b.booker_name, b.elder_name].some((x) => String(x || '').toLowerCase().includes(t))
      || (digits ? String(b.booker_phone).includes(digits) : String(b.booker_phone).includes(t)));
  }
  const desc = q.get('order') !== 'asc';
  if (desc) rows.reverse();
  rows = rows.slice(0, 500);
  return json({ ok: true, bookings: (await withAssistantNames(repo, rows)).map(withMoney) });
}

async function loadBooking(repo, id) {
  const b = await repo.getBooking(id);
  if (!b) throw new HttpError(404, 'ไม่พบนัดนี้');
  return b;
}

async function sameDayActive(repo, b) {
  return (await repo.listBookings({ from: b.date, to: b.date })).filter((x) => x.id !== b.id && x.status !== 'cancelled');
}

export async function get({ repo, brand, params, siteUrl: site, origin }) {
  const b = await loadBooking(repo, params.id);
  const settings = await loadSettings(repo, brand);
  const all = await repo.listAssistants();
  const a = b.assistant_id ? all.find((x) => x.id === b.assistant_id) : null;
  const assistant = a ? { id: a.id, nickname: a.nickname, full_name: a.full_name, phone: a.phone, weekdays: a.weekdays, status: a.status, tier: tierOf(a), tier_label: tierLabel(a.tier) } : null;
  const [sameDay, auditRows, payments, approvals] = await Promise.all([sameDayActive(repo, b), repo.listAudit(b.id, 50), repo.listPaymentsForBooking(b.id), repo.listApprovals({ bookingId: b.id })]);
  const conflicts = b.assistant_id ? sameDay.filter((x) => x.assistant_id === b.assistant_id).map(({ id, code, start_time, destination }) => ({ id, code, start_time, destination })) : [];
  const warnings = [];
  if (assistant) {
    const wd = new Date(b.date + 'T00:00:00Z').getUTCDay();
    if (assistant.status !== 'active') warnings.push(`ผู้ช่วย ${assistant.nickname} ไม่อยู่ในสถานะพร้อมรับงาน`);
    if (!String(assistant.weekdays || '').split(',').includes(String(wd))) warnings.push(`ผู้ช่วย ${assistant.nickname} ไม่ได้ระบุว่าว่างวันนี้ของสัปดาห์`);
    if (tierRank(assistant.tier) < tierRank(b.tier_requested)) warnings.push(`ลูกค้าขอ${tierLabel(b.tier_requested)} แต่ ${assistant.nickname} เป็น${assistant.tier_label}`);
  }
  for (const c of conflicts) warnings.push(`ผู้ช่วยคนนี้มีนัด ${c.code} วันเดียวกันแล้ว (${c.start_time} ${c.destination})`);
  const busy = {};
  for (const r of sameDay) if (r.assistant_id) (busy[r.assistant_id] ||= []).push(r.code);
  const assistants = all.filter((x) => x.status !== 'left' || x.id === b.assistant_id).sort((x, y) => x.nickname.localeCompare(y.nickname, 'th'))
    .map(({ id, nickname, status, weekdays, tier }) => ({ id, nickname, status, weekdays, tier: tierOf({ tier }), tier_label: tierLabel(tier), busy: busy[id] || [] }));
  const settingsUrl = siteUrl({ siteUrl: site }, settings) || origin;
  const tracking = {
    tier_requested: b.tier_requested || 'common', tier_requested_label: tierLabel(b.tier_requested),
    phase: b.phase || null, phase_label: b.phase ? PHASE_LABEL[b.phase] : '', phase_times: b.phase_times || {},
    last_pos: b.last_pos || null, trail: await trail(repo, b.id),
    link: b.track_token ? trackLink(settingsUrl, b.track_token) : null,
  };
  return json({
    ok: true,
    booking: withMoney(b),
    assistant,
    tracking,
    assistants,
    conflicts, warnings,
    audit: auditRows,
    approvals,
    payments: payments.map(({ id, kind, amount, status, provider, created_at, paid_at }) => ({ id, kind, amount, status, provider, created_at, paid_at })),
    messages: messages(b, assistant && assistant.nickname, settings, brand),
    promptpay_id: settings.promptpay_id,
    promo: { percent: settings.promo_percent, remaining: settings.promo_remaining },
    packages: settings.packages.map(({ key, name }) => ({ key, name })),
    districts: DISTRICTS,
    purposes: PURPOSES,
  });
}

// ---- PATCH ----
const intIn = (lo, hi) => (v, k) => {
  const n = Number(v);
  if (v === '' || v === null || !Number.isInteger(n) || n < lo || n > hi) throw new HttpError(400, `${k}: ต้องเป็นจำนวนเต็ม ${lo}-${hi}`);
  return n;
};
const textMax = (max, required = false) => (v, k) => {
  const s = String(v ?? '').trim();
  if (required && !s) throw new HttpError(400, `${k}: ต้องไม่ว่าง`);
  if (s.length > max) throw new HttpError(400, `${k}: ยาวเกินไป`);
  return s;
};
const FIELDS = {
  discount_pct: (v, k) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, `${k}: 0-100`); return n; },
  overtime_min: intIn(0, 1440),
  surcharge_count: intIn(0, 10),
  transport_cost: intIn(0, 100000),
  received_service: intIn(0, 1000000),
  received_extra: intIn(0, 1000000),
  refund_paid: intIn(0, 1000000),
  assistant_paid: (v) => (v ? 1 : 0),
  next_appointment: (v, k) => { if (v === '' || v == null) return null; if (!isYmd(v)) throw new HttpError(400, `${k}: วันที่ไม่ถูกต้อง`); return v; },
  review_score: (v, k) => { if (v === '' || v == null) return null; return intIn(1, 5)(v, k); },
  internal_notes: textMax(2000),
  pickup_time: (v, k) => { if (v === '' || v == null) return ''; if (!isTime(v)) throw new HttpError(400, `${k}: เวลาไม่ถูกต้อง`); return v; },
  start_time: (v, k) => { if (!isTime(v)) throw new HttpError(400, `${k}: เวลาไม่ถูกต้อง`); return v; },
  purpose: (v, k) => { if (!PURPOSES.includes(v)) throw new HttpError(400, `${k}: ประเภทธุระไม่ถูกต้อง`); return v; },
  purpose_other: textMax(200),
  stops: (v, k) => { const s = textMax(600)(v, k); const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean); if (lines.length > 3) throw new HttpError(400, 'จุดแวะได้ไม่เกิน 3 บรรทัด'); return lines.join('\n'); },
  fasting: (v, k) => { if (v === '' || v == null) return ''; if (!FASTING[v]) throw new HttpError(400, `${k}: ไม่ถูกต้อง`); return v; },
  second_person: (v) => (v ? 1 : 0),
  evening: (v) => (v ? 1 : 0),
  date: (v, k) => { if (!isYmd(v)) throw new HttpError(400, `${k}: วันที่ไม่ถูกต้อง`); return v; },
  pickup_address: textMax(400, true),
  district: (v, k) => { if (!DISTRICTS.includes(v)) throw new HttpError(400, `${k}: เขตไม่ถูกต้อง`); return v; },
  destination: textMax(200, true),
  errands: textMax(500),
};

const LABELS = {
  discount_pct: 'ส่วนลด%', overtime_min: 'เกินเวลา(นาที)', surcharge_count: 'ค่าบวกเพิ่ม(รายการ)', transport_cost: 'ค่ารถ',
  received_service: 'รับค่าบริการ', received_extra: 'รับส่วนเพิ่ม', refund_paid: 'คืนเงิน', assistant_paid: 'จ่ายผู้ช่วยแล้ว',
  next_appointment: 'นัดครั้งหน้า', review_score: 'คะแนนรีวิว', internal_notes: 'บันทึกภายใน', pickup_time: 'เวลารับ',
  start_time: 'เวลาถึงปลายทาง', purpose: 'ธุระ', purpose_other: 'ธุระ(ระบุ)', stops: 'จุดแวะ', fasting: 'งดอาหาร', second_person: '2 ท่าน', evening: 'ค่าช่วงเย็น', date: 'วันนัด', pickup_address: 'ที่อยู่รับ', district: 'เขต', destination: 'ปลายทาง', errands: 'ธุระอื่น',
};

export async function patch(ctx) {
  const { request, repo, brand, params } = ctx;
  const body = await readJson(request);
  const b = await loadBooking(repo, params.id);
  const set = {};
  const notes = [];
  const settings = await loadSettings(repo, brand);

  for (const [k, fn] of Object.entries(FIELDS)) {
    if (body[k] === undefined) continue;
    const v = fn(body[k], k);
    if (v !== (b[k] ?? (typeof v === 'string' ? '' : null))) set[k] = v;
  }
  if (set.assistant_paid !== undefined) set.assistant_paid_at = set.assistant_paid ? nowIso() : null;

  if (body.assistant_id !== undefined) {
    const aid = body.assistant_id === null || body.assistant_id === '' ? null : Number(body.assistant_id);
    if (aid !== null) {
      if (!Number.isInteger(aid)) throw new HttpError(400, 'assistant_id ไม่ถูกต้อง');
      const a = await repo.getAssistant(aid);
      if (!a) throw new HttpError(400, 'ไม่พบผู้ช่วย');
      if (aid !== (b.assistant_id ?? null)) notes.push(`มอบหมายผู้ช่วย: ${a.nickname} (${tierLabel(a.tier)})`);
      if (aid !== (b.assistant_id ?? null)) set.assistant_pay_pct = TIERS[tierOf(a)].pay_pct; // pay follows the tier of who goes
    } else if (b.assistant_id) { notes.push('ยกเลิกการมอบหมายผู้ช่วย'); set.assistant_pay_pct = 0; }
    if (aid !== (b.assistant_id ?? null)) set.assistant_id = aid;
  }

  if (body.package_key !== undefined && body.package_key !== b.package_key) {
    let rates;
    try { rates = snapshotRates(settings, String(body.package_key), b.tier_requested); } catch { throw new HttpError(400, 'ไม่พบแพ็กเกจ'); }
    Object.assign(set, rates);
    notes.push(`เปลี่ยนแพ็กเกจเป็น ${rates.package_name}`);
  }

  if (body.status !== undefined && body.status !== b.status) {
    const to = String(body.status);
    if (!STATUS[to]) throw new HttpError(400, 'สถานะไม่ถูกต้อง');
    set.status = to;
    notes.push(`สถานะ: ${STATUS[b.status]} → ${STATUS[to]}`);
    const merged = { ...b, ...set };
    if (to === 'paid' && !merged.received_service) {
      set.received_service = computeMoney(merged).upfront;
    }
    if (to === 'paid' || to === 'cancelled') set.payment_due_at = null;
    if (to === 'cancelled') {
      const by = body.cancelled_by === 'business' ? 'business' : body.cancelled_by === 'customer' ? 'customer' : null;
      if (!by) throw new HttpError(400, 'กรุณาเลือกว่าใครเป็นผู้ยกเลิก');
      const at = body.cancelled_at ? new Date(body.cancelled_at) : new Date();
      if (isNaN(at)) throw new HttpError(400, 'เวลายกเลิกไม่ถูกต้อง');
      set.cancelled_by = by;
      set.cancelled_at = at.toISOString();
      set.assistant_arrived = body.assistant_arrived ? 1 : 0;
      set.cancel_hours_before = hoursBefore(merged, set.cancelled_at);
      notes.push(`ยกเลิกโดย${by === 'business' ? 'ธุรกิจ' : 'ลูกค้า'}${set.assistant_arrived ? ' (ผู้ช่วยถึงบ้านแล้ว)' : ''} ก่อนเวลารับ ${set.cancel_hours_before} ชม.`);
    } else if (b.status === 'cancelled') {
      Object.assign(set, { cancelled_by: null, cancelled_at: null, cancel_hours_before: null, assistant_arrived: 0 });
    }
  }

  const changed = Object.keys(set).filter((k) => k in FIELDS);
  if (changed.length) notes.push('แก้ไข: ' + changed.map((k) => k === 'internal_notes' || k === 'pickup_address' ? LABELS[k] : `${LABELS[k] || k} = ${set[k] ?? '-'}`).join(', ').slice(0, 450));

  if (Object.keys(set).length) {
    set.updated_at = nowIso();
    // The admin may overbook on purpose (no capacity check), as before.
    let updated = await repo.updateBooking(b.id, set);
    for (const n of notes) await audit(repo, 'admin', b.id, n.startsWith('สถานะ') ? 'status' : 'update', n);
    if (set.status === 'paid') {
      for (const p of await repo.listPaymentsForBooking(b.id)) if (p.status === 'pending' && p.kind === 'upfront') await repo.updatePayment(p.id, { status: 'paid', paid_at: nowIso(), note: 'admin' });
    }
    // The booking page decision also settles a pending approval card (and is logged as such).
    if (['confirmed', 'paid'].includes(set.status) && b.status === 'new') await closePendingApprovals(ctx, b.id, 'approved', 'admin', 'ยืนยันจากหน้านัด');
    if (set.status === 'cancelled') await closePendingApprovals(ctx, b.id, 'rejected', 'admin', 'ยกเลิกจากหน้านัด');
    if (set.status === 'confirmed' || set.status === 'paid') {
      // Auto-assign only when the admin did not pick an assistant in this request.
      if (body.assistant_id === undefined) updated = await autoAssign(ctx, updated, settings);
      if (set.status === 'confirmed' && updated.line_user_id) await sendConfirmation(ctx, updated, settings);
    }
  }
  return get(ctx);
}

export async function cancelPreview({ repo, params, url }) {
  const b = await loadBooking(repo, params.id);
  const at = url.searchParams.get('at') ? new Date(url.searchParams.get('at')) : new Date();
  if (isNaN(at)) return fail(400, 'เวลาไม่ถูกต้อง');
  const hrs = hoursBefore(b, at.toISOString());
  const c = cancellation({
    base: b.received_service, packagePay: basePrices(b).base_pay, hoursBefore: hrs,
    cancelledBy: url.searchParams.get('by') === 'business' ? 'business' : 'customer',
    assistantArrived: url.searchParams.get('arrived') === '1',
  });
  return json({ ok: true, hours_before: hrs, base: b.received_service, ...c });
}

export async function applyPromo(ctx) {
  const { repo, brand, params } = ctx;
  const b = await loadBooking(repo, params.id);
  const s = await loadSettings(repo, brand);
  if (b.promo_applied) return fail(409, 'นัดนี้ใช้โปรเปิดตัวแล้ว');
  if (!(s.promo_remaining > 0)) return fail(409, 'สิทธิ์โปรเปิดตัวหมดแล้ว');
  await repo.updateBooking(b.id, { discount_pct: s.promo_percent, promo_applied: 1, updated_at: nowIso() });
  s.promo_remaining -= 1;
  await saveSettings(repo, s, brand);
  await audit(repo, 'admin', b.id, 'promo', `ใช้โปรเปิดตัว ลด ${s.promo_percent}% (เหลือ ${s.promo_remaining} สิทธิ์)`);
  return get(ctx);
}

/** Family tracking link for a booking (made on demand; the assistant's "on the way" also makes and sends it). */
export async function trackLinkFor(ctx) {
  const b = await loadBooking(ctx.repo, ctx.params.id);
  if (b.status === 'cancelled') return fail(409, 'นัดนี้ถูกยกเลิกแล้ว');
  const token = await ensureTrackToken(ctx.repo, b);
  const settings = await loadSettings(ctx.repo, ctx.brand);
  await audit(ctx.repo, 'admin', b.id, 'tracking', 'สร้างลิงก์ติดตามสำหรับครอบครัว');
  return json({ ok: true, link: trackLink(siteUrl(ctx, settings) || ctx.origin, token) });
}
