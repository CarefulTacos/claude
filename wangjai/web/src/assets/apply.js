// Job application form: questions and districts come from GET /api/apply; POST /api/apply saves it (kept 180 days).
const $ = (s, el = document) => el.querySelector(s);
const form = $('#apply');
const WD = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
let questions = [];

function el(tag, attrs = {}, text = '') {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text) e.textContent = text;
  return e;
}

async function load() {
  try {
    const r = await fetch('/api/apply', { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    questions = d.questions;
    for (const x of d.districts) $('#district').append(el('option', { value: x }, x));
    questions.forEach((q, i) => {
      const l = el('label', {}, `${i + 1}. ${q}`);
      l.append(el('textarea', { name: 'a' + i, maxlength: '1000', required: '' }));
      $('#questions').append(l);
    });
  } catch {
    const e = $('#load-error');
    e.textContent = 'โหลดแบบฟอร์มไม่สำเร็จ ลองรีเฟรชหน้าอีกครั้ง';
    e.hidden = false;
  }
  WD.forEach((n, i) => {
    const l = el('label', { class: 'check' });
    l.append(el('input', { type: 'checkbox', name: 'wd', value: String(i) }), document.createTextNode(' ' + n));
    $('#days').append(l);
  });
}

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  for (const e of document.querySelectorAll('.err')) e.textContent = '';
  const f = new FormData(form);
  const body = {
    website: f.get('website') || '', nickname: f.get('nickname'), full_name: f.get('full_name'), phone: f.get('phone'), line_id: f.get('line_id'),
    district: f.get('district'), weekdays: f.getAll('wd'), avail_from: f.get('avail_from'), avail_to: f.get('avail_to'),
    experience: f.get('experience'), why: f.get('why'), answers: questions.map((_, i) => f.get('a' + i) || ''), consent: f.get('consent') === 'on',
  };
  const btn = $('#send');
  btn.disabled = true;
  try {
    const r = await fetch('/api/apply', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      for (const [k, v] of Object.entries(d.errors || {})) { const e = $('#err-' + k); if (e) e.textContent = v; }
      $('#form-error').textContent = d.error || 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง';
      const first = Object.keys(d.errors || {})[0];
      if (first) $('#err-' + first)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    $('#form-area').hidden = true;
    $('#done').hidden = false;
    window.scrollTo(0, 0);
  } catch {
    $('#form-error').textContent = 'เชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง';
  } finally { btn.disabled = false; }
});

load();
