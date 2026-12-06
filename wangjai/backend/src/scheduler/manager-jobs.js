// The manager agent: watches every agent and scheduled job (called through runJob in jobs.js).
//   manager-check  hourly  code reads today's counters. An agent that is clearly broken (≥ 5 calls today and
//                          ≥ 60 % failed/errored), or a coordinator whose family reports keep being rejected,
//                          is paused: its setting is turned off, so its work falls back to the owner exactly as
//                          when the owner switches it off. The owner is told at once and can turn it back on
//                          (then the manager waits 24 h before pausing it again).
//                          The reviewer, the chat bot and the trainer are never paused (pausing the reviewer
//                          would remove the safety check); the owner gets an urgent alert instead.
//   manager        07:10   the manager agent writes yesterday's report (numbers by code, checked).
// The manager cannot approve, pay, book, hire, or change any rule in code.
import { notifyOwner } from '../lib/line.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import { audit } from '../lib/bookings.js';
import { nowIso } from '../lib/http.js';
import { staffAgent } from '../lib/staff.js';
import { agentStats, jobStats, AGENT_KINDS, dayWindow } from '../lib/agent-health.js';
import { logActivity, CHARACTERS } from '../lib/activity.js';
import { bkkToday, addDays } from '../../../web/src/shared/booking-rules.js';

export const PAUSABLE = {
  coordinator: 'agents_coordinator_enabled', recruiter: 'agents_recruiter_enabled', bookkeeper: 'agents_bookkeeper_enabled',
  marketer: 'agents_marketer_enabled', analyst: 'agents_analyst_enabled', owner_brief: 'agents_owner_brief_enabled', auditor: 'agents_audit_enabled',
};
export const ROLE_TH = {
  reviewer: 'ผู้ตรวจ', owner_brief: 'ผู้ช่วยเจ้าของ', auditor: 'ผู้ตรวจย้อนหลัง', trainer: 'ผู้ฝึกสอน', coordinator: 'ผู้ประสานงาน',
  recruiter: 'ผู้คัดกรองผู้สมัคร', bookkeeper: 'ผู้ช่วยบัญชี', marketer: 'ผู้ช่วยการตลาด', analyst: 'นักวิเคราะห์โอกาสตลาด', manager: 'ผู้จัดการ', guardian: 'ผู้ดูแลเช็กอิน Assure',
};
const WATCHED_JOBS = ['reminders', 'payment-expiry', 'post-visit', 'digest', 'followups', 'approvals', 'owner-brief', 'audit', 'analytics-export',
  'coordinate', 'family-report', 'screen-applicant', 'payroll', 'marketing', 'analyst', 'assure', 'tiers'];
const MIN_CALLS = 5, BROKEN = 0.6;

/** Per-role totals from the per-kind counters. */
export function byRole(stats) {
  const out = {};
  for (const [role, kinds] of Object.entries(AGENT_KINDS)) {
    const r = { total: 0, bad: 0, held: 0, blocked: 0, rejected: 0 };
    for (const k of kinds) {
      const x = stats[`${role}.${k}`];
      if (!x) continue;
      r.total += x.total; r.bad += x.failed + x.error; r.held += x.held; r.blocked += x.blocked; r.rejected += x.rejected;
    }
    if (r.total || r.rejected) out[role] = r;
  }
  return out;
}

