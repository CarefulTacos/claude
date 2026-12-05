// Reviewer checkpoints (agent team, see team.js). Fail closed: if the reviewer cannot answer, the
// action waits for the owner and the reply is replaced with a safe holding message.
import { bkkToday } from '../../../web/src/shared/booking-rules.js';
import { normalizeVerdict } from './team.js';

/** Tools that change a booking or money. cancel_booking only when it really cancels (confirm=true). */
export const WRITE_TOOLS = ['create_booking', 'reschedule_booking', 'cancel_booking', 'create_payment', 'link_booking'];
export const needsReview = (name, args) => (name === 'cancel_booking' ? !!(args && args.confirm === true) : WRITE_TOOLS.includes(name));

const REVIEW_TIMEOUT_MS = 25_000;

export const reviewerEnabled = (deps, settings) => !!deps.agents && settings.agents_reviewer_enabled !== false;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('reviewer timeout')), ms); })]).finally(() => clearTimeout(timer));
}

/** Sensitive values the reviewer does not need to judge an action (it sees the chat for those). */
export function reviewArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (k === '_ctx') continue;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return out;
}

const transcriptFor = (t) => (t.transcript || []).slice(-12).map((x) => ({ role: x.role, text: String(x.text || '').slice(0, 1000) }));

/** Before a write tool runs: { verdict: pass | confirm | hold, reasons, question? } */
export async function reviewAction(t, name, args) {
  const { deps, settings } = t;
  if (!reviewerEnabled(deps, settings)) return { verdict: 'pass', reasons: [], skipped: true };
  try {
    const raw = await withTimeout(deps.agents.review('action', {
      today: bkkToday(deps.now ? deps.now() : Date.now()), transcript: transcriptFor(t), tool: name, args: reviewArgs(args),
    }, { userId: t.userId, turnId: t.turnId }), REVIEW_TIMEOUT_MS);
    return normalizeVerdict('action', raw);
  } catch (err) {
    console.warn('reviewer (action) failed', err.message);
    return { verdict: 'hold', reasons: ['ผู้ตรวจตอบไม่ได้ ระบบจึงพักเรื่องนี้ไว้ให้เจ้าของตรวจ'], failed: true };
  }
}

/** Before a reply goes to the customer: { verdict: pass | revise | block, reasons } */
export async function reviewReply(t, reply) {
  const { deps, settings } = t;
  if (!reviewerEnabled(deps, settings)) return { verdict: 'pass', reasons: [], skipped: true };
  try {
    const raw = await withTimeout(deps.agents.review('reply', {
      today: bkkToday(deps.now ? deps.now() : Date.now()), transcript: transcriptFor(t), reply: String(reply).slice(0, 3000),
      tool_results: (t.effects.toolLog || []).slice(-8),
    }, { userId: t.userId, turnId: t.turnId }), REVIEW_TIMEOUT_MS);
    return normalizeVerdict('reply', raw);
  } catch (err) {
    console.warn('reviewer (reply) failed', err.message);
    return { verdict: 'block', reasons: ['ผู้ตรวจตอบไม่ได้'], failed: true };
  }
}

const clip = (v, n = 600) => {
  const s = JSON.stringify(v ?? null);
  return s.length > n ? s.slice(0, n) + '…' : s;
};
/** What the reply reviewer sees of each tool call this turn. */
export const toolLogEntry = (name, args, result) => ({ name, args: clip(reviewArgs(args), 400), result: clip(result, 900) });
