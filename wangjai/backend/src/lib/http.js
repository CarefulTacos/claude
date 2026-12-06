// Small HTTP helpers shared by all handlers. Handlers use the Fetch API Request/Response
// (global in Node 22); lambda-adapter.js and dev-server.mjs convert to and from them.

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extra },
  });
}

export const fail = (status, message, extra = {}) => json({ ok: false, error: message, ...extra }, status);

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

export async function readJson(request, maxBytes = 32 * 1024) {
  const ct = request.headers.get('Content-Type') || '';
  if (!ct.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'ต้องส่งข้อมูลแบบ JSON');
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, 'ข้อมูลใหญ่เกินไป');
  try {
    const v = JSON.parse(text || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'อ่านข้อมูลไม่ได้');
  }
}

/** The public origin of the site as the browser sees it. Behind CloudFront the API Gateway host
 *  differs from the viewer host, so a CloudFront Function copies the viewer Host into X-Site-Host. */
export function siteOrigin(request) {
  const url = new URL(request.url);
  const host = request.headers.get('X-Site-Host');
  if (host && /^[A-Za-z0-9.-]+(:\d+)?$/.test(host)) return `https://${host}`;
  return url.origin;
}

/** Reject cross-site writes: Origin (or Sec-Fetch-Site) must match this site. */
export function sameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (origin) return origin === siteOrigin(request);
  return request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

export const nowIso = () => new Date().toISOString();

/** Viewer IP: CloudFront-Viewer-Address ("ip:port") behind CloudFront, else X-Real-IP (dev). */
export function clientIp(request) {
  const cf = request.headers.get('CloudFront-Viewer-Address');
  if (cf) return cf.replace(/:\d+$/, '');
  return request.headers.get('X-Real-IP') || 'local';
}

export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function handleError(err) {
  if (err instanceof HttpError) return fail(err.status, err.message, err.extra || {});
  console.error(err && err.stack ? err.stack : err);
  return fail(500, 'ระบบขัดข้อง กรุณาลองใหม่อีกครั้ง');
}

/** Token of the staff portal / family tracking page. The pages send X-Access-Token (CloudFront forwards it
 *  through the API origin request policy; it would drop Authorization with caching disabled). Authorization:
 *  Bearer is accepted too (tests, direct calls). */
export function accessToken(request) {
  const x = request.headers.get('X-Access-Token');
  if (x) return x.trim();
  return (/^Bearer\s+(\S+)$/.exec(request.headers.get('Authorization') || '') || [])[1];
}
