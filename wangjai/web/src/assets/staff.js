// Staff portal (assistants): training with the AI trainer, my tier, and my jobs (confirm, phases with live location,
// check in/out, can't go, sign off a trainee).
// The personal link is /staff/#k=<token>. The token is kept in this browser only and removed from the address bar.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const val = (v) => (v instanceof Raw ? v.s : Array.isArray(v) ? v.map(val).join('') : v === false || v == null ? '' : esc(v));
function html(strings, ...vals) { return new Raw(strings.reduce((o, s, i) => o + s + (i < vals.length ? val(vals[i]) : ''), '')); }
const app = $('#app');
const mount = (h) => { app.innerHTML = h.s; window.scrollTo(0, 0); };
const KEY = 'wj-staff-token';
const WD_TIME = (iso) => (iso ? new Date(Date.parse(iso) + 7 * 3600e3).toISOString().slice(11, 16) : '');

// ---------- token ----------
function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode: keep in memory only */ } }
function read(k) { try { return localStorage.getItem(k); } catch { return null; } }
let token = null;
{
  const m = /(?:^#|&)k=([A-Za-z0-9_-]{20,200})/.exec(location.hash);
  if (m) { token = m[1]; store(KEY, token); history.replaceState(null, '', location.pathname); } else token = read(KEY);
}

function signedOut(msg) {
  token = null; store(KEY, null);
  $('#who').textContent = '';
  mount(html`<section class="card stack"><h1>พอร์ทัลผู้ช่วย</h1><p>${msg}</p>
    <p class="small muted">เปิดลิงก์ส่วนตัวที่เจ้าของส่งให้ทาง LINE · ลิงก์ใช้ได้ 180 วัน ถ้าหมดอายุหรือทำหายให้ขอลิงก์ใหม่</p></section>`);
}

async function api(path, body) {
  const r = await fetch('/api/staff/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Accept: 'application/json', 'X-Access-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let d = {};
  try { d = await r.json(); } catch { /* not JSON */ }
  if (r.status === 401) { signedOut(d.error || 'ลิงก์ไม่ถูกต้องหรือหมดอายุ'); throw new Error('signed out'); }
  if (!r.ok || d.ok === false) throw new Error(d.error || 'เกิดข้อผิดพลาด ลองใหม่อีกครั้ง');
  return d;
}

/** Run an action from a button: disable it, show errors next to it. */
function act(btn, fn) {
  btn.onclick = async () => {
    const box = btn.closest('[data-box]') || btn.parentElement;
    let err = $(':scope > .err', box);
    if (!err) { err = document.createElement('p'); err.className = 'err'; err.setAttribute('role', 'alert'); box.append(err); }
    err.textContent = '';
    btn.disabled = true;
    try { await fn(); } catch (e) { if (e.message !== 'signed out') err.textContent = e.message; } finally { btn.disabled = false; }
  };
}

// ---------- shell ----------
let me = null;
let tab = 'training';
async function start() {
  if (!token) return signedOut('ยังไม่ได้เข้าสู่ระบบ');
  try { me = await api('me'); } catch (e) { if (e.message !== 'signed out') mount(html`<p class="alert">${e.message}</p>`); return; }
  $('#who').innerHTML = html`${me.nickname} · <button class="btn ghost sm" type="button" id="logout">ออกจากระบบ</button>`.s;
  $('#logout').onclick = () => signedOut('ออกจากระบบแล้ว (เครื่องนี้ลืมลิงก์แล้ว)');
  tab = me.training_status === 'ready' ? 'jobs' : 'training';
  show();
}
function tabs() {
  return html`<div class="tabs" role="tablist">
    <button type="button" role="tab" data-tab="training" aria-selected="${tab === 'training'}">เทรนนิ่ง</button>
    <button type="button" role="tab" data-tab="jobs" aria-selected="${tab === 'jobs'}">งานของฉัน</button></div>`;
}
function wireTabs() { for (const b of $$('[data-tab]')) b.onclick = () => { tab = b.dataset.tab; show(); }; }
async function show() {
  try { if (tab === 'jobs') await jobs(); else await training(); } catch (e) { if (e.message !== 'signed out') mount(html`${tabs()}<p class="alert">${e.message}</p>`); wireTabs(); }
}

// ---------- training ----------
const STATUS_NOTE = {
  training: 'เรียนให้ครบทุกบท (แบบทดสอบถูกทุกข้อ + ผ่านสถานการณ์จำลอง) แล้วกด "ส่งให้เจ้าของอนุมัติ"',
  awaiting_approval: 'ส่งผลเทรนให้เจ้าของแล้ว รอเจ้าของอนุมัติ',
  awaiting_shadow: 'เจ้าของอนุมัติแล้ว งานแรกคุณจะไปคู่กับรุ่นพี่ รุ่นพี่จะยืนยันทักษะตามรายการด้านล่าง ดูนัดได้ที่แท็บ "งานของฉัน"',
  ready: 'ผ่านการเทรนแล้ว ทบทวนบทเรียนได้ตลอด',
};
async function training() {
  me = await api('me');
  const done = me.modules.filter((m) => m.complete).length;
  mount(html`${tabs()}
    <section class="card stack"><h1>สวัสดี ${me.nickname}</h1>
      <p><span class="chip ${me.training_status === 'ready' ? 'paid' : 'new'}">${me.training_label}</span></p>
      <p>${STATUS_NOTE[me.training_status] || ''}</p>
      ${me.owner_note ? html`<p class="note">ข้อความจากเจ้าของ: ${me.owner_note}</p>` : ''}
      <div><div class="progress" aria-hidden="true"><i style="width:${Math.round((done / me.modules.length) * 100)}%"></i></div>
        <p class="small muted">ผ่านแล้ว ${done}/${me.modules.length} บท · เกณฑ์: ${me.pass_rule}</p></div>
      ${me.can_submit ? html`<div data-box><button class="btn" type="button" id="submit">ส่งให้เจ้าของอนุมัติ</button></div>` : ''}
    </section>
    <section class="stack">${me.modules.map((m, i) => html`<button class="mod" type="button" data-mod="${m.id}">
      <span><span class="t">${i + 1}. ${m.title}</span><br><span class="small muted">~${m.minutes} นาที · แบบทดสอบ ${m.quiz_passed ? '✓' : '—'}${m.scenario_needed ? ` · สถานการณ์จำลอง ${m.scenario_passed ? '✓' : '—'}` : ''}</span></span>
      <span class="${m.complete ? 'stamp' : 'small muted'}">${m.complete ? 'ผ่าน' : 'เริ่มเรียน ›'}</span></button>`)}</section>
    ${me.training_status === 'awaiting_shadow' ? html`<section class="card"><h2>รายการที่รุ่นพี่จะดูในงานคู่</h2><ul>${me.practical.map((p) => html`<li>${p}</li>`)}</ul></section>` : ''}
    <section class="card stack" data-box><h2>ถามผู้ฝึกสอน (AI)</h2>
      <p class="small muted">ตอบจากคู่มือเท่านั้น ถ้าคู่มือไม่มีคำตอบ ระบบส่งคำถามให้เจ้าของ · เรื่องฉุกเฉินจริงโทร 1669 ก่อนเสมอ</p>
      <label>คำถาม <textarea id="q" maxlength="500" style="min-height:80px"></textarea></label>
      <div class="row"><button class="btn sm" type="button" id="ask">ถาม</button></div>
      <div id="answer"></div></section>`);
  wireTabs();
  for (const b of $$('[data-mod]')) b.onclick = () => moduleView(b.dataset.mod).catch((e) => { if (e.message !== 'signed out') alert(e.message); });
  const sb = $('#submit');
  if (sb) act(sb, async () => { await api('submit', {}); await training(); });
  act($('#ask'), async () => {
    const r = await api('ask', { question: $('#q').value });
    $('#answer').innerHTML = html`<div class="note" style="white-space:pre-wrap">${r.answer}</div>`.s;
  });
}

async function moduleView(id) {
  const d = await api('modules/' + id);
  const m = d.module;
  const transcript = d.transcript || (m.scenario ? [{ role: 'persona', text: m.scenario.opening }] : []);
  mount(html`<p><button class="btn ghost sm" type="button" id="back">‹ กลับ</button></p>
    <h1>${m.title}</h1>
    <section class="card"><h2>บทเรียน</h2><ul class="lesson">${m.lesson.map((l) => html`<li>${l}</li>`)}</ul></section>
    <section class="card stack" data-box><h2>แบบทดสอบ ${d.state.quiz_passed ? html`<span class="stamp">ผ่านแล้ว</span>` : ''}</h2>
      <p class="small muted">ต้องถูกทุกข้อ ทำใหม่ได้ไม่จำกัด</p>
      <form id="quiz" class="stack">${m.quiz.map((q, i) => html`<fieldset class="q" data-q="${i}"><legend><b>${i + 1}. ${q.q}</b></legend>
        ${q.choices.map((c, j) => html`<label><input type="radio" name="q${i}" value="${j}" required> <span>${c}</span></label>`)}
        <p class="small why"></p></fieldset>`)}
        <div class="row"><button class="btn" type="submit">ส่งคำตอบ</button><span id="qres" class="small"></span></div></form></section>
    ${m.scenario ? html`<section class="card stack" data-box><h2>สถานการณ์จำลอง: ${m.scenario.title} ${d.state.scenario_passed ? html`<span class="stamp">ผ่านแล้ว</span>` : ''}</h2>
      <p>${m.scenario.situation}</p>
      <details><summary class="small">ผู้ตรวจจะดูอะไรบ้าง</summary><ul class="small">${m.scenario.rubric.map((r) => html`<li>${r}</li>`)}</ul></details>
      <div class="chat" id="chat"></div>
      <label>คำตอบของคุณ <textarea id="say" maxlength="600" style="min-height:70px"></textarea></label>
      <div class="row"><button class="btn sm" type="button" id="send">ส่ง</button><button class="btn ghost sm" type="button" id="grade">ส่งให้ตรวจ</button><button class="btn ghost sm" type="button" id="reset">เริ่มใหม่</button></div>
      <div id="gres"></div></section>` : ''}`);
  $('#back').onclick = () => show();

  const drawChat = (t) => {
    const c = $('#chat');
    if (!c) return;
    c.innerHTML = t.map((x) => html`<div class="bubble ${x.role === 'trainee' ? 'trainee' : 'persona'}">${x.text}</div>`.s).join('');
    c.scrollTop = c.scrollHeight;
  };
  drawChat(transcript);

  $('#quiz').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#quiz button[type=submit]');
    btn.disabled = true;
    try {
      const answers = m.quiz.map((_, i) => Number((new FormData(ev.target)).get('q' + i)));
      const r = await api(`modules/${id}/quiz`, { answers });
      r.results.forEach((x, i) => {
        const f = $(`[data-q="${i}"]`);
        f.classList.toggle('right', x.ok); f.classList.toggle('wrong', !x.ok);
        $('.why', f).textContent = x.ok ? '✓' : `✗ ยังไม่ถูก${x.why ? ' — ' + x.why : ''}`;
      });
      $('#qres').textContent = r.passed ? '🎉 ผ่านแบบทดสอบ' : `ถูก ${r.correct}/${r.total} ข้อ ลองใหม่ได้`;
    } catch (e) { if (e.message !== 'signed out') $('#qres').textContent = e.message; } finally { btn.disabled = false; }
  });

  if (!m.scenario) return;
  act($('#send'), async () => {
    const message = $('#say').value.trim();
    if (!message) throw new Error('พิมพ์คำตอบก่อน');
    const r = await api(`modules/${id}/scenario`, { message });
    $('#say').value = '';
    drawChat(r.transcript);
    if (r.done) $('#gres').innerHTML = html`<p class="note small">บทสนทนาจบแล้ว กด "ส่งให้ตรวจ"</p>`.s;
  });
  act($('#grade'), async () => {
    $('#gres').innerHTML = html`<p class="small muted">ผู้ตรวจกำลังอ่าน…</p>`.s;
    const r = await api(`modules/${id}/scenario/grade`, {});
    $('#gres').innerHTML = html`<div class="${r.pass ? 'note' : 'alert'} stack"><b>${r.pass ? '🎉 ผ่าน' : 'ยังไม่ผ่าน ลองใหม่ได้'}</b>
      ${r.criteria.map((c) => html`<div class="crit small"><span>${c.ok ? '✓' : '✗'}</span><span>${c.criterion}${c.note ? html`<br><span class="muted">${c.note}</span>` : ''}</span></div>`)}
      <p class="small">${r.feedback}</p></div>`.s;
    drawChat([{ role: 'persona', text: m.scenario.opening }]);
  });
  act($('#reset'), async () => { const r = await api(`modules/${id}/scenario/reset`, {}); drawChat(r.transcript); $('#gres').innerHTML = ''; });
}

