import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyLineSignature, lineClient } from '../../backend/src/lib/line.js';
import { handleLineWebhook } from '../../backend/src/agent/webhook.js';
import { say } from '../../backend/src/agent/bedrock.js';
import { makeDeps, ME, OWNER, pushesTo } from './helpers/deps.mjs';

const sign = (secret, body) => createHmac('sha256', secret).update(body).digest('base64');
const post = (deps, body, sig) => handleLineWebhook(new Request('https://site.example/webhooks/line', {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(sig !== undefined ? { 'X-Line-Signature': sig } : {}), 'X-Site-Host': 'site.example' }, body,
}), deps);
const textEvent = (text, id = 'ev1') => ({ type: 'message', webhookEventId: id, replyToken: 'rt-' + id, source: { type: 'user', userId: ME }, message: { type: 'text', id: 'm1', text } });

test('verifyLineSignature: HMAC-SHA256 base64 of the raw body', () => {
  const body = '{"events":[]}';
  assert.equal(verifyLineSignature('s3cret', body, sign('s3cret', body)), true);
  assert.equal(verifyLineSignature('s3cret', body + ' ', sign('s3cret', body)), false);
  assert.equal(verifyLineSignature('other', body, sign('s3cret', body)), false);
  assert.equal(verifyLineSignature('s3cret', body, ''), false);
  assert.equal(verifyLineSignature('', body, sign('', body)), false, 'no secret configured → reject');
  assert.equal(verifyLineSignature('s3cret', body, 'not base64 !!'), false);
});

test('webhook rejects bad or missing signatures', async () => {
  const deps = await makeDeps();
  const body = JSON.stringify({ events: [textEvent('hi')] });
  assert.equal((await post(deps, body, 'AAAA')).status, 401);
  assert.equal((await post(deps, body)).status, 401);
  assert.equal(deps.line.sent.length, 0);
});

test('webhook: 200, text handled by the agent, reply sent; duplicates skipped; follow → greeting', async () => {
  const deps = await makeDeps({ responses: [say('สวัสดีค่ะ ยินดีช่วยค่ะ')] });
  const body = JSON.stringify({ destination: 'Ubot', events: [textEvent('สวัสดี'), { type: 'follow', webhookEventId: 'ev2', replyToken: 'rt2', source: { type: 'user', userId: ME } }] });
  const res = await post(deps, body, sign('line-secret', body));
  assert.equal(res.status, 200);
  const results = await deps.background;
  assert.deepEqual(results.map((r) => r.type), ['text', 'follow']);
  const replies = deps.line.sent.filter((m) => m.kind === 'reply');
  assert.equal(replies[0].replyToken, 'rt-ev1');
  assert.equal(replies[0].messages[0].text, 'สวัสดีค่ะ ยินดีช่วยค่ะ');
  assert.match(replies[1].messages[0].text, /ยินดีต้อนรับสู่ วางใจ/);
  // LINE redelivery of the same event id
  await post(deps, body, sign('line-secret', body));
  assert.deepEqual((await deps.background).map((r) => r.skipped), ['duplicate', 'duplicate']);
});

test('webhook learns the public site origin (for payment links in scheduled messages)', async () => {
  const deps = await makeDeps();
  deps.siteUrl = '';
  const body = JSON.stringify({ events: [{ type: 'unfollow', webhookEventId: 'u1', source: { type: 'user', userId: ME } }] });
  await post(deps, body, sign('line-secret', body));
  await deps.background;
  const { loadSettings } = await import('../../backend/src/lib/settings.js');
  assert.equal((await loadSettings(deps.repo, deps.brand)).site_origin, 'https://site.example');
});

test('image (slip) → owner informed, customer acknowledged', async () => {
  const deps = await makeDeps();
  const body = JSON.stringify({ events: [{ type: 'message', webhookEventId: 'e9', replyToken: 'r9', source: { type: 'user', userId: ME }, message: { type: 'image', id: 'i' } }] });
  await post(deps, body, sign('line-secret', body));
  await deps.background;
  assert.equal(pushesTo(deps, OWNER).length, 1);
  assert.match(deps.line.sent.find((m) => m.kind === 'reply').messages[0].text, /สลิป/);
});

test('lineClient: reply, then push fallback when the reply token has expired', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization }); return new Response('{}', { status: url.endsWith('/reply') ? 400 : 200 }); };
  const c = lineClient({ getToken: async () => 'tok', fetchImpl });
  const r = await c.reply('expired-token', ME, ['hello', { type: 'image', originalContentUrl: 'https://x/a.png', previewImageUrl: 'https://x/a.png' }]);
  assert.equal(r.via, 'push');
  assert.deepEqual(calls.map((x) => x.url), ['https://api.line.me/v2/bot/message/reply', 'https://api.line.me/v2/bot/message/push']);
  assert.equal(calls[1].body.to, ME);
  assert.deepEqual(calls[1].body.messages[0], { type: 'text', text: 'hello' });
  assert.equal(calls[0].auth, 'Bearer tok');
});
