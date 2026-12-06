// What the manager agent watches: per-day counters of every agent call (ok / failed / error / held / blocked /
// rejected) and every scheduled job run, kept as atomic counters in the table (expire after 40 days).
// instrumentAgents wraps deps.agents once, so every caller is counted without changing call sites.
// It also writes the activity line shown in the "AI team office" page (lib/activity.js).
import { markBusy, logActivity, refOf, TASK_LABEL } from './activity.js';

const TTL_DAYS = 40;
const bkkDay = (ms) => Math.floor((ms / 1000 + 7 * 3600) / 86400); // day number, Bangkok
export const dayWindow = (ms) => bkkDay(ms) * 86400;

export const OUTCOMES = ['ok', 'failed', 'error', 'held', 'blocked', 'rejected'];
/** Every metric key the manager reads ("role.kind"). */
export const AGENT_KINDS = {
  reviewer: ['action', 'reply', 'grade', 'check'], owner_brief: ['brief'], auditor: ['audit'],
  trainer: ['roleplay', 'ask'], coordinator: ['family_report'], recruiter: ['screen'], bookkeeper: ['slip', 'payroll'],
  marketer: ['posts'], manager: ['report'], analyst: ['report'],
};

export async function countMetric(repo, key, nowMs = Date.now(), add = 1) {
  try {
    const win = dayWindow(nowMs);
    await repo.rateHit('agentstat', key, win, add, win + TTL_DAYS * 86400);
  } catch (err) { console.warn('metric not counted', key, err.message); }
}

function outcomeOf(role, kind, r) {
  if (!r || r.failed) return 'failed';
  if (kind === 'action' && r.verdict && r.verdict !== 'pass') return 'held';
  if ((kind === 'reply' || kind === 'check') && r.verdict && r.verdict !== 'pass') return 'blocked';
  if (kind === 'grade' && r.pass === false) return 'blocked';
  return 'ok';
}

/** Same agents object, with every call counted. */
export function instrumentAgents(agents, repo, now = () => Date.now()) {
  if (!agents || agents.instrumented) return agents;
  const wrap = (role, kind, fn) => async (...a) => {
    const t0 = now();
    const ref = refOf(a.slice(1));
    const busy = markBusy(repo, role, kind, ref, t0);
    try {
      const r = await fn(...a);
      const outcome = outcomeOf(role, kind, r);
      await busy;
      await countMetric(repo, `${role}.${kind}.${outcome}`, now());
      await logActivity(repo, { role, kind, outcome, ref, ms: now() - t0, note: TASK_LABEL[`${role}.${kind}`] || kind }, now());
      return r;
    } catch (err) {
      await busy;
      await countMetric(repo, `${role}.${kind}.error`, now());
      await logActivity(repo, { role, kind, outcome: 'error', ref, ms: now() - t0, note: `${TASK_LABEL[`${role}.${kind}`] || kind}: ระบบล่ม` }, now());
      throw err;
    }
  };
  return {
    ...agents, instrumented: true,
    ...(agents.review ? { review: (kind, ...a) => wrap('reviewer', kind, agents.review.bind(agents))(kind, ...a) } : {}),
    ...(agents.brief ? { brief: wrap('owner_brief', 'brief', agents.brief.bind(agents)) } : {}),
    ...(agents.audit ? { audit: wrap('auditor', 'audit', agents.audit.bind(agents)) } : {}),
    ...(agents.staff ? { staff: (role, kind, ...a) => wrap(role, kind, agents.staff.bind(agents))(role, kind, ...a) } : {}),
  };
}

/** Counts for one Bangkok day: { "role.kind": { ok, failed, error, held, blocked, rejected, total } } (only non-zero). */
export async function agentStats(repo, nowMs) {
  const win = dayWindow(nowMs);
  const out = {};
  for (const [role, kinds] of Object.entries(AGENT_KINDS)) {
    for (const kind of kinds) {
      const row = {};
      for (const o of OUTCOMES) row[o] = await repo.ratePeek('agentstat', `${role}.${kind}.${o}`, win);
      row.total = OUTCOMES.filter((o) => o !== 'rejected').reduce((t, o) => t + row[o], 0);
      if (row.total || row.rejected) out[`${role}.${kind}`] = row;
    }
  }
  return out;
}

// ---------- scheduled jobs ----------
export async function recordJobRun(repo, name, { ok, error = '' }, nowMs = Date.now()) {
  try {
    await countMetric(repo, `job.${name}.${ok ? 'ok' : 'error'}`, nowMs);
    if (!ok) {
      const cur = (await repo.getRecord('jobrun', name)) || { name, version: 0 };
      await repo.putRecord('jobrun', name, { ...cur, last_error_at: new Date(nowMs).toISOString(), last_error: String(error).slice(0, 300) });
    }
  } catch (err) { console.warn('job run not recorded', name, err.message); }
}

export async function jobStats(repo, names, nowMs) {
  const win = dayWindow(nowMs);
  const out = {};
  for (const n of names) {
    const ok = await repo.ratePeek('agentstat', `job.${n}.ok`, win);
    const error = await repo.ratePeek('agentstat', `job.${n}.error`, win);
    if (ok || error) out[n] = { ok, error };
  }
  return out;
}
