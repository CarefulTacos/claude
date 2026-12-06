// /api/admin/assure* : Wangjai Assure subscribers, today's check-in board, incident timelines, dispatches, leads.
// Owner-only screen: the medical info card is shown here and nowhere else.
import { json, fail, readJson, nowIso } from '../lib/http.js';
import { loadSettings } from '../lib/settings.js';
import { audit } from '../lib/bookings.js';
import {
  validateSubscriber, onboardingGaps, getSub, saveSub, createSub, issueLinkCodes, ownerConfirmOk, assureOverview, subscriberTimeline, SUB_STATUS,
} from '../lib/assure.js';
import { isYmd, bkkToday } from '../../../web/src/shared/booking-rules.js';

const SETTING_KEYS = ['agents_assure_enabled', 'assure_caller', 'connect_instance_id', 'connect_contact_flow_id', 'connect_source_phone'];

export async function overview({ repo, brand }) {
  const s = await loadSettings(repo, brand);
  return json({ ok: true, ...(await assureOverview(repo)), settings: Object.fromEntries(SETTING_KEYS.map((k) => [k, s[k]])) });
}

export async function create({ request, repo }) {
  const body = await readJson(request);
  const { errors, value } = validateSubscriber(body, null);
  if (Object.keys(errors).length) return fail(400, 'กรุณาตรวจสอบข้อมูล', { errors });
  const sub = await createSub(repo, value);
  await audit(repo, 'admin', null, 'assure', `เพิ่มสมาชิก Assure ${sub.id} (${sub.plan})`);
  return json({ ok: true, subscriber: sub }, 201);
}

async function load(repo, id) {
  const sub = await getSub(repo, id);
  if (!sub) throw Object.assign(new Error('nf'), { nf: true });
  return sub;
}
const wrap = (fn) => async (ctx) => {
  try { return await fn(ctx); } catch (err) { if (err.nf) return fail(404, 'ไม่พบสมาชิก'); throw err; }
};

export const get = wrap(async ({ repo, params }) => {
  const sub = await load(repo, params.as);
  return json({ ok: true, subscriber: { ...sub, gaps: onboardingGaps(sub) }, timeline: await subscriberTimeline(repo, sub.id) });
});

export const update = wrap(async ({ request, repo, params }) => {
  const sub = await load(repo, params.as);
  const { errors, value } = validateSubscriber(await readJson(request), sub);
  if (Object.keys(errors).length) return fail(400, 'กรุณาตรวจสอบข้อมูล', { errors });
  const saved = await saveSub(repo, value);
  await audit(repo, 'admin', null, 'assure', `แก้ไขสมาชิก Assure ${sub.id}`);
  return json({ ok: true, subscriber: saved });
});

/** { status: active | paused | cancelled }. active needs onboarding complete (consent, key holder, address, contact). */
export const setStatus = wrap(async ({ request, repo, params }) => {
  const sub = await load(repo, params.as);
  const body = await readJson(request);
  const status = String(body.status || '');
  if (!['active', 'paused', 'cancelled'].includes(status)) return fail(400, 'สถานะไม่ถูกต้อง');
  if (sub.status === 'cancelled') return fail(409, 'สมาชิกนี้ยกเลิกแล้ว');
  if (status === 'active') {
    const gaps = onboardingGaps(sub);
    if (gaps.length) return fail(400, `ยังขาด: ${gaps.join(', ')}`, { errors: { status: gaps.join(', ') } });
    if (!sub.onboarded_at) sub.onboarded_at = nowIso();
  }
  if (status === 'cancelled') sub.cancelled_at = nowIso();
  sub.status = status;
  const saved = await saveSub(repo, sub);
  await audit(repo, 'admin', null, 'assure', `Assure ${sub.id}: ${SUB_STATUS[status]}`);
  return json({ ok: true, subscriber: saved });
});

/** { until: 'YYYY-MM-DD' | null } away from home: no check-ins until that day (inclusive). */
export const setAway = wrap(async ({ request, repo, params }) => {
  const sub = await load(repo, params.as);
  const body = await readJson(request);
  const until = body.until ? String(body.until) : null;
  if (until && (!isYmd(until) || until < bkkToday())) return fail(400, 'เลือกวันที่ตั้งแต่วันนี้เป็นต้นไป');
  sub.away_until = until;
  return json({ ok: true, subscriber: await saveSub(repo, sub) });
});

export const linkCodes = wrap(async ({ repo, params }) => {
  const sub = await load(repo, params.as);
  return json({ ok: true, codes: await issueLinkCodes(repo, sub) });
});

export const confirmOk = wrap(async (ctx) => {
  const { repo, brand, params } = ctx;
  const sub = await load(repo, params.as);
  const s = await loadSettings(repo, brand);
  const closed = await ownerConfirmOk(ctx, s, sub);
  await audit(repo, 'admin', null, 'assure', `Assure ${sub.id}: เจ้าของยืนยันว่าปลอดภัย (${closed.length})`);
  return json({ ok: true, closed });
});

export async function dispatchDone({ request, repo, params }) {
  const d = await repo.getRecord('assure-dispatch', params.dsp);
  if (!d) return fail(404, 'ไม่พบรายการ');
  const body = await readJson(request);
  const saved = await repo.putRecord('assure-dispatch', d.id, { ...d, status: 'done', done_at: nowIso(), note: String(body.note || '').replace(/[<>]/g, '').slice(0, 500) }, { ttlDays: 365 });
  await audit(repo, 'admin', null, 'assure', `ส่งผู้ช่วย ${d.id} เสร็จแล้ว`);
  return json({ ok: true, dispatch: saved });
}

export async function leadStatus({ request, repo, params }) {
  const l = await repo.getRecord('assure-lead', params.lead);
  if (!l) return fail(404, 'ไม่พบรายการ');
  const status = String((await readJson(request)).status || '');
  if (!['new', 'contacted', 'converted', 'closed'].includes(status)) return fail(400, 'สถานะไม่ถูกต้อง');
  return json({ ok: true, lead: await repo.putRecord('assure-lead', l.id, { ...l, status }, { ttlDays: 180 }) });
}
