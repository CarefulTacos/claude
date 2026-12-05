// Local dev server: wraps the same handlers the Lambdas use, with the in-memory repository,
// fake LINE client (messages are logged) and static files from web/dist.
//   npm run dev                       (from pai-duay-gan/, http://localhost:8788)
// Env: PORT, ADMIN_PASSWORD (default change-me-local), SESSION_SECRET, BOOKING_RATE_LIMIT,
//      LINE_CHANNEL_SECRET (to try /webhooks/line locally), OPN_SECRET_KEY
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { memoryRepo } from './src/repo/memory.js';
import { staticSecrets } from './src/lib/secrets.js';
import { hashPassword } from './src/lib/auth.js';
import { fakeLineClient } from './src/lib/line.js';
import { makeProviders } from './src/payments/index.js';
import { handlePublic } from './src/routes/public.js';
import { handleAdmin } from './src/routes/admin.js';
import { handleLineWebhook } from './src/agent/webhook.js';
import { handlePaymentWebhook } from './src/payments/webhook.js';
import { unavailableBedrock } from './src/agent/bedrock.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, '..', 'web', 'dist');
const brand = JSON.parse(readFileSync(path.join(HERE, '..', 'brand.config.json'), 'utf8'));

export const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://api.omise.co https://cdn.omise.co; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const STATIC_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Content-Security-Policy': CSP,
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };

export async function makeDevDeps(env = process.env) {
  const secrets = staticSecrets({
    admin: { ADMIN_PASSWORD_HASH: await hashPassword(env.ADMIN_PASSWORD || 'change-me-local', 1000), SESSION_SECRET: env.SESSION_SECRET || 'dev-session-secret-0123456789abcdef0123456789' },
    line: { CHANNEL_SECRET: env.LINE_CHANNEL_SECRET || 'dev-line-channel-secret', CHANNEL_ACCESS_TOKEN: 'dev' },
    opn: { SECRET_KEY: env.OPN_SECRET_KEY || '' },
    origin: { value: 'dev-origin' },
  });
  const line = fakeLineClient();
  const origPush = line.push.bind(line), origReply = line.reply.bind(line);
  line.push = async (to, m) => { console.log('[LINE push]', to, JSON.stringify(m).slice(0, 300)); return origPush(to, m); };
  line.reply = async (t, u, m) => { console.log('[LINE reply]', u, JSON.stringify(m).slice(0, 300)); return origReply(t, u, m); };
  return {
    repo: memoryRepo({ prefix: brand.bookingPrefix }), brand, env, secrets, line,
    providers: makeProviders({ secrets }), bedrock: unavailableBedrock(), rateSalt: 'dev-rate-salt',
    siteUrl: '', now: () => Date.now(), runInBackground: (fn) => { fn().catch((e) => console.error(e)); },
  };
}

async function toRequest(req, base) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  headers.set('X-Real-IP', req.socket.remoteAddress || 'local');
  return new Request(base + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
}

async function send(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => { headers[k] = v; });
  const cookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(DIST, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(DIST)) { res.writeHead(403); return res.end(); }
  try {
    const st = await stat(file);
    if (st.isDirectory()) { res.writeHead(301, { Location: pathname + '/' }); return res.end(); }
    const extra = pathname.startsWith('/admin/') ? { 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' } : { 'Cache-Control': 'no-cache' };
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', ...STATIC_HEADERS, ...extra });
    res.end(await readFile(file));
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...STATIC_HEADERS });
    res.end('ไม่พบหน้านี้');
  }
}

export async function startDevServer({ port = Number(process.env.PORT || 8788), deps } = {}) {
  deps ||= await makeDevDeps();
  const base = `http://localhost:${port}`;
  const server = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, base);
      if (pathname.startsWith('/api/admin/') || pathname === '/api/admin') return send(res, await handleAdmin(await toRequest(req, base), deps));
      if (pathname.startsWith('/api/')) return send(res, await handlePublic(await toRequest(req, base), deps));
      if (pathname === '/webhooks/line') return send(res, await handleLineWebhook(await toRequest(req, base), deps));
      if (pathname === '/webhooks/payment') return send(res, await handlePaymentWebhook(await toRequest(req, base), deps));
      return serveStatic(pathname, res);
    } catch (err) {
      console.error(err);
      res.writeHead(500); res.end('error');
    }
  });
  await new Promise((r) => server.listen(port, r));
  return { server, deps, base };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { base } = await startDevServer();
  console.log(`dev server ${base}  (admin password: ${process.env.ADMIN_PASSWORD ? 'from ADMIN_PASSWORD' : 'change-me-local'})`);
}
