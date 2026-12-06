// Public API: GET /api/config, GET /api/availability, POST /api/bookings, GET /api/pay/:id(/qr.png),
// GET/POST /api/apply (job application), /api/staff/* (assistant portal, see staff.js),
// GET /api/assure/plans, POST /api/assure/interest (Wangjai Assure sign-up interest)
import QRCode from 'qrcode';
import { json, fail, readJson, handleError, sameOrigin, clientIp, nowIso, siteOrigin, accessToken } from '../lib/http.js';
import { loadSettings } from '../lib/settings.js';
import { hit } from '../lib/ratelimit.js';
import { requestApproval, holdReasons, isFirstBooking } from '../lib/approvals.js';
import { thaiDate, STATUS } from '../lib/bookings.js';
import { safeEqual } from '../lib/auth.js';
import { validateBooking, bkkToday, addDays, isEveningStart, CONSENT_VERSION } from '../../../web/src/shared/booking-rules.js';
import { snapshotRates, computeMoney } from '../../../web/src/shared/pricing.js';
import { handleStaff, apply, applyQuestions } from './staff.js';
import { notifyOwner } from '../lib/line.js';
import { validateLead, saveLead } from '../lib/assure.js';
import { ASSURE_PLANS, assurePrice, ASSURE_ONBOARDING_FEE, ASSURE_DISPATCH_FEE, NOT_EMERGENCY, ASSURE_CONSENT_VERSION } from '../../../web/src/shared/assure-plans.js';
import { TIERS, TIER_KEYS } from '../../../web/src/shared/tiers.js';
import { bookingByTrackToken, familyView } from '../lib/tracking.js';

export async function config(ctx) {
  const s = await loadSettings(ctx.repo, ctx.brand);
  const today = bkkToday();
  return json({
    ok: true,
    today,
    minDate: addDays(today, s.lead_days),
    maxDate: addDays(today, 183),
    packages: s.packages.map(({ key, name, hours, price }) => ({ key, name, hours, price })),
    ot_block_min: s.ot_block_min, ot_customer: s.ot_customer, surcharge_customer: s.surcharge_customer,
    second_person_surcharge_percent: s.second_person_surcharge_percent, evening_surcharge: s.evening_surcharge,
    promo_percent: s.promo_percent, promo_remaining: s.promo_remaining,
    line_id: s.line_id, confirm_within: s.confirm_within, outer_districts: s.outer_districts,
    lead_days: s.lead_days, consent_version: CONSENT_VERSION,
    tiers: TIER_KEYS.map((k) => ({ key: k, label: TIERS[k].customer_label, customer_pct: TIERS[k].customer_pct })),
  });
}

/** Dates in [minDate, maxDate] that are at capacity. */
export async function fullDates(repo, s, from, to) {
  const counts = await repo.activeCountsByDate(from, to);
  return Object.keys(counts).filter((d) => counts[d] >= s.max_per_day).sort();
}

export async function availability(ctx) {
  const s = await loadSettings(ctx.repo, ctx.brand);
  const today = bkkToday();
  const minDate = addDays(today, s.lead_days);
  const maxDate = addDays(today, 183);
  return json({ ok: true, today, minDate, maxDate, full: await fullDates(ctx.repo, s, minDate, maxDate) }, 200, { 'Cache-Control': 'no-store' });
}

/** Build a booking row from validated input (shared with the LINE agent). */
export function bookingRow(v, s, extra = {}) {
  const now = nowIso();
  const rates = snapshotRates(s, v.package_key, v.tier);
  return {
    status: 'new',
    booker_name: v.booker_name, booker_phone: v.booker_phone, booker_line: v.booker_line, relationship: v.relationship,
    elder_name: v.elder_name, elder_age: v.elder_age, elder_phone: v.elder_phone || null, mobility: v.mobility,
    communication: v.communication, communication_other: v.communication_other, health_notes: v.health_notes, can_stand: v.can_stand ? 1 : 0,
    emergency_phone: v.emergency_phone, date: v.date, pickup_time: '', pickup_address: v.pickup_address, district: v.district,
    maps_link: v.maps_link, purpose: v.purpose, purpose_other: v.purpose_other, destination: v.destination, stops: v.stops,
    start_time: v.start_time, fasting: v.fasting, second_person: v.second_person ? 1 : 0, evening: isEveningStart(v.start_time) ? 1 : 0,
    errands: v.errands, transport_mode: v.transport_mode,
    consent_terms: 1, consent_health: 1, consent_elder: 1, consent_photo: v.consent_photo ? 1 : 0,
    consent_version: CONSENT_VERSION, consent_at: now, heard_from: v.heard_from,
    ...rates,
    assistant_id: null, discount_pct: 0, promo_applied: 0, overtime_min: 0,
    surcharge_count: (s.outer_districts || []).includes(v.district) ? 1 : 0,
    transport_cost: 0, received_service: 0, received_extra: 0, refund_paid: 0, assistant_paid: 0, assistant_paid_at: null,
    cancelled_by: null, cancelled_at: null, cancel_hours_before: null, assistant_arrived: 0, next_appointment: null, review_score: null,
    internal_notes: '', anonymized_at: null, line_user_id: null, channel: 'web', payment_due_at: null,
    created_at: now, updated_at: now,
    ...extra,
  };
}

