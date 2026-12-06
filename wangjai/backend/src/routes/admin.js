// /api/admin/* : same-origin + JSON checks, session cookie, then a tiny router.
import { fail, handleError, sameOrigin, siteOrigin } from '../lib/http.js';
import { configured, hasSession } from '../lib/auth.js';
import * as B from './admin-bookings.js';
import * as O from './admin-other.js';
import * as A from './admin-assure.js';

// Patterns use :id for a numeric segment, :type / :ref for a free segment.
const routes = [
  ['POST', 'login', O.login],
  ['POST', 'logout', O.logout],
  ['GET', 'session', O.session],
  ['GET', 'dashboard', O.dashboard],
  ['GET', 'bookings', B.list],
  ['GET', 'bookings/:id', B.get],
  ['PATCH', 'bookings/:id', B.patch],
  ['GET', 'bookings/:id/cancel-preview', B.cancelPreview],
  ['POST', 'bookings/:id/promo', B.applyPromo],
  ['POST', 'bookings/:id/track-link', B.trackLinkFor],
  ['GET', 'assistants', O.listAssistants],
  ['POST', 'assistants', O.saveAssistant],
  ['PATCH', 'assistants/:id', O.saveAssistant],
  ['DELETE', 'assistants/:id', O.deleteAssistant],
  ['POST', 'assistants/:id/portal-link', O.portalLinkFor],
  ['GET', 'assistants/:id/tier', O.assistantTier],
  ['POST', 'assistants/:id/tier', O.changeTier],
  ['POST', 'assistants/:id/incident', O.addIncident],
  ['DELETE', 'assistants/:id/portal-link', O.revokePortal],
  ['GET', 'applications', O.listApplications],
  ['POST', 'applications/:app/hire', O.hireApplicant],
  ['DELETE', 'applications/:app', O.deleteApplication],
  ['GET', 'payouts', O.payouts],
  ['POST', 'payouts/mark', O.markPayout],
  ['GET', 'customers', O.customers],
  ['GET', 'expenses', O.listExpenses],
  ['POST', 'expenses', O.saveExpense],
  ['PATCH', 'expenses/:id', O.saveExpense],
  ['DELETE', 'expenses/:id', O.deleteExpense],
  ['GET', 'reports', O.reports],
  ['GET', 'export/:type', O.exportCsv],
  ['GET', 'settings', O.getSettings],
  ['PUT', 'settings', O.putSettings],
  ['GET', 'pdpa', O.pdpaPreview],
  ['POST', 'pdpa/anonymize', O.pdpaAnonymize],
  ['POST', 'refunds/:ref/done', O.markRefundDone],
  ['GET', 'team', O.team],
  ['GET', 'insights', O.insights],
  ['POST', 'insights/run', O.runInsights],
  ['POST', 'insights/:ins/brief', O.briefFromInsight],
  ['GET', 'assure', A.overview],
  ['POST', 'assure', A.create],
  ['GET', 'assure/:as', A.get],
  ['PATCH', 'assure/:as', A.update],
  ['POST', 'assure/:as/status', A.setStatus],
  ['POST', 'assure/:as/away', A.setAway],
  ['POST', 'assure/:as/link-codes', A.linkCodes],
  ['POST', 'assure/:as/ok', A.confirmOk],
  ['POST', 'assure-dispatch/:dsp/done', A.dispatchDone],
  ['POST', 'assure-leads/:lead/status', A.leadStatus],
  ['GET', 'approvals', O.listApprovals],
  ['POST', 'approvals/:apr/decide', O.decide],
];

function match(pattern, parts) {
  const p = pattern.split('/');
  if (p.length !== parts.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ':id') {
      if (!/^\d{1,9}$/.test(parts[i])) return null;
      params.id = Number(parts[i]);
    } else if (p[i] === ':type') {
      params.type = parts[i];
    } else if (p[i] === ':ref') {
      if (!/^REF-\d{6,}$/.test(parts[i])) return null;
      params.ref = parts[i];
    } else if (p[i] === ':app') {
      if (!/^APP-[A-Z0-9]{6,20}$/.test(parts[i])) return null;
      params.app = parts[i];
    } else if (p[i] === ':ins') {
      if (!/^INS-\d{12}$/.test(parts[i])) return null;
      params.ins = parts[i];
    } else if (p[i] === ':as') {
      if (!/^AS-[A-Z0-9]{6}$/.test(parts[i])) return null;
      params.as = parts[i];
    } else if (p[i] === ':dsp') {
      if (!/^DSP-[A-Z0-9]{6,20}$/.test(parts[i])) return null;
      params.dsp = parts[i];
    } else if (p[i] === ':lead') {
      if (!/^ASL-[A-Z0-9]{6,20}$/.test(parts[i])) return null;
      params.lead = parts[i];
    } else if (p[i] === ':apr') {
      if (!/^APR-\d{6,}$/.test(parts[i])) return null;
      params.apr = parts[i];
    } else if (p[i] !== parts[i]) return null;
  }
  return params;
}

export async function handleAdmin(request, deps) {
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      if (!sameOrigin(request)) return fail(403, 'คำขอนี้ต้องมาจากหน้าเว็บของระบบเท่านั้น');
      const ct = (request.headers.get('Content-Type') || '').toLowerCase();
      if (!ct.startsWith('application/json')) return fail(415, 'ต้องส่งข้อมูลแบบ JSON');
    }
    const admin = await deps.secrets.admin();
    if (!configured(admin)) return fail(503, 'ระบบหลังบ้านยังไม่ได้ตั้งค่า ADMIN_PASSWORD_HASH และ SESSION_SECRET ใน Secrets Manager');
    if (path !== '/api/admin/login' && !(await hasSession(request, admin))) return fail(401, 'กรุณาเข้าสู่ระบบ');

    const parts = path.replace(/^\/api\/admin\/?/, '').split('/').filter(Boolean);
    let pathMatched = false;
    for (const [m, pattern, handler] of routes) {
      const params = match(pattern, parts);
      if (!params) continue;
      pathMatched = true;
      if (m !== method) continue;
      return await handler({ ...deps, admin, request, params, url, origin: siteOrigin(request) });
    }
    return pathMatched ? fail(405, 'Method not allowed') : fail(404, 'ไม่พบ');
  } catch (err) {
    return handleError(err);
  }
}
