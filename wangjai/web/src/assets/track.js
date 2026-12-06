// Family tracking page (/track/#t=<token>): where is the assistant now? Phase timeline, the assistant's
// nickname and tier, and the LAST known position only (no trail). The token stays in the URL fragment and
// is sent in the X-Access-Token header, so it never appears in server or CDN logs. Refreshes every 30 s.
const $ = (s) => document.querySelector(s);
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const hhmm = (iso) => (iso ? new Date(Date.parse(iso) + 7 * 3600e3).toISOString().slice(11, 16) : '');
const token = (/[#&]t=([^&]+)/.exec(location.hash) || [])[1] || '';
let timer = null;

function ago(min) {
  if (min < 1) return 'เมื่อสักครู่';
  if (min < 60) return `${min} นาทีที่แล้ว`;
  return `${Math.floor(min / 60)} ชั่วโมง ${min % 60} นาทีที่แล้ว`;
}

function render(d) {
  const idx = d.timeline.findIndex((s) => s.key === d.phase);
  const steps = d.timeline.map((s, i) => {
    const cls = d.phase === 'done' || i < idx ? 'done' : i === idx ? 'now' : '';
    return `<li class="${cls}"><span class="dot" aria-hidden="true">${cls === 'done' ? '✓' : i + 1}</span><b>${esc(s.label)}</b><span class="t">${esc(hhmm(s.at))}</span></li>`;
  }).join('');
  const p = d.last_pos;
  const where = p
    ? `<div class="where"><b>ตำแหน่งล่าสุดของผู้ช่วย</b><span>อัปเดตล่าสุด ${esc(ago(p.minutes_ago))} (${esc(hhmm(p.at))} น.)${p.acc ? ` · คลาดเคลื่อนประมาณ ${esc(p.acc)} ม.` : ''}</span>
       ${p.minutes_ago > 10 ? '<span class="small muted">ตำแหน่งไม่ได้อัปเดตสักพัก อาจเพราะสัญญาณหรือโทรศัพท์ล็อกจออยู่ ถ้ากังวลโทรหาผู้ช่วยหรือเจ้าของได้เลย</span>' : ''}
       <a class="btn" href="https://www.google.com/maps/search/?api=1&amp;query=${encodeURIComponent(p.lat + ',' + p.lng)}" target="_blank" rel="noopener noreferrer">เปิดใน Google Maps</a></div>`
    : `<p class="note">${d.phase === 'done' ? 'ส่งถึงบ้านเรียบร้อยแล้ว ลิงก์นี้จะใช้ไม่ได้หลังจากนี้ 12 ชั่วโมง' : d.phase ? 'ยังไม่มีตำแหน่งล่าสุด (ผู้ช่วยอาจปิดการแชร์ตำแหน่งหรือสัญญาณไม่ดี) สถานะงานด้านบนยังอัปเดตตามจริง' : 'ผู้ช่วยยังไม่เริ่มเดินทาง หน้านี้จะอัปเดตเองเมื่อเริ่ม'}</p>`;
  $('#app').innerHTML = `<h1>ติดตามผู้ช่วย</h1>
    <section class="card stack"><p>นัด <span class="code">${esc(d.code)}</span>${d.assistant ? ` · ผู้ช่วย <b>${esc(d.assistant.nickname)}</b> (${esc(d.assistant.tier_label)})` : ''}</p>
      <p><span class="chip paid">ตอนนี้: ${esc(d.phase_label)}</span></p>
      <ol class="steps">${steps}</ol></section>
    ${where}
    <p class="small muted">ตำแหน่งแชร์เฉพาะระหว่างงานนี้ เห็นเฉพาะตำแหน่งล่าสุด (ไม่แสดงเส้นทาง) และเก็บไว้ 30 วันแล้วลบ · ฉุกเฉินโทร 1669</p>`;
}

async function load() {
  try {
    const r = await fetch('/api/track', { headers: { 'X-Access-Token': token }, cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) {
      clearInterval(timer);
      $('#app').innerHTML = `<h1>ติดตามผู้ช่วย</h1><p class="alert">${esc(d.error || 'ลิงก์ไม่ถูกต้องหรือหมดอายุแล้ว')}</p><p class="small muted">ขอลิงก์ใหม่ได้ทาง LINE</p>`;
      return;
    }
    render(d);
    if (d.phase === 'done') clearInterval(timer);
  } catch {
    const n = document.querySelector('#offline') || Object.assign(document.createElement('p'), { id: 'offline', className: 'small muted' });
    n.textContent = 'เชื่อมต่อไม่ได้ชั่วคราว จะลองใหม่อัตโนมัติ';
    $('#app').append(n);
  }
}

if (!token) $('#app').innerHTML = '<h1>ติดตามผู้ช่วย</h1><p class="alert">ลิงก์ไม่ครบ กรุณาเปิดจากข้อความ LINE อีกครั้ง</p>';
else { load(); timer = setInterval(load, 30e3); }
