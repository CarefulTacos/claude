// Single-owner admin session: HMAC-SHA256 signed expiry in an HttpOnly cookie.
// The admin password is stored only as a PBKDF2 hash (Secrets Manager key ADMIN_PASSWORD_HASH).

export const COOKIE = 'admin_session';
export const SESSION_HOURS = 12;
const PBKDF2_ITER = 210000;

const enc = new TextEncoder();
const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

/** Constant-time comparison of two strings (compares SHA-256 digests so length does not leak). */
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b))),
  ]);
  const ua = new Uint8Array(x), ub = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return b64url(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

/** "pbkdf2-sha256$<iterations>$<salt b64url>$<hash b64url>" */
export async function hashPassword(password, iterations = PBKDF2_ITER) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${iterations}$${b64url(salt)}$${await pbkdf2(password, salt, iterations)}`;
}

export async function verifyPassword(password, stored) {
  const m = /^pbkdf2-sha256\$(\d{4,7})\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{40,})$/.exec(String(stored || ''));
  if (!m) return false;
  const got = await pbkdf2(String(password), Buffer.from(m[2], 'base64url'), Number(m[1]));
  return safeEqual(got, m[3]);
}

/** admin = { ADMIN_PASSWORD_HASH, SESSION_SECRET } from Secrets Manager (or dev env). */
export function configured(admin) {
  return !!(admin && admin.ADMIN_PASSWORD_HASH && admin.SESSION_SECRET && String(admin.SESSION_SECRET).length >= 32);
}

export async function makeSessionCookie(admin) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_HOURS * 3600;
  const payload = `v1.${exp}`;
  const sig = await hmac(admin.SESSION_SECRET, payload);
  return `${COOKIE}=${payload}.${sig}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`;
}

export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export async function hasSession(request, admin) {
  if (!configured(admin)) return false;
  const v = readCookie(request, COOKIE);
  if (!v) return false;
  const m = /^(v1\.(\d{1,12}))\.([A-Za-z0-9_-]{20,})$/.exec(v);
  if (!m) return false;
  if (Number(m[2]) < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(await hmac(admin.SESSION_SECRET, m[1]), m[3]);
}

/** Short signature for public links (payment page) so ids cannot be enumerated. */
export async function signToken(secret, msg) {
  return (await hmac(secret, 'link|' + msg)).slice(0, 22);
}
export async function verifyToken(secret, msg, sig) {
  return typeof sig === 'string' && sig.length === 22 && safeEqual(await signToken(secret, msg), sig);
}