export async function createBooking(ctx) {
  const { request, repo } = ctx;
  if (!sameOrigin(request)) return fail(403, 'ไม่อนุญาต');
  const body = await readJson(request);

  // Honeypot: real people never see this field. Pretend success, store nothing.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return json({ ok: true, code: `${ctx.brand.bookingPrefix || 'WJ'}-0000`, received: true });
  }

  const limit = Number(ctx.env.BOOKING_RATE_LIMIT) > 0 ? Number(ctx.env.BOOKING_RATE_LIMIT) : 5;
  const count = await hit(repo, ctx.rateSalt, 'booking', clientIp(request), 3600);
  if (count > limit) return fail(429, 'ส่งคำขอจองบ่อยเกินไป กรุณาลองใหม่ภายหลัง หรือติดต่อทาง LINE');

  const s = await loadSettings(repo, ctx.brand);
  const today = bkkToday();
  const { errors, value: v } = validateBooking(body, {
    minDate: addDays(today, s.lead_days), maxDate: addDays(today, 183), packageKeys: s.packages.map((p) => p.key),
  });
  if (Object.keys(errors).length) return fail(400, 'กรุณาตรวจสอบข้อมูล', { errors });

  const row = bookingRow(v, s);
  const b = await repo.createBooking(row, { maxPerDay: s.max_per_day });
  if (!b) return fail(409, 'วันนี้คิวเต็มแล้ว กรุณาเลือกวันอื่น', { errors: { date: 'วันนี้คิวเต็มแล้ว' } });
  await repo.addAudit({ at: row.created_at, actor: 'public', booking_id: b.id, action: 'create', detail: 'จองผ่านเว็บ' });

  // Web bookings always wait for the owner (as before); the owner also gets the LINE approve/reject card.
  await requestApproval(ctx, s, { type: 'booking', booking: b, reasons: holdReasons(b, s, { channel: 'web', first: await isFirstBooking(repo, b) }) });

  const m = computeMoney(row);
  return json({
    ok: true, code: b.code,
    summary: {
      date: v.date, date_label: thaiDate(v.date), start_time: v.start_time, purpose: v.purpose_other || v.purpose, destination: v.destination,
      stops: v.stops, second_person: !!v.second_person, tier_label: TIERS[v.tier].customer_label,
      district: v.district, elder_name: v.elder_name, package_name: row.package_name,
      estimate: m.upfront, surcharge: m.surcharge, promo_percent: s.promo_remaining > 0 ? s.promo_percent : 0,
    },
    line_id: s.line_id, confirm_within: s.confirm_within,
  }, 201);
}

async function loadPayment(ctx, id, token) {
  if (!/^PAY-\d{6,}$/.test(id || '')) return null;
  const p = await ctx.repo.getPayment(id);
  if (!p || !(await safeEqual(String(token || ''), p.token))) return null;
  return p;
}

/** Payment page data (pay.html). Token-protected; shows no personal data beyond the booking code. */
export async function payment(ctx) {
  const p = await loadPayment(ctx, ctx.params.id, ctx.url.searchParams.get('t'));
  if (!p) return fail(404, 'ไม่พบรายการชำระเงิน');
  const b = await ctx.repo.getBooking(p.booking_id);
  return json({
    ok: true, id: p.id, code: p.code, amount: p.amount, kind: p.kind, status: p.status, provider: p.provider, due_at: p.due_at,
    booking_status: b ? STATUS[b.status] : '', date_label: b ? thaiDate(b.date) : '',
    emv_payload: p.status === 'pending' ? p.emv_payload || null : null, qr_image_url: p.status === 'pending' ? p.qr_image_url || null : null,
  });
}