// ---------- tier ----------
function tierCard(t) {
  if (!t) return '';
  const n = t.next;
  const show = (c) => (c.key === 'rating' ? (c.have == null ? 'ยังไม่มีรีวิว' : `${c.have} / ${c.need}`) : c.key === 'jobs' || c.key === 'months' ? `${c.have} / ${c.need}` : c.ok ? 'ครบ' : 'ยังไม่ครบ');
  return html`<section class="card stack" id="tier"><div class="row" style="justify-content:space-between"><h2>ระดับของฉัน</h2>
      <span class="chip tier-${t.tier}">${t.label}${t.pay_pct ? ` · ค่าแรง +${t.pay_pct}%` : ''}</span></div>
    ${t.review_pending ? html`<p class="note">เจ้าของกำลังทบทวนระดับของคุณ (หลังมีเรื่องด้านความปลอดภัย) ระหว่างนี้ยังรับงานได้ตามปกติถ้าไม่ได้ถูกพักงาน</p>` : ''}
    <p class="small muted">งานที่จบแล้ว ${t.stats.jobs} งาน · คะแนนเฉลี่ย ${t.stats.rating ?? '-'} (${t.stats.ratings} รีวิว)</p>
    ${n ? html`<h3>เป้าหมายถัดไป: ${n.label} (ค่าแรง +${n.pay_pct}%)</h3>
      <ul class="checks">${n.checks.map((c) => html`<li class="${c.ok ? 'ok' : ''}"><span aria-hidden="true">${c.ok ? '✓' : '○'}</span> ${c.label} <span class="small muted">${show(c)}</span></li>`)}</ul>
      <p class="small muted">ครบทุกข้อแล้ว ระบบจะเสนอเจ้าของให้อนุมัติเลื่อนระดับเอง (ตรวจทุกคืน)</p>`
    : html`<p class="small">คุณอยู่ระดับสูงสุดแล้ว ขอบคุณที่ดูแลรุ่นน้อง: ได้ +${200} บาททุกครั้งที่ยืนยันทักษะผู้ช่วยใหม่ในงานคู่</p>`}
  </section>`;
}

