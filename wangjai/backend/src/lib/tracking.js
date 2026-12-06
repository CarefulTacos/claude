// Live location of the assistant during a job, and the family tracking link.
//
// Phases (booking.phase): on_the_way (เดินทางไปรับ) → in_service (ให้บริการ) → returning (กำลังพาไปส่ง) → done.
// booking.phase_times = { on_the_way: ISO, in_service: ISO, returning: ISO, done: ISO }
// booking.last_pos = { lat, lng, acc, at }   (the only position the family ever sees)
// Points: record type "loc-<booking id>", id "<ISO>#<rand>", { lat, lng, acc, at, phase }, deleted after 30 days (TTL).
//   Only the owner sees the trail (admin booking page). Points are accepted only from the lead assistant,
//   only on the day of the job and only while a phase other than done is active.
// Family link: https://<site>/track/#t=<booking id>.<random>. The token sits in the URL fragment (never sent to
//   servers or logs); the page sends it in the Authorization header. Stops working 12 h after done.
import { randomBytes } from 'node:crypto';
import { nowIso } from './http.js';
import { safeEqual } from './auth.js';
import { tierLabel } from '../../../web/src/shared/tiers.js';

export const PHASES = ['on_the_way', 'in_service', 'returning', 'done'];
export const ACTIVE_PHASES = ['on_the_way', 'in_service', 'returning'];
export const PHASE_LABEL = { on_the_way: 'เดินทางไปรับ', in_service: 'ให้บริการ', returning: 'กำลังพาไปส่ง', done: 'ส่งถึงบ้านแล้ว' };
export const LOCATION_TTL_DAYS = 30;
export const LINK_HOURS_AFTER_DONE = 12;
export const MIN_POINT_GAP_MS = 20e3; // ignore pings closer together than this (the page sends about one a minute)

export const locType = (bookingId) => `loc-${bookingId}`;

/** Next allowed phases from the current one (forward only; done is set by check-out). */
export function canMoveTo(current, to) {
  if (!ACTIVE_PHASES.includes(to)) return false;
  const i = current ? PHASES.indexOf(current) : -1;
  return PHASES.indexOf(to) > i && current !== 'done';
}

export function validPoint(body) {
  const lat = Number(body && body.lat), lng = Number(body && body.lng), acc = Number(body && body.accuracy);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;
  const round = (x) => Math.round(x * 1e5) / 1e5; // ~1 m: enough for a map pin, no false precision
  return { lat: round(lat), lng: round(lng), acc: Number.isFinite(acc) && acc >= 0 ? Math.min(Math.round(acc), 100000) : null };
}

/** Store one point (throttled) and the booking's last position. Returns { stored, last_pos }. */
export async function addPoint(repo, b, p, phase, nowMs = Date.now()) {
  const at = new Date(nowMs).toISOString();
  if (b.last_pos && nowMs - Date.parse(b.last_pos.at) < MIN_POINT_GAP_MS) return { stored: false, last_pos: b.last_pos };
  const last_pos = { ...p, at };
  await repo.putRecord(locType(b.id), `${at}#${randomBytes(3).toString('hex')}`, { ...p, at, phase }, { ttlDays: LOCATION_TTL_DAYS });
  await repo.updateBooking(b.id, { last_pos, updated_at: at });
  return { stored: true, last_pos };
}

export async function trail(repo, bookingId) {
  return (await repo.listRecords(locType(bookingId))).map(({ lat, lng, acc, at, phase }) => ({ lat, lng, acc, at, phase })).sort((x, y) => x.at.localeCompare(y.at));
}

/** Give the booking a family tracking token if it has none. Returns the token. */
export async function ensureTrackToken(repo, b) {
  if (b.track_token) return b.track_token;
  const token = `${b.id}.${randomBytes(24).toString('base64url')}`;
  const u = await repo.updateBooking(b.id, { track_token: token, updated_at: nowIso() }, { expect: { track_token: b.track_token ?? null } });
  return u ? token : ((await repo.getBooking(b.id)) || {}).track_token || token;
}

export const trackLink = (base, token) => `${String(base || '').replace(/\/+$/, '')}/track/#t=${token}`;

/** Booking for a family token, or null (unknown, wrong, cancelled, or more than 12 h after done). */
export async function bookingByTrackToken(repo, token, nowMs = Date.now()) {
  const m = /^(\d{1,9})\.[A-Za-z0-9_-]{30,40}$/.exec(String(token || ''));
  if (!m) return null;
  const b = await repo.getBooking(Number(m[1]));
  if (!b || !b.track_token || !(await safeEqual(String(token), b.track_token)) || b.status === 'cancelled') return null;
  const done = (b.phase_times || {}).done;
  if (done && nowMs - Date.parse(done) > LINK_HOURS_AFTER_DONE * 3600e3) return null;
  return b;
}

/** What the family sees: phase timeline, assistant nickname + tier, last position only. */
export function familyView(b, assistant, nowMs = Date.now()) {
  const times = b.phase_times || {};
  const pos = b.phase && b.phase !== 'done' && b.last_pos ? b.last_pos : null;
  return {
    code: b.code, date: b.date, phase: b.phase || null, phase_label: b.phase ? PHASE_LABEL[b.phase] : 'ยังไม่เริ่มเดินทาง',
    timeline: PHASES.map((k) => ({ key: k, label: PHASE_LABEL[k], at: times[k] || null })),
    assistant: assistant ? { nickname: assistant.nickname, tier_label: tierLabel(assistant.tier) } : null,
    last_pos: pos ? { lat: pos.lat, lng: pos.lng, acc: pos.acc, at: pos.at, minutes_ago: Math.max(0, Math.floor((nowMs - Date.parse(pos.at)) / 60e3)) } : null,
  };
}

/** Phase times as Bangkok HH:MM for the coordinator's family report (no coordinates). */
export function phaseClock(b) {
  const out = {};
  for (const [k, iso] of Object.entries(b.phase_times || {})) out[k] = new Date(Date.parse(iso) + 7 * 3600e3).toISOString().slice(11, 16);
  return out;
}
