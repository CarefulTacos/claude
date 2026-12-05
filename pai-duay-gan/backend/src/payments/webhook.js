// POST /webhooks/payment (Opn Payments). The body only tells us which charge changed; we re-fetch
// the charge from Opn with our secret key and trust only that answer (see opn.js).
import { json, fail } from '../lib/http.js';
import { loadSettings } from '../lib/settings.js';
import { markPaid } from '../lib/ops.js';
import { audit } from '../lib/bookings.js';

export async function handlePaymentWebhook(request, deps) {
  if (request.method !== 'POST') return fail(405, 'Method not allowed');
  const raw = await request.text();
  if (raw.length > 128 * 1024) return fail(413, 'too large');
  let ev;
  try { ev = JSON.parse(raw); } catch { return fail(400, 'bad json'); }
  const data = ev && ev.data;
  const chargeId = data && data.object === 'charge' ? data.id : null;
  if (!chargeId || !/^chrg_[A-Za-z0-9_]+$/.test(chargeId)) return json({ ok: true, ignored: true });

  const payment = await deps.repo.findPaymentByRef(chargeId);
  if (!payment || payment.provider !== 'opn') return json({ ok: true, ignored: true });
  if (payment.status === 'paid') return json({ ok: true, already: true });

  let charge;
  try {
    charge = await deps.providers.opn.fetchCharge(chargeId);
  } catch (err) {
    console.error('Opn re-fetch failed', err.message);
    return fail(502, 'retry later'); // non-2xx so Opn retries
  }
  if (!charge || !charge.paid) return json({ ok: true, paid: false });
  const b = await deps.repo.getBooking(payment.booking_id);
  if (!b) return json({ ok: true, ignored: true });
  if (Math.round(charge.amount) !== payment.amount || (charge.metadata.payment_id && charge.metadata.payment_id !== payment.id)) {
    await audit(deps.repo, 'system', b.id, 'payment', `ยอดจาก Opn ไม่ตรง (${charge.amount} ≠ ${payment.amount}) ไม่ได้บันทึกว่าชำระ`);
    return json({ ok: true, mismatch: true });
  }
  const settings = await loadSettings(deps.repo, deps.brand);
  const r = await markPaid(deps, b, settings, { payment, amount: payment.amount, actor: 'opn' });
  return json({ ok: true, paid: true, already: r.already });
}