export async function paymentQrPng(ctx) {
  const p = await loadPayment(ctx, ctx.params.id, ctx.url.searchParams.get('t'));
  if (!p || !p.emv_payload || p.status !== 'pending') return fail(404, 'ไม่พบ');
  const png = await QRCode.toBuffer(p.emv_payload, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 600 });
  return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

// ---------- Wangjai Assure ----------
export async function assurePlans(ctx) {
  const s = await loadSettings(ctx.repo, ctx.brand);
  return json({
    ok: true, open: s.agents_assure_enabled !== false,
    plans: ASSURE_PLANS.map((p) => ({ ...p, annual: assurePrice(p.key, 'annual').period })),
    onboarding_fee: ASSURE_ONBOARDING_FEE, dispatch_fee: ASSURE_DISPATCH_FEE, not_emergency: NOT_EMERGENCY, consent_version: ASSURE_CONSENT_VERSION, line_id: s.line_id,
  });
}

/** Interest form on assure.html: stores a lead (180 days) and tells the owner. Nothing is charged here. */
export async function assureInterest(ctx) {
  const { request, repo } = ctx;
  if (!sameOrigin(request)) return fail(403, 'ไม่อนุญาต');
  const body = await readJson(request);
  if (typeof body.website === 'string' && body.website.trim()) return json({ ok: true }, 201);
  if ((await hit(repo, ctx.rateSalt, 'assure-lead', clientIp(request), 3600)) > 3) return fail(429, 'ส่งคำขอบ่อยเกินไป ลองใหม่ภายหลัง หรือทักทาง LINE');
  const { errors, value } = validateLead(body);
  if (Object.keys(errors).length) return fail(400, 'กรุณาตรวจสอบข้อมูล', { errors });
  const id = await saveLead(repo, { ...value, consent_version: ASSURE_CONSENT_VERSION });
  const s = await loadSettings(repo, ctx.brand);
  await notifyOwner(ctx, s, `🌿 สนใจ Assure ${id}: ${value.name} ${value.phone}${value.plan ? ' · ' + value.plan : ''} (${value.for_whom === 'family' ? 'สมัครให้ครอบครัว' : 'สมัครเอง'}${value.language === 'en' ? ', English' : ''}) ดูในหน้า Assure`);
  return json({ ok: true }, 201);
}

/** Family tracking page data (/track/). Token in the X-Access-Token header; last position only. */
export async function track(ctx) {
  const token = accessToken(ctx.request);
  const b = await bookingByTrackToken(ctx.repo, token);
  if (!b) {
    await hit(ctx.repo, ctx.rateSalt, 'track-auth', clientIp(ctx.request), 900);
    return fail(404, 'ลิงก์ไม่ถูกต้องหรือหมดอายุแล้ว');
  }
  const a = b.assistant_id ? await ctx.repo.getAssistant(b.assistant_id) : null;
  return json({ ok: true, ...familyView(b, a) }, 200, { 'Cache-Control': 'no-store' });
}

// ---------- router ----------
const ROUTES = [
  ['GET', /^\/api\/config$/, config],
  ['GET', /^\/api\/availability$/, availability],
  ['POST', /^\/api\/bookings$/, createBooking],
  ['GET', /^\/api\/pay\/(PAY-\d+)$/, payment],
  ['GET', /^\/api\/pay\/(PAY-\d+)\/qr\.png$/, paymentQrPng],
  ['GET', /^\/api\/apply$/, applyQuestions],
  ['GET', /^\/api\/track$/, track],
  ['POST', /^\/api\/apply$/, apply],
  ['GET', /^\/api\/assure\/plans$/, assurePlans],
  ['POST', /^\/api\/assure\/interest$/, assureInterest],
];

export async function handlePublic(request, deps) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method.toUpperCase();
  if (path.startsWith('/api/staff/')) return handleStaff(request, deps);
  let matched = false;
  for (const [m, re, fn] of ROUTES) {
    const hitm = re.exec(path);
    if (!hitm) continue;
    matched = true;
    if (m !== method) continue;
    try {
      return await fn({ ...deps, request, url, params: { id: hitm[1] }, origin: siteOrigin(request) });
    } catch (err) { return handleError(err); }
  }
  return matched ? fail(405, 'Method not allowed') : fail(404, 'ไม่พบ');
}