// ---------- live location (only during a job, only while this page is open) ----------
const PHASE_BTN = { on_the_way: 'เริ่มเดินทางไปรับ', in_service: 'ถึงบ้านลูกค้า เริ่มให้บริการ', returning: 'เสร็จธุระ กำลังพาไปส่ง' };
const SEND_EVERY_MS = 60e3;
let geo = { watch: null, jobId: null, lastSent: 0, state: 'off', at: null };
function geoText() {
  if (geo.state === 'denied') return 'ไม่ได้รับอนุญาตให้ใช้ตำแหน่ง ครอบครัวจะเห็นแค่สถานะงาน (เปิดสิทธิ์ตำแหน่งให้เบราว์เซอร์ได้ในการตั้งค่าเครื่อง)';
  if (geo.state === 'unsupported') return 'เครื่องนี้ส่งตำแหน่งไม่ได้ ครอบครัวจะเห็นแค่สถานะงาน';
  if (geo.state === 'on') return `📍 กำลังส่งตำแหน่งให้ครอบครัว${geo.at ? ` · ล่าสุด ${geo.at}` : ''}`;
  return '';
}
function paintGeo() { const el = $('#geo'); if (el) el.textContent = geoText(); }
function hhmmNow() { return new Date(Date.now() + 7 * 3600e3).toISOString().slice(11, 16); }
async function sendPoint(pos) {
  const now = Date.now();
  if (!geo.jobId || now - geo.lastSent < SEND_EVERY_MS) return;
  geo.lastSent = now;
  try {
    await api(`jobs/${geo.jobId}/location`, { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy });
    geo.at = hhmmNow(); paintGeo();
  } catch (e) { if (/ระหว่างงาน/.test(e.message)) stopGeo(); }
}
function startGeo(jobId) {
  if (geo.watch !== null && geo.jobId === jobId) return;
  stopGeo();
  geo.jobId = jobId;
  if (!('geolocation' in navigator)) { geo.state = 'unsupported'; paintGeo(); return; }
  geo.state = 'on';
  geo.watch = navigator.geolocation.watchPosition(sendPoint, (err) => { if (err.code === 1) { geo.state = 'denied'; stopGeo(true); } paintGeo(); }, { enableHighAccuracy: true, maximumAge: 30e3, timeout: 30e3 });
  paintGeo();
}
function stopGeo(keepState = false) {
  if (geo.watch !== null && 'geolocation' in navigator) navigator.geolocation.clearWatch(geo.watch);
  geo.watch = null;
  if (!keepState) { geo.state = 'off'; geo.jobId = null; }
}
function onePosition() {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition((p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      (err) => { if (err.code === 1) geo.state = 'denied'; resolve(null); }, { enableHighAccuracy: true, timeout: 8000, maximumAge: 30e3 });
  });
}

