import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword } from '../../backend/src/lib/auth.js';
import { eventToRequest, responseToResult, httpHandler } from '../../backend/src/handlers/lambda-adapter.js';
import { staticSecrets } from '../../backend/src/lib/secrets.js';
import { sameOrigin } from '../../backend/src/lib/http.js';
import { validateSettings, BACKEND_DEFAULTS } from '../../backend/src/lib/settings.js';
import { fill } from '../../web/build.mjs';

test('admin password hash (PBKDF2) verifies only the right password', async () => {
  const h = await hashPassword('correct horse', 1000);
  assert.match(h, /^pbkdf2-sha256\$1000\$/);
  assert.equal(await verifyPassword('correct horse', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
  assert.equal(await verifyPassword('correct horse', 'plain-text-password'), false);
});

test('Lambda adapter: HTTP API v2 event ⇄ Request/Response with cookies', async () => {
  const req = eventToRequest({
    rawPath: '/api/admin/login', rawQueryString: 'a=1', cookies: ['admin_session=x', 'b=2'],
    headers: { host: 'abc.execute-api.ap-southeast-7.amazonaws.com', 'content-type': 'application/json', 'x-site-host': 'd123.cloudfront.net', origin: 'https://d123.cloudfront.net' },
    requestContext: { http: { method: 'POST' } }, body: Buffer.from('{"password":"x"}').toString('base64'), isBase64Encoded: true,
  });
  assert.equal(req.method, 'POST');
  assert.equal(new URL(req.url).searchParams.get('a'), '1');
  assert.equal(req.headers.get('cookie'), 'admin_session=x; b=2');
  assert.deepEqual(await req.json(), { password: 'x' });
  assert.equal(sameOrigin(req), true, 'origin compared with the CloudFront host, not the API Gateway host');
  const res = new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } });
  res.headers.append('Set-Cookie', 'a=1; HttpOnly');
  const out = await responseToResult(res);
  assert.deepEqual(out.cookies, ['a=1; HttpOnly']);
  assert.equal(out.body, '{"ok":true}');
  assert.equal(out.isBase64Encoded, false);
  const png = await responseToResult(new Response(Buffer.from([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } }));
  assert.equal(png.isBase64Encoded, true);
});

test('requests that bypass CloudFront (no X-Origin-Verify) are refused', async () => {
  process.env.REQUIRE_ORIGIN_VERIFY = '1';
  try {
    const deps = { secrets: staticSecrets({ origin: { value: 'cf-secret' } }) };
    const h = httpHandler(async () => deps, async () => new Response('ok'));
    const ev = (headers) => ({ rawPath: '/api/config', headers: { host: 'x', ...headers }, requestContext: { http: { method: 'GET' } } });
    assert.equal((await h(ev({}))).statusCode, 403);
    assert.equal((await h(ev({ 'x-origin-verify': 'wrong' }))).statusCode, 403);
    assert.equal((await h(ev({ 'x-origin-verify': 'cf-secret' }))).statusCode, 200);
  } finally { delete process.env.REQUIRE_ORIGIN_VERIFY; }
});

test('settings validation: new automation settings', () => {
  const cur = { ...BACKEND_DEFAULTS };
  let r = validateSettings({ auto_refund_limit: 2000, payment_provider: 'opn', owner_line_user_ids: `U${'f'.repeat(32)}, U${'e'.repeat(32)}`, bot_enabled: false, complaint_silence_hours: 6, risk_keywords: 'ออกซิเจน\nติดเตียง' }, cur);
  assert.deepEqual(r.errors, {});
  assert.deepEqual([r.value.auto_refund_limit, r.value.payment_provider, r.value.bot_enabled, r.value.complaint_silence_hours], [0, 'opn', false, 6], 'auto refund is retired (always 0)');
  assert.deepEqual(r.value.owner_line_user_ids, ['U' + 'f'.repeat(32), 'U' + 'e'.repeat(32)]);
  assert.deepEqual(r.value.risk_keywords, ['ออกซิเจน', 'ติดเตียง']);
  r = validateSettings({ payment_provider: 'stripe', owner_line_user_ids: 'me', complaint_silence_hours: 0 }, cur);
  assert.deepEqual(Object.keys(r.errors).sort(), ['complaint_silence_hours', 'owner_line_user_ids', 'payment_provider']);
});

test('web build replaces brand placeholders (escaped)', () => {
  const out = fill('<title>{{BRAND_TH}}</title><a href="{{LINE_URL}}">{{LINE_ID}}</a> {{BOOKING_PREFIX}}-', { brandTh: 'A&B', brandEn: 'x', lineId: '@id', lineUrl: 'https://line.me/R/ti/p/@id', website: 'w', bookingPrefix: 'WJ' });
  assert.equal(out, '<title>A&amp;B</title><a href="https://line.me/R/ti/p/@id">@id</a> WJ-');
});
