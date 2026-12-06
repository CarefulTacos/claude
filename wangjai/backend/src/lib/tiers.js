// Assistant tiers on the server: tier changes with history, confirmed safety incidents, the nightly review
// that asks the owner to promote, and the pay uplift copied onto a booking when an assistant is assigned.
// Rules and numbers: web/src/shared/tiers.js. The model is never involved: everything here is code + owner.
//
// Assistant fields: tier (common|experienced|senior), tier_since, tier_review_pending (1 after an automatic
//   drop, until the owner looks), refresher_date (YYYY-MM-DD), cert_verified (0/1), cert_expiry (YYYY-MM-DD),
//   tier_declined_at (owner said "not yet": not asked again for 30 days).
// Records: tier-history/<assistant id> { assistant_id, events: [{ at, from, to, by, reason }] }
//          incident/<INC-…>          { id, assistant_id, booking_id, note, at, confirmed, by }  (kept 3 years)
import { nowIso } from './http.js';
import { audit } from './bookings.js';
import { notifyOwner } from './line.js';
import { requestApproval } from './approvals.js';
import { isReady } from './staff.js';
import { TIERS, tierOf, tierLabel, nextTier, lowerTier, tierChecks, tierStats, eligibleTier, tierRank } from '../../../web/src/shared/tiers.js';

export const INCIDENT_TTL_DAYS = 1095;
const ASK_AGAIN_DAYS = 30;

export const payPctFor = (a) => (a ? TIERS[tierOf(a)].pay_pct : 0);

export async function tierHistory(repo, assistantId) {
  return (await repo.getRecord('tier-history', String(assistantId))) || { assistant_id: assistantId, events: [] };
}

/** Change an assistant's tier and keep the history. Returns the updated assistant. */
export async function setTier(deps, a, to, { by = 'admin', reason = '', reviewPending = false } = {}) {
  const from = tierOf(a);
  const at = nowIso();
  const u = await deps.repo.updateAssistant(a.id, { tier: TIERS[to] ? to : 'common', tier_since: at, tier_review_pending: reviewPending ? 1 : 0, updated_at: at });
  const h = await tierHistory(deps.repo, a.id);
  h.events = [...(h.events || []), { at, from, to, by, reason: String(reason || '').slice(0, 300) }].slice(-50);
  await deps.repo.putRecord('tier-history', String(a.id), h);
  await audit(deps.repo, by === 'admin' ? 'admin' : 'system', null, 'assistant', `${a.nickname}: ${tierLabel(from)} → ${tierLabel(to)}${reason ? ` (${reason})` : ''}`);
  return u;
}

/** A confirmed safety incident: kept on file, and the assistant drops one tier straight away pending review. */
export async function recordIncident(deps, settings, a, { bookingId = null, note = '', by = 'admin' } = {}) {
  const at = nowIso();
  const id = `INC-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const inc = { id, assistant_id: a.id, booking_id: bookingId, note: String(note || '').slice(0, 1000), at, confirmed: true, by };
  await deps.repo.putRecord('incident', id, inc, { ttlDays: INCIDENT_TTL_DAYS, expectVersion: null });
  let u = a;
  const from = tierOf(a);
  if (tierRank(from) > 0) u = await setTier(deps, a, lowerTier(from), { by: 'system', reason: `เหตุด้านความปลอดภัยที่ยืนยันแล้ว ${id}`, reviewPending: true });
  else u = await deps.repo.updateAssistant(a.id, { tier_review_pending: 1, updated_at: at });
  await notifyOwner(deps, settings, `🛑 บันทึกเหตุด้านความปลอดภัยของ ${a.nickname} แล้ว${tierRank(from) > 0 ? ` ระดับลดเป็น${tierLabel(lowerTier(from))}อัตโนมัติ` : ''} รอเจ้าของทบทวน (พักงาน/คงระดับ) ในหลังบ้าน → ผู้ช่วย`);
  return { incident: inc, assistant: u };
}

export async function listIncidents(repo, assistantId = null) {
  const all = await repo.listRecords('incident');
  return (assistantId ? all.filter((i) => i.assistant_id === assistantId) : all).sort((x, y) => y.at.localeCompare(x.at));
}

/** Progress for the portal and the admin page: current tier, the next tier and every check. */
export function tierProgress(a, stats, nowMs = Date.now()) {
  const tier = tierOf(a);
  const next = nextTier(tier);
  return {
    tier, label: tierLabel(tier), pay_pct: TIERS[tier].pay_pct, review_pending: !!a.tier_review_pending,
    stats: { jobs: stats.jobs, rating: stats.rating == null ? null : Math.round(stats.rating * 100) / 100, ratings: stats.ratings },
    next: next ? { tier: next, label: tierLabel(next), pay_pct: TIERS[next].pay_pct, ...tierChecks(next, stats, a, nowMs) } : null,
  };
}

/**
 * Nightly: for each ready, active assistant, compute whether they qualify for the next tier and, if so,
 * ask the owner (approval type "tier"). One step at a time, one open request per assistant, and not again
 * within 30 days of the owner saying "not yet". Nobody is promoted without the owner.
 */
export async function tierReview(deps, s, nowMs = Date.now()) {
  const [assistants, bookings, incidents, pending] = await Promise.all([
    deps.repo.listAssistants(), deps.repo.listBookings(), deps.repo.listRecords('incident'), deps.repo.listApprovals({ status: 'pending' }),
  ]);
  const asked = [];
  for (const a of assistants) {
    if (a.status !== 'active' || !isReady(a) || a.tier_review_pending) continue;
    if (a.tier_declined_at && nowMs - Date.parse(a.tier_declined_at) < ASK_AGAIN_DAYS * 86400e3) continue;
    if (pending.some((p) => p.type === 'tier' && p.assistant_id === a.id)) continue;
    const stats = tierStats(a.id, bookings, incidents);
    const best = eligibleTier(stats, a, nowMs);
    if (tierRank(best) <= tierRank(tierOf(a))) continue;
    const to = nextTier(tierOf(a));
    const checks = tierChecks(to, stats, a, nowMs).checks;
    await requestApproval(deps, s, {
      type: 'tier', extra: { assistant_id: a.id, to_tier: to },
      reasons: checks.map((c) => `✓ ${c.label}`),
      summary: `${a.nickname}: ${tierLabel(tierOf(a))} → ${tierLabel(to)}\nงานที่จบ ${stats.jobs} งาน · คะแนนเฉลี่ย ${stats.rating == null ? '-' : stats.rating.toFixed(2)} (${stats.ratings} รีวิว)\nค่าแรงจะเพิ่มเป็น +${TIERS[to].pay_pct}% ของค่าแพ็กเกจ`,
    });
    asked.push({ id: a.id, to });
  }
  return { asked };
}

/** Owner's answer to a "tier" approval. */
export async function tierDecision(deps, approval, status, note) {
  const a = await deps.repo.getAssistant(approval.assistant_id);
  if (!a) return;
  if (status === 'approved' && tierRank(approval.to_tier) === tierRank(tierOf(a)) + 1) {
    await setTier(deps, a, approval.to_tier, { by: 'admin', reason: `อนุมัติ ${approval.id}${note ? ': ' + note : ''}` });
  } else if (status === 'rejected') {
    await deps.repo.updateAssistant(a.id, { tier_declined_at: nowIso(), updated_at: nowIso() });
  }
}