// ---------- jobs ----------
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
async function jobs() {
  const [d, m] = await Promise.all([api('jobs'), api('me')]);
  me = m;
  const list = d.jobs.sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time));
  const tracked = list.find((j) => j.tracking);
  mount(html`${tabs()}
    ${me.training_status === 'ready' ? tierCard(me.tier) : ''}
    <p class="small muted">งานตั้งแต่เมื่อวานถึงอีก 14 วัน · ห้ามยกหรืออุ้มผู้สูงอายุทั้งตัว ถ้าหน้างานไม่ตรงกับที่แจ้ง โทรหาเจ้าของก่อน · ฉุกเฉินโทร 1669</p>
    <p class="small muted">ตำแหน่งของคุณถูกส่งเฉพาะช่วงที่กดเริ่มงานจนเช็กเอาต์ และเฉพาะตอนที่หน้านี้เปิดอยู่ (ถ้าปิดหน้า/ล็อกจอนาน ตำแหน่งจะหยุดอัปเดต แอปมือถือในอนาคตจะส่งได้ต่อเนื่องกว่า) ครอบครัวเห็นแค่ตำแหน่งล่าสุด เจ้าของเห็นเส้นทาง เก็บ 30 วันแล้วลบ</p>
    <p class="note" id="geo" role="status" ${tracked ? '' : 'hidden'}></p>
    ${list.length ? list.map((j) => jobCard(j, d.practical)) : html`<p class="empty">ยังไม่มีงาน</p>`}`);
  wireTabs();
  if (tracked) startGeo(tracked.id); else stopGeo();
  paintGeo();
  for (const card of $$('[data-job]')) wireJob(card, list.find((j) => String(j.id) === card.dataset.job), d.practical);
}

