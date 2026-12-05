import { sha256Hex } from './http.js';

/** Fixed-window counter in the repository, keyed by a salted hash (raw IPs are never stored).
 *  Items expire through the table TTL. Returns the count in the current window after adding `add`. */
async function keyOf(salt, bucket, rawKey) {
  return sha256Hex(`${bucket}|${rawKey}|${salt || 'rl'}`);
}
const windowOf = (sec) => Math.floor(Date.now() / 1000 / sec) * sec;

export async function hit(repo, salt, bucket, rawKey, windowSec, add = 1) {
  const win = windowOf(windowSec);
  return repo.rateHit(bucket, await keyOf(salt, bucket, rawKey), win, add, win + windowSec + 86400);
}
export async function peek(repo, salt, bucket, rawKey, windowSec) {
  return repo.ratePeek(bucket, await keyOf(salt, bucket, rawKey), windowOf(windowSec));
}
export async function clear(repo, salt, bucket, rawKey) {
  await repo.rateClear(bucket, await keyOf(salt, bucket, rawKey));
}
