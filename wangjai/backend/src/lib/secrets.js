// Secrets: AWS Secrets Manager in Lambda (cached per container for 5 minutes), plain object in dev/tests.
// Each secret is a JSON object. Secret ids come from env:
//   ADMIN_SECRET_ID   { ADMIN_PASSWORD_HASH, SESSION_SECRET }
//   LINE_SECRET_ID    { CHANNEL_SECRET, CHANNEL_ACCESS_TOKEN }
//   OPN_SECRET_ID     { SECRET_KEY, PUBLIC_KEY }
//   ORIGIN_SECRET_ID  { value }  (shared with CloudFront as X-Origin-Verify)

const TTL_MS = 5 * 60 * 1000;

export function awsSecrets(client, GetSecretValueCommand, ids = process.env) {
  const cache = new Map();
  const load = async (id) => {
    if (!id) return {};
    const hit = cache.get(id);
    if (hit && hit.exp > Date.now()) return hit.value;
    let value = {};
    try {
      const r = await client.send(new GetSecretValueCommand({ SecretId: id }));
      const s = r.SecretString || '';
      try { value = JSON.parse(s); } catch { value = { value: s }; }
    } catch (err) {
      console.error('secret read failed', id, err && err.name);
      if (hit) return hit.value; // keep serving the last good value
    }
    cache.set(id, { value, exp: Date.now() + TTL_MS });
    return value;
  };
  return {
    admin: () => load(ids.ADMIN_SECRET_ID),
    line: () => load(ids.LINE_SECRET_ID),
    opn: () => load(ids.OPN_SECRET_ID),
    origin: () => load(ids.ORIGIN_SECRET_ID),
  };
}

/** Static secrets for dev server and tests. */
export function staticSecrets({ admin = {}, line = {}, opn = {}, origin = {} } = {}) {
  return { admin: async () => admin, line: async () => line, opn: async () => opn, origin: async () => origin };
}
