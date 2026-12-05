// Payment page: /pay.html?p=PAY-000001&t=<token>. Shows the PromptPay QR for one payment request.
/* global qrcode */
const box = document.getElementById('box');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const baht = (n) => Number(n || 0).toLocaleString('th-TH');
const q = new URLSearchParams(location.search);

async function load() {
  const id = q.get('p') || '', t = q.get('t') || '';
  if (!/^PAY-\d+$/.test(id)) { box.innerHTML = '<p>ลิงก์ไม่ถูกต้อง</p>'; return; }
  const r = await fetch(`/api/pay/${encodeURIComponent(id)}?t=${encodeURIComponent(t)}`);
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) { box.innerHTML = `<p>${esc(d.error || 'ไม่พบรายการชำระเงิน')}</p>`; return; }
  const due = d.due_at ? new Date(d.due_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' }) : '';
  let qr = '';
  if (d.status === 'paid') qr = '<p><b>ชำระเรียบร้อยแล้ว ขอบคุณค่ะ</b></p>';
  else if (d.status !== 'pending') qr = '<p>รายการนี้หมดอายุหรือถูกยกเลิกแล้ว กรุณาทักทาง LINE</p>';
  else if (d.emv_payload) {
    const g = qrcode(0, 'M'); g.addData(d.emv_payload); g.make();
    qr = `<div class="qr">${g.createSvgTag({ cellSize: 6, margin: 2, scalable: true })}</div>`;
  } else if (d.qr_image_url) qr = `<div class="qr"><img alt="QR พร้อมเพย์" src="${esc(d.qr_image_url)}"></div>`;
  box.innerHTML = `<p>นัด <span class="code">${esc(d.code)}</span> ${esc(d.date_label)}${d.kind === 'extra' ? ' (ยอดส่วนเพิ่ม)' : ''}</p>
    <p class="amount">${baht(d.amount)} บาท</p>${qr}${d.status === 'pending' && due ? `<p class="small muted">ชำระภายใน ${esc(due)}</p>` : ''}
    ${d.status === 'pending' && d.provider === 'opn' ? '<p class="small">ระบบยืนยันให้อัตโนมัติหลังชำระ</p>' : d.status === 'pending' ? '<p class="small">โอนแล้วส่งสลิปทาง LINE ได้เลยค่ะ</p>' : ''}`;
}
load().catch(() => { box.innerHTML = '<p>โหลดไม่สำเร็จ กรุณาลองใหม่</p>'; });
