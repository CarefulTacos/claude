// Assistant tiers (brand-neutral, pure functions; used by the booking page, the backend and the tests).
//   common       ผู้ช่วย          passed training + shadow job
//   experienced  ผู้ช่วยชำนาญ     ≥30 jobs, rating ≥4.6, no confirmed safety incident in 90 days, refresher done
//   senior       ผู้ช่วยอาวุโส    ≥120 jobs, rating ≥4.8, ≥12 months, first-aid/BLS certificate verified by the owner
// customer_pct: what a family pays on top of the package when they ask for at least that tier.
// pay_pct:      what an assistant of that tier earns on top of the package pay (whatever the family asked for).
// The same numbers are written in brand.config.json ("tiers") for people to read; a test keeps them equal.
export const TIER_KEYS = ['common', 'experienced', 'senior'];
export const TIERS = Object.freeze({
  common: { key: 'common', rank: 0, label: 'ผู้ช่วย', customer_label: 'ผู้ช่วยทั่วไป', customer_pct: 0, pay_pct: 0 },
  experienced: { key: 'experienced', rank: 1, label: 'ผู้ช่วยชำนาญ', customer_label: 'ผู้ช่วยชำนาญ', customer_pct: 10, pay_pct: 15 },
  senior: { key: 'senior', rank: 2, label: 'ผู้ช่วยอาวุโส', customer_label: 'ผู้ช่วยอาวุโส', customer_pct: 20, pay_pct: 30 },
});
export const TIER_RULES = Object.freeze({
  experienced: { min_jobs: 30, min_rating: 4.6, clean_days: 90, refresher_days: 365 },
  senior: { min_jobs: 120, min_rating: 4.8, clean_days: 90, min_months: 12, certificate: true },
});
export const MENTOR_BONUS = 200; // baht to a senior for each shadow job they sign off

export const tierKey = (t) => (TIERS[t] ? t : 'common');
export const tierOf = (a) => tierKey(a && a.tier);
export const tierRank = (t) => TIERS[tierKey(t)].rank;
export const tierLabel = (t) => TIERS[tierKey(t)].label;
export const nextTier = (t) => TIER_KEYS[tierRank(t) + 1] || null;
export const lowerTier = (t) => TIER_KEYS[Math.max(0, tierRank(t) - 1)];

/**
 * Progress of an assistant towards a tier.
 * stats: { jobs, rating (average or null), ratings (count), last_incident_at (ISO or null) }
 * a:     assistant { activated_at|trained_date|created_at, refresher_date, cert_verified, cert_expiry }
 * Returns { tier, ok, checks: [{ key, label, ok, have, need }] }.
 */
export function tierChecks(target, stats, a, nowMs = Date.now()) {
  const r = TIER_RULES[target];
  if (!r) return { tier: target, ok: true, checks: [] };
  const day = 86400e3;
  const checks = [];
  checks.push({ key: 'jobs', label: `งานที่จบแล้ว ${r.min_jobs} งาน`, have: stats.jobs || 0, need: r.min_jobs, ok: (stats.jobs || 0) >= r.min_jobs });
  const rating = stats.rating == null ? null : Math.round(stats.rating * 100) / 100;
  checks.push({ key: 'rating', label: `คะแนนเฉลี่ย ${r.min_rating} ขึ้นไป`, have: rating, need: r.min_rating, ok: rating !== null && rating >= r.min_rating });
  const incidentDays = stats.last_incident_at ? Math.floor((nowMs - Date.parse(stats.last_incident_at)) / day) : null;
  checks.push({ key: 'clean', label: `ไม่มีเหตุด้านความปลอดภัย ${r.clean_days} วัน`, have: incidentDays, need: r.clean_days, ok: incidentDays === null || incidentDays >= r.clean_days });
  if (r.refresher_days) {
    const ok = !!(a && a.refresher_date) && nowMs - Date.parse(a.refresher_date + 'T00:00:00+07:00') <= r.refresher_days * day;
    checks.push({ key: 'refresher', label: 'ทบทวนบทเรียนภายใน 1 ปี', have: (a && a.refresher_date) || null, need: true, ok });
  }
  if (r.min_months) {
    const since = (a && (a.activated_at || a.trained_date || a.created_at)) || null;
    const months = since ? Math.floor((nowMs - Date.parse(since.length === 10 ? since + 'T00:00:00+07:00' : since)) / (30.44 * day)) : 0;
    checks.push({ key: 'months', label: `ทำงานกับเรา ${r.min_months} เดือน`, have: months, need: r.min_months, ok: months >= r.min_months });
  }
  if (r.certificate) {
    const today = new Date(nowMs + 7 * 3600e3).toISOString().slice(0, 10);
    const ok = !!(a && a.cert_verified) && !!(a && a.cert_expiry) && a.cert_expiry >= today;
    checks.push({ key: 'cert', label: 'ใบรับรองปฐมพยาบาล/BLS ที่เจ้าของตรวจแล้วและยังไม่หมดอายุ', have: ok, need: true, ok });
  }
  return { tier: target, ok: checks.every((c) => c.ok), checks };
}

/** Highest tier the assistant qualifies for (one step at a time is applied by the caller). */
export function eligibleTier(stats, a, nowMs = Date.now()) {
  let best = 'common';
  for (const t of ['experienced', 'senior']) if (tierChecks(t, stats, a, nowMs).ok) best = t;
  return best;
}

/** Job statistics of one assistant from bookings (lead jobs that are done) and confirmed incidents. */
export function tierStats(assistantId, bookings, incidents = []) {
  const done = bookings.filter((b) => b.assistant_id === assistantId && b.status === 'done');
  const scores = done.map((b) => Number(b.review_score)).filter((n) => n >= 1 && n <= 5);
  const mine = incidents.filter((i) => i.assistant_id === assistantId && i.confirmed).map((i) => i.at).sort();
  return {
    jobs: done.length,
    ratings: scores.length,
    rating: scores.length ? scores.reduce((s, n) => s + n, 0) / scores.length : null,
    last_incident_at: mine.length ? mine[mine.length - 1] : null,
  };
}
