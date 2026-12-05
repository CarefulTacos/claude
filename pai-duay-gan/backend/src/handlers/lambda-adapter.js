// API Gateway HTTP API (payload v2) <-> Fetch API Request/Response.
import { safeEqual } from '../lib/auth.js';
import { fail } from '../lib/http.js';

export function eventToRequest(event) {
  const h = new Headers();
  for (const [k, v] of Object.entries(event.headers || {})) if (v != null) h.set(k, v);
  if (event.cookies && event.cookies.length) h.set('cookie', event.cookies.join('; '));
  const host = h.get('host') || 'localhost';
  const url = `https://${host}${event.rawPath || '/'}${event.rawQueryString ? '?' + event.rawQueryString : ''}`;
  const method = (event.requestContext && event.requestContext.http && event.requestContext.http.method) || 'GET';
  const body = event.body == null || ['GET', 'HEAD'].includes(method) ? undefined : event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
  return new Request(url, { method, headers: h, body });
}

export async function responseToResult(res) {
  const headers = {};
  res.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const ct = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  const text = /^(text\/|application\/(json|javascript|xml))/.test(ct);
  return { statusCode: res.status, headers, ...(cookies.length ? { cookies } : {}), body: text ? buf.toString('utf8') : buf.toString('base64'), isBase64Encoded: !text };
}

/** Requests must come through CloudFront, which adds X-Origin-Verify (value in Secrets Manager). */
export async function fromCloudFront(request, deps) {
  if (process.env.REQUIRE_ORIGIN_VERIFY !== '1') return true;
  const expected = (await deps.secrets.origin()).value;
  return !!expected && safeEqual(request.headers.get('x-origin-verify') || '', expected);
}

export function httpHandler(getDeps, route) {
  return async (event) => {
    const deps = await getDeps();
    const request = eventToRequest(event);
    if (!(await fromCloudFront(request, deps))) return responseToResult(fail(403, 'forbidden'));
    return responseToResult(await route(request, deps));
  };
}
