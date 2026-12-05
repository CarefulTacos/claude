// Assistant-side building blocks: personal portal links, training status and progress, and the call
// path to the back-office agents (staff.js) with a fail-closed fallback when no model is reachable.
//
// Portal link: https://<site>/staff/#k=<token>. The token sits in the URL fragment, which browsers never
// send to a server, so it stays out of CloudFront and API logs. The page sends it in the Authorization
// header. Only sha256(token) is stored on the assistant (portal_token_hash) with an expiry.
//
// Assistant.training_status: training → awaiting_approval → awaiting_shadow → ready.
// No value = an assistant from before the training system = ready.
import { randomBytes } from 'node:crypto';
import { sha256Hex, nowIso } from './http.js';
import { staffFallback } from '../agent/staff.js';
import { MODULES } from '../training/curriculum.js';

export const PORTAL_DAYS = 180;
export const TRAINING_STATUS = {
  training: 'กำลังเทรน', awaiting_approval: 'เทรนครบ รอเจ้าของอนุมัติ', awaiting_shadow: 'รอไปงานคู่รุ่นพี่', ready: 'พร้อมรับงาน',
};
export const isReady = (a) => !!a && (a.training_status === undefined || a.training_status === null || a.training_status === 'ready');

/** New portal token for an assistant (replaces any old one). Returns the raw token: show it once. */
export async function issuePortalToken(repo, assistantId) {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + PORTAL_DAYS * 86400e3).toISOString();
  const a = await repo.updateAssistant(assistantId, { portal_token_hash: await sha256Hex(token), portal_token_expires: expires, portal_token_at: nowIso() });
  return a ? { token, expires, assistant: a } : null;
}

export async function revokePortalToken(repo, assistantId) {
  return repo.updateAssistant(assistantId, { portal_token_hash: null, portal_token_expires: null });
}

export const portalLink = (base, token) => `${String(base || '').replace(/\/+$/, '')}/staff/#k=${token}`;

/** Assistant for a raw token, or null (unknown, expired, revoked, or the assistant has left). */
export async function assistantByToken(repo, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const a = (await repo.listAssistants()).find((x) => x.portal_token_hash && x.portal_token_hash === hash);
  if (!a || a.status === 'left' || !a.portal_token_expires || a.portal_token_expires < nowIso()) return null;
  return a;
}

// ---------- training progress (record "training", id = assistant id) ----------
export async function loadProgress(repo, assistantId) {
  return (await repo.getRecord('training', assistantId)) || { assistant_id: assistantId, modules: {}, sessions: {}, asks: 0, version: 0 };
}
export const saveProgress = (repo, p) => repo.putRecord('training', p.assistant_id, p);

export function moduleState(p, m) {
  const x = (p.modules || {})[m.id] || {};
  return {
    quiz_passed: !!x.quiz_passed_at, quiz_attempts: x.quiz_attempts || 0,
    scenario_needed: !!m.scenario, scenario_passed: !m.scenario || !!x.scenario_passed_at, scenario_attempts: x.scenario_attempts || 0,
    complete: !!x.quiz_passed_at && (!m.scenario || !!x.scenario_passed_at),
  };
}
export const allComplete = (p) => MODULES.every((m) => moduleState(p, m).complete);

// ---------- agent calls ----------
/** Ask a back-office agent. Never throws: without a model, or on any error, returns the fail-closed default. */
export async function staffAgent(deps, role, kind, input, ctx = {}) {
  if (!deps.agents || typeof deps.agents.staff !== 'function') return staffFallback(role, kind, input);
  try {
    return await deps.agents.staff(role, kind, input, ctx);
  } catch (err) {
    console.warn('staff agent failed', role, kind, err && err.message);
    return staffFallback(role, kind, input);
  }
}

/** Queue a scheduler job (Lambda async invoke) or, without a queue (dev/tests), run it now. */
export async function queueJob(deps, name, payload = {}) {
  if (deps.queueJob) return deps.queueJob(name, payload);
  const { runJob } = await import('../scheduler/jobs.js');
  return runJob(deps, name, Date.now(), payload);
}