function jobCard(j, practical) {
  const lead = j.role === 'lead';
  const isToday = j.date === today();
  return html`<section class="card stack job" data-job="${j.id}" data-box>
    <div class="row" style="justify-content:space-between"><h2>${j.date_label} · รับ ${j.pickup_time || '-'} · ถึง ${j.start_time}</h2>
      <span class="chip ${lead ? 'paid' : 'new'}">${lead ? 'ผู้ช่วยหลัก' : 'งานคู่ (ไปกับรุ่นพี่)'}</span></div>
    ${j.partner ? html`<p class="small">${lead ? 'ผู้ช่วยใหม่ที่ไปด้วย' : 'รุ่นพี่'}: <b>${j.partner}</b></p>` : ''}
    <dl>
      <dt>ธุระ</dt><dd>${j.purpose} · ${j.destination}</dd>
      ${j.stops ? html`<dt>จุดแวะ</dt><dd style="white-space:pre-line">${j.stops}</dd>` : ''}
      <dt>รับที่</dt><dd>${j.pickup_address} (เขต${j.district}) ${/^https:\/\//.test(j.maps_link) ? html`· <a href="${j.maps_link}" target="_blank" rel="noopener noreferrer">แผนที่</a>` : ''}</dd>
      <dt>ผู้สูงอายุ</dt><dd>${j.elder_name} อายุ ${j.elder_age}${j.second_person ? ' (ไป 2 ท่าน)' : ''}</dd>
      <dt>การเดิน</dt><dd>${j.mobility}</dd>
      <dt>การสื่อสาร</dt><dd>${j.communication}${j.communication_other ? ' · ' + j.communication_other : ''}</dd>
      <dt>สุขภาพ</dt><dd>${j.health_notes || '-'}</dd>
      ${j.fasting === 'yes' ? html`<dt>งดอาหาร</dt><dd><b>ต้องงดน้ำงดอาหาร</b></dd>` : ''}
      ${j.errands ? html`<dt>อื่น ๆ</dt><dd>${j.errands}</dd>` : ''}
      <dt>เดินทาง</dt><dd>${j.transport_mode === 'family' ? 'ครอบครัวมีคนขับ' : 'ผู้ช่วยเรียกแท็กซี่/แอป (เก็บใบเสร็จ)'}</dd>
      <dt>ผู้จอง</dt><dd>${j.booker_name} · <a href="tel:${j.booker_phone}">${j.booker_phone}</a></dd>
      <dt>ฉุกเฉิน</dt><dd>${j.emergency_phone ? html`<a href="tel:${j.emergency_phone}">${j.emergency_phone}</a>` : '-'} · 1669</dd>
    </dl>
    ${j.done ? html`<p class="stamp">งานเสร็จแล้ว</p>` : !lead ? html`<p class="small muted">ในงานคู่ รุ่นพี่เป็นคนเช็กอิน/เช็กเอาต์ คุณช่วยตามที่รุ่นพี่บอก</p>
      ${!j.checkin_at ? html`<div class="row"><button class="btn ghost sm" type="button" data-cant>ไปไม่ได้</button></div>` : ''}` : html`
      <p class="small">${j.confirmed_at ? `✓ ยืนยันรับงานแล้ว` : ''}${j.checkin_at ? ` · ✓ เช็กอิน ${WD_TIME(j.checkin_at)}` : ''}${j.checkout_at ? ` · ✓ เช็กเอาต์ ${WD_TIME(j.checkout_at)}` : ''}</p>
      ${j.tier_requested && j.tier_requested !== 'common' ? html`<p class="small">ครอบครัวขอ<b>${j.tier_requested === 'senior' ? 'ผู้ช่วยอาวุโส' : 'ผู้ช่วยชำนาญ'}</b></p>` : ''}
      ${j.phase ? html`<p class="small"><span class="chip paid">ตอนนี้: ${j.phase_label}</span></p>` : ''}
      <div class="row">
        ${!j.confirmed_at ? html`<button class="btn sm" type="button" data-confirm>ยืนยันรับงาน</button>` : ''}
        ${isToday && !j.phase && !j.checkin_at ? html`<button class="btn sm" type="button" data-phase="on_the_way">${PHASE_BTN.on_the_way}</button>` : ''}
        ${!j.checkin_at && isToday ? html`<button class="btn sm${j.phase ? '' : ' ghost'}" type="button" data-checkin>${j.phase ? PHASE_BTN.in_service : 'เช็กอิน (ถึงบ้านลูกค้าแล้ว)'}</button>` : ''}
        ${isToday && j.checkin_at && !j.checkout_at && j.phase !== 'returning' ? html`<button class="btn ghost sm" type="button" data-phase="returning">${PHASE_BTN.returning}</button>` : ''}
        ${!j.checkin_at ? html`<button class="btn ghost sm" type="button" data-cant>ไปไม่ได้</button>` : ''}
      </div>
      ${j.checkin_at && !j.checkout_at ? html`<form class="stack" data-checkout><h3>เช็กเอาต์ (ส่งกลับถึงบ้านแล้ว)</h3>
        <label>เวลาส่งถึงบ้านจริง <input type="time" name="actual_end" required></label>
        <label>ค่าเดินทางที่จ่ายจริง (บาท) <input type="number" name="transport" min="0" max="5000" step="1" value="0"></label>
        <label>บันทึกถึงครอบครัว <span class="small muted">ไปไหน หมอว่าอย่างไร ยา/นัดครั้งหน้า อาการทั่วไป (ระบบเรียบเรียงและตรวจก่อนส่งให้ครอบครัว)</span>
          <textarea name="note" maxlength="2000" required style="min-height:110px"></textarea></label>
        <div class="row"><button class="btn" type="submit">เช็กเอาต์</button></div></form>` : ''}
      ${j.needs_signoff && j.checkin_at ? html`<form class="stack" data-signoff><h3>ยืนยันทักษะของ ${j.partner || 'ผู้ช่วยใหม่'}</h3>
        <p class="small muted">ติ๊กเฉพาะข้อที่เห็นทำถูกจริงในงานนี้ · ครบทุกข้อ = พร้อมรับงานเอง</p>
        ${practical.map((p, i) => html`<label class="check"><input type="checkbox" name="i${i}"> ${p}</label>`)}
        <label>หมายเหตุถึงเจ้าของ <textarea name="note" maxlength="500" style="min-height:60px"></textarea></label>
        <div class="row"><button class="btn sm" type="submit">ส่งผลประเมิน</button></div></form>` : ''}`}
  </section>`;
}

