// POST /webhooks/line : verify X-Line-Signature on the raw body, answer 200 at once, and process the
// events in the background (Lambda: async invoke of the agent function; dev: a detached promise).
import { json, fail, siteOrigin } from '../lib/http.js';
import { verifyLineSignature } from '../lib/line.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import { notifyOwner } from '../lib/line.js';
import { handleText, greeting } from './agent.js';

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
  if (ev.type !== 'message') return { skipped: ev.type };
  const m = ev.message || {};
  if (m.type === 'text') {
    const r = await handleText(deps, { userId, text: m.text || '' });
    await deps.line.reply(ev.replyToken, userId, r.messages);
    return { type: 'text', path: r.path };
  }
  if (m.type === 'image') {
    // Most images are payment slips. The owner checks static PromptPay slips by hand.
    const mine = (await deps.repo.listBookingsByLineUser(userId)).filter((b) => b.status === 'confirmed').map((b) => b.code);
    await notifyOwner(deps, settings, `🧾 ลูกค้าส่งรูป (อาจเป็นสลิป) ใน LINE${mine.length ? ` นัดรอชำระ: ${mine.join(', ')}` : ''}\nเปิดดูใน LINE OA Manager แล้วกด "ชำระแล้ว" ในหลังบ้าน`);
    await deps.line.reply(ev.replyToken, userId, 'ได้รับรูปแล้วค่ะ ถ้าเป็นสลิปโอนเงิน เจ้าของจะตรวจสอบและยืนยันให้โดยเร็วค่ะ');
    return { type: 'image' };
  }
  await deps.line.reply(ev.replyToken, userId, 'ตอนนี้ตอบได้เฉพาะข้อความตัวอักษรค่ะ พิมพ์บอกได้เลยค่ะ');
  return { type: m.type };
}
