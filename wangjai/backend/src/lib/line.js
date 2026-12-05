import { ownerIds } from './settings.js';
// LINE Messaging API: webhook signature check, reply (with push fallback), push.
import { createHmac, timingSafeEqual } from 'node:crypto';

/** X-Line-Signature = base64(HMAC-SHA256(channel secret, raw request body)). */
export function verifyLineSignature(channelSecret, rawBody, signature) {
  if (!channelSecret || !signature || typeof signature !== 'string') return false;
  const expected = createHmac('sha256', channelSecret).update(rawBody, 'utf8').digest();
  let got;
  try { got = Buffer.from(signature, 'base64'); } catch { return false; }
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const text = (t) => ({ type: 'text', text: String(t).slice(0, 4900) });
export const asMessages = (msgs) => (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean).map((m) => (typeof m === 'string' ? text(m) : m)).slice(0, 5);

/** HTTP client for the Messaging API. `getToken` returns the channel access token (Secrets Manager). */
export function lineClient({ getToken, fetchImpl = fetch, api = 'https://api.line.me', dataApi = 'https://api-data.line.me' }) {
  async function call(path, body) {
    const token = await getToken();
    if (!token) { console.warn('LINE token not configured; message not sent'); return { ok: false, status: 0 }; }
    const res = await fetchImpl(`${api}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    });
    if (!res.ok) console.warn('LINE API', path, res.status);
    return { ok: res.ok, status: res.status };
  }
  return {
    async push(to, msgs) {
      if (!to) return { ok: false, status: 0 };
      try { return await call('/v2/bot/message/push', { to, messages: asMessages(msgs) }); } catch (err) { console.warn('LINE push error', err && err.message); return { ok: false, status: 0 }; }
    },
    /** Reply with the token; if it expired/was used (LINE answers 400) fall back to push to userId. */
    async reply(replyToken, userId, msgs) {
      try {
        if (replyToken) {
          const r = await call('/v2/bot/message/reply', { replyToken, messages: asMessages(msgs) });
          if (r.ok) return { ...r, via: 'reply' };
        }
      } catch (err) { console.warn('LINE reply error', err && err.message); }
      const p = await this.push(userId, msgs);
      return { ...p, via: 'push' };
    },
    /** Image a user sent (payment slip). Returns { bytes: base64, format } or null. Max 5 MB. */
    async getContent(messageId) {
      if (!/^\d{1,30}$/.test(String(messageId || ''))) return null;
      try {
        const token = await getToken();
        if (!token) return null;
        const res = await fetchImpl(`${dataApi}/v2/bot/message/${messageId}/content`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) { console.warn('LINE content', res.status); return null; }
        const type = (res.headers.get('Content-Type') || '').toLowerCase();
        const format = type.includes('png') ? 'png' : type.includes('jpeg') || type.includes('jpg') ? 'jpeg' : null;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!format || buf.length > 5 * 1024 * 1024) return null;
        return { bytes: buf.toString('base64'), format };
      } catch (err) { console.warn('LINE content error', err && err.message); return null; }
    },
  };
}

/** Records every message instead of sending it (dev server and tests). */
export function fakeLineClient() {
  const sent = [];
  return {
    sent,
    async push(to, msgs) { if (!to) return { ok: false }; sent.push({ kind: 'push', to, messages: asMessages(msgs) }); return { ok: true, via: 'push' }; },
    async reply(replyToken, userId, msgs) { sent.push({ kind: 'reply', to: userId, replyToken, messages: asMessages(msgs) }); return { ok: true, via: 'reply' }; },
    images: {},
    async getContent(messageId) { return this.images[messageId] || null; },
  };
}

/** Push to every owner LINE userId in settings. Never throws. Returns true if at least one push worked. */
export async function notifyOwner(deps, settings, msg) {
  let ok = false;
  for (const id of ownerIds(settings)) {
    try {
      const r = await deps.line.push(id, msg);
      ok = ok || !!r.ok;
    } catch (err) {
      console.warn('owner notify failed', err && err.message);
    }
  }
  return ok;
}
