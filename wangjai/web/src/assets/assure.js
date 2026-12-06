// Wangjai Assure page: plans from the shared plan file (same source as the backend), TH/EN toggle,
// and the interest form (POST /api/assure/interest, kept 180 days, nothing charged).
import { ASSURE_PLANS, ASSURE_ONBOARDING_FEE, ASSURE_DISPATCH_FEE, ASSURE_ANNUAL_MONTHS } from '/shared/assure-plans.js';

const $ = (s, el = document) => el.querySelector(s);
const fmt = (n) => Number(n).toLocaleString('en-US');
function el(tag, attrs = {}, text = '') {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text) e.textContent = text;
  return e;
}

let lang = 'th';
function renderPlans() {
  const box = $('#plan-list');
  box.textContent = '';
  for (const p of ASSURE_PLANS) {
    const card = el('div', { class: 'plan' + (p.key === 'premium' ? ' main' : '') });
    const tag = { essential: ['เริ่มต้น', 'Start here'], premium: ['นิยมที่สุด', 'Most chosen'], signature: ['ดูแลครบที่สุด', 'Most complete'] }[p.key] || ['', ''];
    card.append(el('span', { class: 'eyebrow' }, tag[lang === 'en' ? 1 : 0]));
    card.append(el('h3', {}, lang === 'en' ? p.name : `${p.name} · ${p.nameTh}`));
    const amt = el('div', { class: 'amt' }, `฿${fmt(p.monthly)} `);
    amt.append(el('small', {}, lang === 'en' ? '/ month' : 'บาท/เดือน'));
    card.append(amt);
    card.append(el('p', { class: 'small muted' }, lang === 'en'
      ? `Annual ฿${fmt(p.monthly * ASSURE_ANNUAL_MONTHS)} (2 months free)`
      : `รายปี ฿${fmt(p.monthly * ASSURE_ANNUAL_MONTHS)} (จ่าย ${ASSURE_ANNUAL_MONTHS} เดือน)`));
    const ul = el('ul');
    for (const f of p.features[lang]) ul.append(el('li', {}, f));
    card.append(ul);
    box.append(card);
  }
  $('#plan-note').textContent = lang === 'en'
    ? `One-off onboarding ฿${fmt(ASSURE_ONBOARDING_FEE)} (identity check, consent, emergency contacts, key holder, medical info card) — waived on Signature. Extra home visits ฿${fmt(ASSURE_DISPATCH_FEE)} each in Bangkok. Not an emergency service: call 1669.`
    : `ค่าแรกเข้าครั้งเดียว ฿${fmt(ASSURE_ONBOARDING_FEE)} (ยืนยันตัวตน ขอความยินยอม ตั้งผู้ติดต่อ ผู้ถือกุญแจ และบัตรข้อมูลสุขภาพ) Signature ไม่มีค่าแรกเข้า · ส่งผู้ช่วยครั้งที่เกินแพ็กเกจ ครั้งละ ฿${fmt(ASSURE_DISPATCH_FEE)} ในกรุงเทพฯ · ไม่ใช่บริการฉุกเฉิน โทร 1669`;
}

function setLang(l) {
  lang = l === 'en' ? 'en' : 'th';
  document.documentElement.lang = lang;
  for (const x of document.querySelectorAll('[data-lang]')) x.hidden = x.dataset.lang !== lang;
  for (const b of document.querySelectorAll('[data-set]')) b.setAttribute('aria-pressed', String(b.dataset.set === lang));
  const sel = document.querySelector('select[name=language]');
  if (sel) sel.value = lang;
  renderPlans();
  try { localStorage.setItem('assure-lang', lang); } catch { /* private mode */ }
}

for (const b of document.querySelectorAll('[data-set]')) b.addEventListener('click', () => setLang(b.dataset.set));
for (const p of ASSURE_PLANS) $('#plan-select').append(el('option', { value: p.key }, `${p.name} ฿${fmt(p.monthly)}`));
let saved = null;
try { saved = localStorage.getItem('assure-lang'); } catch { /* ignore */ }
setLang(new URLSearchParams(location.search).get('lang') || saved || 'th');

const form = $('#interest');
form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  for (const e of document.querySelectorAll('.err')) e.textContent = '';
  const f = new FormData(form);
  const body = {
    website: f.get('website') || '', name: f.get('name'), phone: f.get('phone'), line_id: f.get('line_id'), email: f.get('email'),
    for_whom: f.get('for_whom'), plan: f.get('plan'), language: f.get('language'), note: f.get('note'), consent: f.get('consent') === 'on',
  };
  const btn = $('#send');
  btn.disabled = true;
  try {
    const r = await fetch('/api/assure/interest', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) {
      for (const [k, v] of Object.entries(d.errors || {})) { const e = $('#err-' + k); if (e) e.textContent = v; }
      $('#form-error').textContent = d.error || (lang === 'en' ? 'Could not send. Please try again.' : 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง');
      return;
    }
    $('#form-area').hidden = true;
    $('#done').hidden = false;
  } catch {
    $('#form-error').textContent = lang === 'en' ? 'No connection. Please try again.' : 'เชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง';
  } finally { btn.disabled = false; }
});