/** Work that is waiting longer than it should (computed by code). */
export async function stuckItems(repo, nowMs) {
  const ago = (ms) => new Date(nowMs - ms).toISOString();
  const out = [];
  const approvals = (await repo.listApprovals({ status: 'pending' })).filter((a) => a.created_at < ago(6 * 3600e3));
  if (approvals.length) out.push({ key: 'approvals', text: `รออนุมัติเกิน 6 ชม. ${approvals.length} รายการ`, count: approvals.length });
  const today = bkkToday(nowMs);
  const reports = (await repo.listBookings({ from: addDays(today, -3), to: today })).filter((b) => b.family_report_status === 'working' && b.checkout_at < ago(30 * 60e3));
  if (reports.length) out.push({ key: 'reports', text: `รายงานถึงครอบครัวค้าง ${reports.length} นัด: ${reports.map((b) => b.code).join(', ')}`, count: reports.length });
  const apps = (await repo.listRecords('application')).filter((a) => a.status === 'new' && a.created_at < ago(2 * 3600e3));
  if (apps.length) out.push({ key: 'applications', text: `ใบสมัครยังไม่ได้คัดกรอง ${apps.length} ใบ`, count: apps.length });
  const trainees = (await repo.listAssistants()).filter((a) => a.training_status === 'awaiting_shadow' && a.status === 'active');
  if (trainees.length) out.push({ key: 'shadow', text: `ผู้ช่วยใหม่รองานคู่ ${trainees.length} คน: ${trainees.map((a) => a.nickname).join(', ')}`, count: trainees.length });
  return out;
}

async function alertedToday(repo, nowMs) {
  const id = `alerts-${dayWindow(nowMs)}`;
  return { id, rec: (await repo.getRecord('manager', id)) || { keys: [], version: 0 } };
}

export async function managerCheck(deps, s, nowMs) {
  if (s.agents_manager_enabled === false) return { skipped: 'off' };
  const roles = byRole(await agentStats(deps.repo, nowMs));
  const jobs = await jobStats(deps.repo, WATCHED_JOBS, nowMs);
  const { id, rec } = await alertedToday(deps.repo, nowMs);
  const fresh = (key) => !rec.keys.includes(key);
  const alerts = [], paused = [];

  let settings = await loadSettings(deps.repo, deps.brand);
  for (const [role, r] of Object.entries(roles)) {
    const broken = r.total >= MIN_CALLS && r.bad / r.total >= BROKEN;
    const rejected = role === 'coordinator' && r.rejected >= 3 && r.rejected / Math.max(r.total, 1) >= BROKEN;
    if (!broken && !rejected) continue;
    const why = broken ? `ล่มหรือตอบผิดรูปแบบ ${r.bad}/${r.total} ครั้งวันนี้` : `ผู้ตรวจตีกลับรายงาน ${r.rejected}/${r.total} ฉบับวันนี้`;
    const flag = PAUSABLE[role];
    const p = flag && (settings.agents_paused || {})[flag];
    const recentlyCleared = p && p.cleared_at && Date.parse(p.cleared_at) > nowMs - 24 * 3600e3;
    if (flag && settings[flag] !== false && !recentlyCleared) {
      settings = { ...settings, [flag]: false, agents_paused: { ...(settings.agents_paused || {}), [flag]: { at: nowIso(), reason: why } } };
      await saveSettings(deps.repo, settings, deps.brand);
      await audit(deps.repo, 'manager', null, 'settings', `ผู้จัดการ AI พัก${ROLE_TH[role]}: ${why}`);
      paused.push(role);
      await logActivity(deps.repo, { role: 'manager', kind: 'pause', outcome: 'held', note: `พัก${(CHARACTERS.find((c) => c.role === role) || {}).name || ROLE_TH[role]} (${ROLE_TH[role]}): ${why}` }, nowMs);
      alerts.push(`⏸ พัก${ROLE_TH[role]}แล้ว (${why}) งานส่วนนี้จะส่งให้คุณทำเองเหมือนตอนปิด เปิดกลับได้ในหลังบ้าน → ตั้งค่า → ทีม AI`);
    } else if (!flag && fresh(`broken.${role}`)) {
      rec.keys.push(`broken.${role}`);
      alerts.push(role === 'reviewer'
        ? `🚨 ผู้ตรวจ${why} ระบบปลอดภัยไว้ก่อน: บอทจะพักทุกเรื่องที่ตรวจไม่ได้ให้คุณดู ตรวจ Bedrock/AgentCore หรือแจ้งนักพัฒนา`
        : `⚠️ ${ROLE_TH[role] || role}${why} ตรวจ Bedrock/AgentCore หรือแจ้งนักพัฒนา`);
    }
  }
  for (const [name, j] of Object.entries(jobs)) {
    if (j.error >= 2 && fresh(`job.${name}`)) { rec.keys.push(`job.${name}`); alerts.push(`⚠️ งานตั้งเวลา ${name} ผิดพลาด ${j.error} ครั้งวันนี้ (ดู CloudWatch Logs)`); }
  }
  for (const x of await stuckItems(deps.repo, nowMs)) {
    if (['approvals', 'reports'].includes(x.key) && fresh(`stuck.${x.key}`)) { rec.keys.push(`stuck.${x.key}`); alerts.push(`⏳ ${x.text}`); }
  }
  if (alerts.length) {
    await notifyOwner(deps, s, `🧭 ผู้จัดการ AI\n${alerts.join('\n')}`);
    await deps.repo.putRecord('manager', id, rec, { ttlDays: 3 });
  }
  await logActivity(deps.repo, { role: 'manager', kind: 'check', outcome: alerts.length ? 'held' : 'ok',
    note: alerts.length ? `เดินตรวจทีม: แจ้งเจ้าของ ${alerts.length} เรื่อง${paused.length ? ` พัก ${paused.length} ตัว` : ''}` : 'เดินตรวจทีม: ทุกคนปกติ' }, nowMs);
  return { paused, alerts };
}