function wireJob(card, j, practical) {
  const b = (sel) => $(sel, card);
  if (b('[data-confirm]')) act(b('[data-confirm]'), async () => { await api(`jobs/${j.id}/confirm`, {}); await jobs(); });
  if (b('[data-checkin]')) act(b('[data-checkin]'), async () => {
    if (j.phase) await api(`jobs/${j.id}/phase`, { phase: 'in_service' }); else await api(`jobs/${j.id}/checkin`, {});
    await jobs();
  });
  for (const pb of $$('[data-phase]', card)) act(pb, async () => {
    const pos = pb.dataset.phase === 'on_the_way' ? await onePosition() : null;
    await api(`jobs/${j.id}/phase`, { phase: pb.dataset.phase, ...(pos || {}) });
    await jobs();
  });
  if (b('[data-cant]')) act(b('[data-cant]'), async () => {
    const reason = prompt('ไปไม่ได้เพราะอะไร (ระบบจะหาคนแทนและแจ้งเจ้าของ)');
    if (!reason || !reason.trim()) return;
    await api(`jobs/${j.id}/cant-go`, { reason: reason.trim() });
    await jobs();
  });
  const co = b('[data-checkout]');
  if (co) {
    const btn = $('button[type=submit]', co);
    co.addEventListener('submit', (ev) => { ev.preventDefault(); btn.click(); });
    btn.type = 'button';
    act(btn, async () => {
      const f = new FormData(co);
      await api(`jobs/${j.id}/checkout`, { actual_end: f.get('actual_end'), transport: Number(f.get('transport') || 0), note: String(f.get('note') || '') });
      stopGeo();
      await jobs();
    });
  }
  const so = b('[data-signoff]');
  if (so) {
    const btn = $('button[type=submit]', so);
    so.addEventListener('submit', (ev) => { ev.preventDefault(); btn.click(); });
    btn.type = 'button';
    act(btn, async () => {
      const f = new FormData(so);
      await api(`jobs/${j.id}/signoff`, { items: practical.map((_, i) => f.get('i' + i) === 'on'), note: String(f.get('note') || '') });
      await jobs();
    });
  }
}

start();
