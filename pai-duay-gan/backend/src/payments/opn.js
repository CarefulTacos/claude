// Opn Payments (formerly Omise) PromptPay: create a charge with source type "promptpay";
// the response carries a QR image (source.scannable_code.image.download_uri).
// Webhook trust: we do NOT rely on a webhook signature (we could not confirm Opn's signing scheme
// from their docs in this environment). Instead every webhook only tells us *which* charge to look at;
// we re-fetch that charge from the Opn API with our secret key and act only on what the API says.
// Amounts at Opn are in satang (1 baht = 100 satang).

const API = 'https://api.omise.co';

export function opnProvider({ getSecretKey, fetchImpl = fetch, api = API }) {
  async function call(method, path, form) {
    const key = await getSecretKey();
    if (!key) throw new Error('ยังไม่ได้ใส่ Opn secret key ใน Secrets Manager');
    const res = await fetchImpl(api + path, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'),
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.object === 'error') throw new Error(`Opn ${path} ${res.status} ${body.code || ''} ${body.message || ''}`.trim());
    return body;
  }
  return {
    name: 'opn',
    automatic: true,
    async createCharge({ amount, paymentId, code }) {
      const form = {
        amount: String(Math.round(amount * 100)), currency: 'thb', 'source[type]': 'promptpay',
        'metadata[payment_id]': paymentId, 'metadata[booking_code]': code, description: `${code} ${paymentId}`,
      };
      const c = await call('POST', '/charges', form);
      const img = c.source && c.source.scannable_code && c.source.scannable_code.image;
      return { provider_ref: c.id, qr_image_url: img ? img.download_uri : null, emv_payload: null, status: c.status };
    },
    /** Authoritative state of a charge: { id, status, paid, amount (baht), metadata }. */
    async fetchCharge(ref) {
      if (!/^chrg_[A-Za-z0-9_]+$/.test(String(ref || ''))) return null;
      const c = await call('GET', `/charges/${ref}`);
      return { id: c.id, status: c.status, paid: c.status === 'successful' || c.paid === true, amount: Number(c.amount) / 100, metadata: c.metadata || {} };
    },
    async refund({ provider_ref, amount }) {
      try {
        const r = await call('POST', `/charges/${provider_ref}/refunds`, { amount: String(Math.round(amount * 100)) });
        return { ok: true, ref: r.id };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
  };
}