export async function managerReport(deps, s, nowMs) {
  if (s.agents_manager_enabled === false) return { skipped: 'off' };
  const y = nowMs - 24 * 3600e3;
  const roles = byRole(await agentStats(deps.repo, y));
  const jobs = await jobStats(deps.repo, WATCHED_JOBS, y);
  const stuck = await stuckItems(deps.repo, nowMs);
  const actions = Object.entries(s.agents_paused || {}).filter(([flag, p]) => s[flag] === false && p && !p.cleared_at)
    .map(([flag, p]) => ({ agent: ROLE_TH[Object.keys(PAUSABLE).find((r) => PAUSABLE[r] === flag)] || flag, paused_at: p.at, reason: p.reason }));
  const facts = {
    date: bkkToday(y),
    agents: Object.fromEntries(Object.entries(roles).map(([r, x]) => [ROLE_TH[r] || r, x])),
    jobs_with_errors: Object.fromEntries(Object.entries(jobs).filter(([, j]) => j.error)),
    stuck: stuck.map((x) => x.text), actions,
  };
  const lines = Object.entries(roles).map(([r, x]) => `• ${ROLE_TH[r] || r}: ${x.total} ครั้ง${x.bad ? ` ล่ม ${x.bad}` : ''}${x.held ? ` พักเรื่อง ${x.held}` : ''}${x.blocked ? ` ตีกลับ ${x.blocked}` : ''}${x.rejected ? ` ไม่ผ่านผู้ตรวจ ${x.rejected}` : ''}`);
  const plain = [`🧭 รายงานผู้จัดการ AI (${facts.date})`, lines.length ? lines.join('\n') : '• เมื่อวานไม่มีการเรียกใช้เอเจนต์',
    ...(Object.keys(facts.jobs_with_errors).length ? [`งานตั้งเวลาที่ผิดพลาด: ${Object.entries(facts.jobs_with_errors).map(([n, j]) => `${n} (${j.error})`).join(', ')}`] : []),
    ...(actions.length ? [`ยังพักอยู่: ${actions.map((a) => `${a.agent} (${a.reason})`).join(', ')}`] : []),
    ...(stuck.length ? [`เรื่องค้าง:\n${stuck.map((x) => '• ' + x.text).join('\n')}`] : [])].join('\n');
  const r = await staffAgent(deps, 'manager', 'report', facts);
  // Keep the model's text only if every number in it appears in the facts.
  const allowed = new Set(JSON.stringify(facts).match(/\d+/g) || []);
  const ok = r.text && (r.text.match(/\d+/g) || []).every((n) => allowed.has(n));
  const text = ok ? `🧭 ผู้จัดการ AI\n${r.text}` : plain;
  const sent = await notifyOwner(deps, s, text);
  return { sent, used_ai: !!ok, text };
}

export const MANAGER_JOBS = { 'manager-check': managerCheck, manager: managerReport };
