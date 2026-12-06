// POST /webhooks/line : verify X-Line-Signature on the raw body, answer 200 at once, and process the
// events in the background (Lambda: async invoke of the agent function; dev: a detached promise).
import { json, fail, siteOrigin } from '../lib/http.js';
import { verifyLineSignature } from '../lib/line.js';
import { loadSettings, saveSettings, ownerIds } from '../lib/settings.js';
import { decideApproval, APPROVAL_STATUS } from '../lib/approvals.js';
import { notifyOwner } from '../lib/line.js';
import { handleText, greeting } from './agent.js';
import { handleSlipImage, SLIP_REPLY } from '../lib/slips.js';
import { handleAssureText, handleAssurePostback } from '../lib/assure.js';

export async function handleLineWebhook(request, deps) {
  if (request.method !== 'POST') return fail(405, 'Method not allowed');
  const raw = await request.text();
  if (raw.length > 256 * 1024) return fail(413, 'too large');
  const { CHANNEL_SECRET } = await deps.secrets.line();
  if (!verifyLineSignature(CHANNEL_SECRET, raw, request.headers.get('X-Line-Signature'))) return fail(401, 'bad signature');
  let body;
  try { body = JSON.parse(raw); } catch { return fail(400, 'bad json'); }
  const events = Array.isArray(body.events) ? body.events : [];
  if (!events.length) return json({ ok: true }); // LINE "Verify" button sends no events
  // Dev/tests run the factory without awaiting; Lambda ignores it and invokes the agent function.
  await deps.runInBackground(() => processEvents(deps, events, siteOrigin(request)), { events, origin: siteOrigin(request) });
  return json({ ok: true });
}

/** Remember the public site URL (needed for payment links in scheduled messages). */
async function learnOrigin(deps, origin) {
  if (deps.siteUrl || !origin || !origin.startsWith('https://')) return;
  const s = await loadSettings(deps.repo, deps.brand);
  if (s.site_origin !== origin) { s.site_origin = origin; await saveSettings(deps.repo, s, deps.brand); }
}

export async function processEvents(deps, events, origin) {
  await learnOrigin(deps, origin).catch(() => {});
  const results = [];
  for (const ev of events) {
    try {
      results.push(await processEvent(deps, ev));
    } catch (err) {
      console.error('LINE event failed', err);
      results.push({ error: err.message });
    }
  }
  return results;
}

async function processEvent(deps, ev) {
  const userId = ev.source && ev.source.type === 'user' ? ev.source.userId : null;
  if (!userId) return { skipped: 'not a 1:1 chat' };
  if (ev.webhookEventId && !(await deps.repo.onceOnly('line:' + ev.webhookEventId, 7 * 86400))) return { skipped: 'duplicate' };
  const settings = await loadSettings(deps.repo, deps.brand);
  if (ev.type === 'follow') {
    await deps.line.reply(ev.replyToken, userId, greeting(deps.brand));
    return { type: 'follow' };
  }
  if (ev.type === 'postback') return handlePostback(deps, settings, ev, userId);
  if (ev.type !== 'message') return { skipped: ev.type };
  const m = ev.message || {};
  if (m.type === 'text') {
    // Wangjai Assure: link codes, "สบายดี", "ไม่อยู่บ้าน 3 วัน", "กลับบ้านแล้ว" (code, no AI). Anything else goes to the concierge.
    const as = await handleAssureText(deps, settings, { userId, text: m.text || '' });
    if (as) { await deps.line.reply(ev.replyToken, userId, as.messages); return { type: 'text', path: 'assure' }; }
    const r = await handleText(deps, { userId, text: m.text || '' });
    if (r.messages.length) await deps.line.reply(ev.replyToken, userId, r.messages); // silent while the owner handles a complaint
    return { type: 'text', path: r.path };
  }
  if (m.type === 'image') {
    const conv = await deps.repo.getConversation(userId);
    if (conv.state && conv.state.owner_handling_until && Date.parse(conv.state.owner_handling_until) > Date.now()) return { type: 'image', path: 'owner_handling' };
    // Most images are payment slips: the bookkeeper agent reads it and the owner confirms (slips.js).
    await deps.line.reply(ev.replyToken, userId, SLIP_REPLY);
    const r = await handleSlipImage(deps, settings, { userId, messageId: m.id });
    return { type: 'image', path: r.path };
  }
  await deps.line.reply(ev.replyToken, userId, 'ตอนนี้ตอบได้เฉพาะข้อความตัวอักษรค่ะ พิมพ์บอกได้เลยค่ะ');
  return { type: m.type };
}

/**
 * Owner pressed อนุมัติ / ไม่อนุมัติ on an approval card. Accepted only from the owner LINE userIds in
 * settings; the postback carries just the approval id, so the decision is applied to the stored record
 * (which must still be pending), never to anything else in the data.
 */
async function handlePostback(deps, settings, ev, userId) {
  // Wangjai Assure buttons (subscribers and their emergency contacts, checked against the stored link).
  const as = await handleAssurePostback(deps, settings, { userId, data: ev.postback && ev.postback.data });
  if (as) {
    if (as.messages.length) await deps.line.reply(ev.replyToken, userId, as.messages);
    return { type: 'postback', assure: true, ignored: as.ignored || null };
  }
  if (!ownerIds(settings).includes(userId)) {
    console.warn('postback from a non-owner ignored');
    return { type: 'postback', ignored: 'not owner' };
  }
  const q = new URLSearchParams(String((ev.postback && ev.postback.data) || ''));
  const id = q.get('apr');
  const d = q.get('d');
  if (!/^APR-\d{6,}$/.test(id || '') || !['approve', 'reject'].includes(d)) return { type: 'postback', ignored: 'bad data' };
  const r = await decideApproval(deps, id, { decision: d, by: `owner-line:${userId}` });
  let text;
  if (r.notFound) text = `ไม่พบรายการ ${id}`;
  else if (r.already) text = `${id} ตัดสินไปแล้ว: ${APPROVAL_STATUS[r.approval.status]}${r.approval.decided_by ? ' (' + (r.approval.decided_by.startsWith('owner-line') ? 'ทาง LINE' : r.approval.decided_by) + ')' : ''}`;
  else text = `บันทึกแล้ว: ${APPROVAL_STATUS[r.approval.status]} ${r.approval.booking_code || ''} (${id})`.trim();
  await deps.line.reply(ev.replyToken, userId, text);
  return { type: 'postback', approval: id, already: !!r.already, status: r.approval ? r.approval.status : null };
}
