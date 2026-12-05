// Fallback provider: a PromptPay QR with the amount (EMV payload). Nothing confirms the transfer
// automatically, so the owner marks the booking paid in the admin screen and refunds by hand.
import { promptpayPayload } from '../../../web/src/shared/promptpay.js';

export function staticPromptpay() {
  return {
    name: 'static_promptpay',
    automatic: false,
    async createCharge({ amount, settings }) {
      if (!settings.promptpay_id) throw new Error('ยังไม่ได้ตั้งค่าหมายเลขพร้อมเพย์ในหลังบ้าน');
      return { provider_ref: null, emv_payload: promptpayPayload(settings.promptpay_id, amount), qr_image_url: null, status: 'pending' };
    },
    async fetchCharge() { return null; },
    async refund() { return { ok: false, manual: true, error: 'static PromptPay cannot refund automatically' }; },
  };
}
