// "ออฟฟิศทีม AI": the AI agents as named characters at their desks, like NPCs in a game.
// Live: who is working right now (refreshes every 20 s). Replay: drag the clock to see who did what at any time of the day.
// Data: GET /api/admin/team?date= (code-made activity lines, reference codes only). Names are the owner's (settings.agent_names).

// ---------- characters (original SVG drawings) ----------
const LOOK = {
  concierge: { skin: '#F2C9A0', hair: '#3B2A20', style: 'long', shirt: '#2E8B74', extra: 'headset' },
  reviewer: { skin: '#E8B98E', hair: '#1F1A17', style: 'short', shirt: '#2F4F8F', extra: 'glasses magnifier' },
  owner_brief: { skin: '#F5D0B0', hair: '#5A3A28', style: 'bob', shirt: '#D99A2B', extra: 'clipboard' },
  auditor: { skin: '#E0AE84', hair: '#2E2420', style: 'short', shirt: '#33507A', extra: 'glasses mug' },
  trainer: { skin: '#F0C8A0', hair: '#2A1E18', style: 'bun', shirt: '#C9587C', extra: 'book pointer' },
  coordinator: { skin: '#D9A57A', hair: '#2B2B2B', style: 'spiky', shirt: '#4A9A4A', extra: 'phone' },
  recruiter: { skin: '#F4CDB0', hair: '#7A4A2A', style: 'long', shirt: '#7E5BB5', extra: 'folder' },
  bookkeeper: { skin: '#EBC09A', hair: '#3A2A22', style: 'bob', shirt: '#E07B39', extra: 'calculator' },
  marketer: { skin: '#E2B48C', hair: '#C8463A', style: 'cap', shirt: '#2A9DB0', extra: 'megaphone' },
  analyst: { skin: '#F1C6A2', hair: '#2B1F1A', style: 'bob', shirt: '#17784F', extra: 'glasses tablet' },
  guardian: { skin: '#F3CDA8', hair: '#2B1F1A', style: 'bun', shirt: '#17784F', extra: 'headset phone' },
  manager: { skin: '#E6B892', hair: '#B9B9B9', style: 'side', shirt: '#EEF0F3', extra: 'glasses tie' },
};
const HAIR_BACK = {
  long: 'M15 28 Q15 10 32 10 Q49 10 49 28 V50 H43 V30 H21 V50 H15 Z',
  bob: 'M15 30 Q14 10 32 10 Q50 10 49 30 V40 H43 V28 H21 V40 H15 Z',
};
const HAIR_FRONT = {
  short: 'M17 27 Q17 11 32 11 Q47 11 47 27 Q44 19 32 19 Q22 19 17 27 Z',
  long: 'M17 25 Q20 12 32 12 Q44 12 47 25 Q40 18 32 20 Q24 18 17 25 Z',
  bob: 'M17 25 Q20 12 32 12 Q44 12 47 25 Q40 18 32 20 Q24 18 17 25 Z',
  bun: 'M17 26 Q17 12 32 12 Q47 12 47 26 Q42 18 32 19 Q22 18 17 26 Z',
  spiky: 'M17 26 L19 14 L23 18 L26 10 L30 16 L33 9 L36 16 L40 10 L42 18 L46 14 L47 26 Q40 19 32 19 Q24 19 17 26 Z',
  cap: 'M16 24 Q16 9 32 9 Q48 9 48 24 Z',
  side: 'M17 31 Q15 22 20 19 L22 31 Z M47 31 Q49 22 44 19 L42 31 Z',
};
const EXTRA = {
  headset: '<path d="M16 28 Q16 8 32 8 Q48 8 48 28" stroke="#333" stroke-width="2.4" fill="none"/><rect x="13" y="25" width="5" height="9" rx="2" fill="#333"/><rect x="46" y="25" width="5" height="9" rx="2" fill="#333"/><path d="M15 33 Q18 41 26 39" stroke="#333" stroke-width="1.6" fill="none"/><circle cx="26.5" cy="39" r="1.7" fill="#333"/>',
  glasses: '<g fill="none" stroke="#2b2b2b" stroke-width="1.3"><circle cx="26.5" cy="29" r="4.2"/><circle cx="37.5" cy="29" r="4.2"/><path d="M30.7 29 H33.3"/></g>',
  magnifier: '<path d="M48 60 L43 67" stroke="#8a5a2b" stroke-width="3" stroke-linecap="round"/><circle cx="52" cy="54" r="6" fill="#d8ecff" stroke="#555" stroke-width="2"/>',
  clipboard: '<rect x="40" y="52" width="16" height="19" rx="2" fill="#a0723c"/><rect x="42" y="55" width="12" height="14" fill="#fff"/><path d="M44 59h8M44 62h8M44 65h5" stroke="#999" stroke-width="1"/><rect x="45" y="50" width="6" height="4" rx="1" fill="#666"/>',
  book: '<rect x="6" y="55" width="16" height="12" rx="1.5" fill="#3E7CB1"/><path d="M14 55 V67" stroke="#fff" stroke-width="1"/>',
  pointer: '<path d="M47 62 L60 44" stroke="#8a5a2b" stroke-width="2.2" stroke-linecap="round"/><circle cx="60" cy="44" r="1.8" fill="#C8463A"/>',
  phone: '<rect x="45" y="23" width="6" height="12" rx="1.6" fill="#333"/><rect x="46" y="25" width="4" height="7" fill="#7fd3c0"/>',
  folder: '<path d="M40 54 h7 l2 2 h7 v14 h-16 z" fill="#E8B84A" stroke="#B88A2A" stroke-width=".8"/>',
  calculator: '<rect x="42" y="52" width="14" height="18" rx="2" fill="#4A4A4A"/><rect x="44" y="54" width="10" height="4" fill="#BEE3C8"/><g fill="#ddd"><rect x="44" y="60" width="2.6" height="2.6"/><rect x="47.7" y="60" width="2.6" height="2.6"/><rect x="51.4" y="60" width="2.6" height="2.6"/><rect x="44" y="64" width="2.6" height="2.6"/><rect x="47.7" y="64" width="2.6" height="2.6"/><rect x="51.4" y="64" width="2.6" height="2.6" fill="#F2A65A"/></g>',
  megaphone: '<rect x="40" y="56" width="5" height="5" rx="1" fill="#B5862A"/><path d="M44 56 L58 50 V67 L44 61 Z" fill="#F2C14E" stroke="#B5862A" stroke-width="1"/>',
  mug: '<rect x="44" y="56" width="10" height="11" rx="2" fill="#fff" stroke="#17784F" stroke-width="1.4"/><path d="M54 59 q4 0 4 3 q0 3 -4 3" fill="none" stroke="#17784F" stroke-width="1.4"/><path d="M47 53 q-1.5 -2 0 -4 M51 53 q-1.5 -2 0 -4" stroke="#9bb" stroke-width="1" fill="none"/>',
  tablet: '<rect x="40" y="51" width="18" height="20" rx="2.5" fill="#fff" stroke="#14261C" stroke-width="1.4"/><rect x="44" y="62" width="3" height="6" fill="#9CC9AF"/><rect x="48" y="58" width="3" height="10" fill="#2FA36B"/><rect x="52" y="55" width="3" height="13" fill="#17784F"/>',
  tie: '<path d="M27 48 L32 52 L37 48" fill="none" stroke="#c9ccd2" stroke-width="1.4"/><path d="M30.5 50 L33.5 50 L33 53 L35 63 L32 66 L29 63 L31 53 Z" fill="#3A5A8A"/>',
};
export function avatar(role, size = 64) {
  const L = LOOK[role] || LOOK.concierge;
  let body;
  {
    const ex = L.extra.split(' ');
    body = (HAIR_BACK[L.style] ? `<path d="${HAIR_BACK[L.style]}" fill="${L.hair}"/>` : '')
      + `<path d="M14 72 V58 Q14 48 32 48 Q50 48 50 58 V72 Z" fill="${L.shirt}"/><rect x="28" y="41" width="8" height="9" fill="${L.skin}"/>`
      + `<circle cx="32" cy="28" r="15" fill="${L.skin}"/>`
      + (L.style === 'bun' ? `<circle cx="32" cy="9" r="6" fill="${L.hair}"/>` : '')
      + `<path d="${HAIR_FRONT[L.style]}" fill="${L.hair}"/>`
      + (L.style === 'cap' ? `<rect x="30" y="20" width="22" height="4" rx="2" fill="${L.hair}"/>` : '')
      + '<g class="eyes"><ellipse cx="26.5" cy="29" rx="1.8" ry="2.2" fill="#1d1d1d"/><ellipse cx="37.5" cy="29" rx="1.8" ry="2.2" fill="#1d1d1d"/></g>'
      + '<circle cx="23" cy="34" r="2.4" fill="#F28B82" opacity=".45"/><circle cx="41" cy="34" r="2.4" fill="#F28B82" opacity=".45"/>'
      + '<path d="M29 35.5 Q32 38.5 35 35.5" stroke="#7a3b2e" stroke-width="1.6" fill="none" stroke-linecap="round"/>'
      + ex.map((x) => EXTRA[x] || '').join('');
  }
  return `<svg class="av" viewBox="0 0 64 72" width="${size}" height="${Math.round(size * 1.125)}" aria-hidden="true">${body}</svg>`;
}

// ---------- office scenery (original SVG, drawn behind each room) ----------
const WIN = (x) => `<g transform="translate(${x} 14)"><rect width="92" height="58" rx="4" fill="#DDF1E5" stroke="#fff" stroke-width="4"/>`
  + '<path d="M6 58 V36 h10 V26 h8 V40 h8 V20 h10 V44 h6 V30 h12 V58 Z" fill="#B9DCC6"/><circle cx="74" cy="16" r="7" fill="#fff" opacity=".9"/>'
  + '<path d="M46 0 V58 M0 29 H92" stroke="#fff" stroke-width="3"/></g>';
const PLANT = (x) => `<g transform="translate(${x} 40)"><path d="M14 30 q-14 -14 -6 -30 q8 12 6 30 M14 30 q14 -16 4 -28 q-6 12 -4 28 M14 30 q-2 -18 0 -26" fill="#2FA36B"/><path d="M4 30 h20 l-3 16 h-14 z" fill="#fff" stroke="#9CC9AF" stroke-width="1.5"/></g>`;
const SIGN = (x, t) => `<g transform="translate(${x} 18)"><rect width="104" height="26" rx="13" fill="#17784F"/><text x="52" y="17.5" text-anchor="middle" font-size="12" font-weight="700" fill="#fff" font-family="IBM Plex Sans Thai,sans-serif">${t}</text></g>`;
const SHELF = (x) => `<g transform="translate(${x} 22)"><rect width="70" height="4" fill="#C9DCD1"/><rect y="30" width="70" height="4" fill="#C9DCD1"/>`
  + '<rect x="6" y="-18" width="8" height="18" fill="#17784F"/><rect x="15" y="-15" width="7" height="15" fill="#9CC9AF"/><rect x="23" y="-19" width="9" height="19" fill="#fff" stroke="#9CC9AF"/><rect x="44" y="-12" width="18" height="12" rx="2" fill="#E4F4EA" stroke="#9CC9AF"/>'
  + '<rect x="8" y="12" width="20" height="18" rx="2" fill="#fff" stroke="#9CC9AF"/><rect x="34" y="14" width="7" height="16" fill="#2FA36B"/><rect x="42" y="12" width="7" height="18" fill="#B9DCC6"/></g>';
const BOARD = (x) => `<g transform="translate(${x} 14)"><rect width="96" height="56" rx="3" fill="#fff" stroke="#C9DCD1" stroke-width="3"/>`
  + '<path d="M10 44 L28 30 L44 36 L62 18 L84 24" fill="none" stroke="#2FA36B" stroke-width="3" stroke-linecap="round"/><path d="M10 12 h34 M10 20 h22" stroke="#9CC9AF" stroke-width="3" stroke-linecap="round"/></g>';
const CLOCK = (x) => `<g transform="translate(${x} 30)"><circle r="12" fill="#fff" stroke="#9CC9AF" stroke-width="2.5"/><path d="M0 0 V-7 M0 0 L5 3" stroke="#14261C" stroke-width="1.8" stroke-linecap="round"/></g>`;
const LAMP = (x) => `<g transform="translate(${x} 0)"><path d="M0 0 V12" stroke="#9CC9AF" stroke-width="2"/><path d="M-12 26 Q0 8 12 26 Z" fill="#fff" stroke="#9CC9AF" stroke-width="1.5"/></g>`;
const COUNTER = '<g transform="translate(250 60)"><rect width="140" height="30" rx="6" fill="#fff" stroke="#9CC9AF" stroke-width="2"/><rect x="10" y="8" width="54" height="14" rx="7" fill="#2FA36B"/><text x="37" y="18.5" text-anchor="middle" font-size="9" fill="#fff" font-weight="700" font-family="sans-serif">LINE</text><circle cx="110" cy="15" r="7" fill="#E4F4EA" stroke="#9CC9AF"/></g>';
const SCENE = {
  front: WIN(18) + SIGN(130, 'วางใจ ยินดีต้อนรับ') + COUNTER + PLANT(370),
  staff: BOARD(18) + SIGN(130, 'ห้องฝึกผู้ช่วย') + SHELF(250) + PLANT(340),
  owner: SHELF(14) + CLOCK(118) + WIN(150) + PLANT(256),
  back: SHELF(14) + LAMP(120) + BOARD(150) + PLANT(262),
  manager: WIN(14) + LAMP(130) + BOARD(160) + PLANT(268),
};
export function scene(zone) {
  return `<svg class="scene" viewBox="0 0 400 100" preserveAspectRatio="xMinYMin slice" aria-hidden="true" focusable="false">`
    + '<rect width="400" height="100" fill="url(#wallg)"/><defs><linearGradient id="wallg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F4FAF6"/><stop offset="1" stop-color="#E4F4EA"/></linearGradient></defs>'
    + (SCENE[zone] || '') + '<rect y="92" width="400" height="8" fill="#C9DCD1"/></svg>';
}

// ---------- page ----------
const ZONES = [
  { key: 'front', name: 'หน้าร้าน LINE', icon: '💬' },
  { key: 'staff', name: 'ฝ่ายผู้ช่วย', icon: '🧑‍🏫' },
  { key: 'owner', name: 'ห้องเจ้าของ', icon: '🗂️' },
  { key: 'back', name: 'หลังบ้าน', icon: '🧾' },
  { key: 'manager', name: 'ห้องผู้จัดการ', icon: '🧭' },
];
const OUT_CLASS = { ok: 'ok', held: 'held', blocked: 'held', failed: 'bad', error: 'bad' };
const DAY = 1440;
const minOf = (iso) => Math.floor(((Date.parse(iso) + 7 * 3600e3) % 86400e3) / 60e3);
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const nowMin = () => minOf(new Date().toISOString());
const secs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} วิ` : `${ms} มิลลิวินาที`);

let timer = null;
let playTimer = null;

export async function teamPage(h) {
  clearInterval(timer); clearInterval(playTimer);
  const { html, raw, api, mount, toast } = h;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  let date = null;
  let d = null;
  let at = null;        // null = live; else minute of the day being replayed
  let filter = '';      // role filter for the log
  let shown = 25;

  async function load() {
    d = await api('team' + (date ? `?date=${date}` : ''));
    date = d.date;
  }
  const isToday = () => d.date === d.today;
  const nameOf = (role) => (d.characters.find((c) => c.role === role) || {}).name || role;
  const actsOf = (role) => d.activities.filter((x) => x.role === role);

  /** What a character is doing at minute t (replay), or right now (live). */
  function stateAt(c, t) {
    if (!c.enabled) return { kind: c.paused ? 'paused' : 'off' };
    const acts = actsOf(c.role);
    if (t === null) {
      if (c.now.state === 'busy') return { kind: 'busy', label: c.now.label, ref: c.now.ref };
      t = isToday() ? nowMin() : DAY - 1;
    }
    for (const a of acts) {
      const end = minOf(a.at);
      const start = end - Math.max(1, Math.ceil(a.ms / 60e3));
      if (start <= t && t <= end + 1) return { kind: 'busy', label: d.tasks[`${a.role}.${a.kind}`] || a.kind, ref: a.ref, outcome: a.outcome };
    }
    const last = acts.find((a) => minOf(a.at) <= t);
    if (last && t - minOf(last.at) <= 15) return { kind: 'recent', label: d.tasks[`${last.role}.${last.kind}`] || last.kind, ref: last.ref, outcome: last.outcome, ago: t - minOf(last.at), note: last.note };
    if (!last || t - minOf(last.at) > 180) return { kind: 'sleep' };
    return { kind: 'idle' };
  }

  function bubble(c, st) {
    const ref = st.ref ? ` ${st.ref}` : '';
    switch (st.kind) {
      case 'busy': return html`<div class="bubble busy" role="status">กำลัง${st.label}${ref}<span class="dots"><i></i><i></i><i></i></span></div>`;
      case 'recent': return html`<div class="bubble ${OUT_CLASS[st.outcome] || ''}">${st.outcome === 'error' || st.outcome === 'failed' ? '😵 ' : st.outcome === 'held' || st.outcome === 'blocked' ? '✋ ' : '✓ '}${st.label}${ref} · ${d.outcomes[st.outcome] || ''}<small>${st.ago ? `${st.ago} นาทีก่อน` : 'เมื่อกี้'}</small></div>`;
      case 'paused': return html`<div class="bubble bad">⏸ ${nameOf('manager')}ให้พักไว้<small>${c.paused.reason}</small></div>`;
      case 'off': return html`<div class="bubble muted">ปิดอยู่ (ลาพัก)</div>`;
      case 'sleep': return html`<div class="bubble muted">💤 ไม่มีงานช่วงนี้</div>`;
      default: return html`<div class="bubble muted">☕ ว่าง รองานอยู่</div>`;
    }
  }

  function hourStrip(role, t) {
    const n = Array(24).fill(0);
    for (const a of actsOf(role)) n[Math.floor(minOf(a.at) / 60)]++;
    const max = Math.max(1, ...n);
    const cur = t === null ? (isToday() ? Math.floor(nowMin() / 60) : -1) : Math.floor(t / 60);
    return html`<div class="hours" aria-label="จำนวนงานรายชั่วโมง">${n.map((x, i) => html`<i class="${i === cur ? 'cur' : ''}" style="--a:${x ? 0.25 + 0.75 * (x / max) : 0}" title="${String(i).padStart(2, '0')}:00 · ${x} ครั้ง"></i>`)}</div>`;
  }

  function desk(c, t) {
    const st = stateAt(c, t);
    const n = actsOf(c.role).length;
    return html`<button type="button" class="npc ${st.kind} ${st.outcome ? 'o-' + (OUT_CLASS[st.outcome] || '') : ''}" data-role="${c.role}" aria-label="${c.name} ${c.title}: ดูรายละเอียด">
      ${bubble(c, st)}
      <span class="figure">${raw(avatar(c.role, 64))}<span class="deskbox"><span class="screen"><i></i><i></i><i></i></span></span></span>
      <span class="plate"><b>${c.name}</b><span class="dot"></span></span>
      <span class="small muted role">${c.title}</span>
      <span class="small muted">${n ? `วันนี้ ${n} งาน` : 'ยังไม่มีงาน'}</span>
      ${hourStrip(c.role, t)}
    </button>`;
  }

  function logRows() {
    const rows = d.activities.filter((a) => (!filter || a.role === filter) && (at === null || minOf(a.at) <= at));
    return html`${rows.slice(0, shown).map((a) => html`<li class="o-${OUT_CLASS[a.outcome] || ''}">
        <span class="t">${hhmm(minOf(a.at))}</span>${raw(avatar(a.role, 26))}
        <span><b>${nameOf(a.role)}</b> ${a.note || d.tasks[`${a.role}.${a.kind}`] || a.kind}${a.ref ? html` · <code>${a.ref}</code>` : ''}
        <span class="small muted"> · ${d.outcomes[a.outcome] || a.outcome}${a.ms ? ` · ${secs(a.ms)}` : ''}</span></span></li>`)}
      ${rows.length > shown ? html`<li><button type="button" class="btn ghost sm" id="more">ดูเพิ่ม (${rows.length - shown})</button></li>` : ''}
      ${rows.length ? '' : html`<li class="empty">ยังไม่มีบันทึก${at !== null ? 'ถึงเวลานี้' : ''}</li>`}`;
  }

  function summary() {
    const acts = at === null ? d.activities : d.activities.filter((a) => minOf(a.at) <= at);
    const c = (k) => acts.filter((a) => (Array.isArray(k) ? k : [k]).includes(a.outcome)).length;
    const busy = d.characters.filter((x) => stateAt(x, at).kind === 'busy').length;
    return html`<div class="tstats">
      <div><b>${acts.length}</b><span>งาน${isToday() && at === null ? 'วันนี้' : ''}</span></div>
      <div><b>${busy}</b><span>กำลังทำงาน</span></div>
      <div><b>${c(['held', 'blocked'])}</b><span>ส่งให้คุณดู/ไม่ให้ผ่าน</span></div>
      <div class="${c(['error', 'failed']) ? 'bad' : ''}"><b>${c(['error', 'failed'])}</b><span>ล่ม/ทำไม่สำเร็จ</span></div></div>`;
  }

  function office() {
    return html`${ZONES.map((z) => {
      const cast = d.characters.filter((c) => c.zone === z.key);
      return html`<section class="room room-${z.key}">${raw(scene(z.key))}<h2><span aria-hidden="true">${z.icon}</span> ${z.name}</h2><div class="desks">${cast.map((c) => desk(c, at))}</div></section>`;
    })}`;
  }

  function clockLabel() {
    if (at === null) return isToday() ? html`<span class="live">● สด</span> ${hhmm(nowMin())}` : html`ทั้งวัน`;
    return html`⏱ ${hhmm(at)}`;
  }

  function render() {
    const maxMin = isToday() ? nowMin() : DAY - 1;
    mount(html`
      <div class="page-head"><h1>ออฟฟิศทีม AI</h1>
        <label class="small">วันที่ <input type="date" id="tdate" value="${d.date}" max="${d.today}" min="${addDays(d.today, -30)}"></label></div>
      <p class="small muted">แต่ละตัวคือเอเจนต์ AI หนึ่งหน้าที่ กดที่ตัวละครเพื่อดูว่าทำอะไรได้/ไม่ได้ และงานทั้งหมดของวัน · บันทึกเป็นสรุปที่โค้ดเขียน มีแค่รหัสอ้างอิง (ไม่มีชื่อ เบอร์ ข้อมูลสุขภาพ) เก็บ 30 วัน · ลูกค้าไม่เห็นชื่อตัวละครเหล่านี้</p>
      <div id="tsum">${summary()}</div>
      <div class="clock card">
        <div class="row" style="justify-content:space-between"><b id="clockl">${clockLabel()}</b>
          <span class="row"><button type="button" class="btn ghost sm" id="play">${playTimer ? '⏸ หยุด' : '▶ เล่นย้อนหลัง'}</button>${at !== null && isToday() ? html`<button type="button" class="btn sm" id="live">กลับมาดูสด</button>` : ''}</span></div>
        <input type="range" id="slider" min="0" max="${maxMin}" step="1" value="${at === null ? maxMin : at}" aria-label="เลื่อนเพื่อย้อนดูเวลา">
        <div class="ticks small muted"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>${isToday() ? 'ตอนนี้' : '24:00'}</span></div>
      </div>
      <div id="office" class="office">${office()}</div>
      <section class="card stack"><div class="row" style="justify-content:space-between"><h2>บันทึกออฟฟิศ</h2>
        <select id="tfilter" aria-label="กรองตามตัวละคร"><option value="">ทุกคน</option>${d.characters.map((c) => html`<option value="${c.role}" ${filter === c.role ? 'selected' : ''}>${c.name} · ${c.title}</option>`)}</select></div>
        <ul class="tlog" id="tlog">${logRows()}</ul></section>
      <dialog id="sheet" class="sheet"></dialog>`);
    wire();
  }

  function refreshParts() {
    $('#office').innerHTML = office().s;
    $('#tsum').innerHTML = summary().s;
    $('#tlog').innerHTML = logRows().s;
    $('#clockl').innerHTML = clockLabel().s;
    wireDynamic();
  }

  function wireDynamic() {
    for (const b of $$('.npc')) b.onclick = () => openSheet(b.dataset.role);
    const more = $('#more');
    if (more) more.onclick = () => { shown += 100; $('#tlog').innerHTML = logRows().s; wireDynamic(); };
  }

  function stopPlay() { clearInterval(playTimer); playTimer = null; const p = $('#play'); if (p) p.textContent = '▶ เล่นย้อนหลัง'; }

  function wire() {
    wireDynamic();
    $('#tdate').onchange = async (ev) => { stopPlay(); date = ev.target.value; at = null; shown = 25; await load(); if (!isToday()) at = DAY - 1; render(); };
    $('#tfilter').onchange = (ev) => { filter = ev.target.value; shown = 25; $('#tlog').innerHTML = logRows().s; wireDynamic(); };
    const slider = $('#slider');
    slider.oninput = () => {
      stopPlay();
      const v = Number(slider.value);
      at = isToday() && v >= Number(slider.max) ? null : v;
      refreshParts();
      const lv = $('#live'); if (lv && at === null) lv.remove();
    };
    slider.onchange = () => { if (at !== null && !$('#live') && isToday()) render(); };
    const live = $('#live');
    if (live) live.onclick = () => { stopPlay(); at = null; render(); };
    $('#play').onclick = () => {
      if (playTimer) return stopPlay();
      const end = Number(slider.max);
      at = at === null || at >= end ? 0 : at;
      $('#play').textContent = '⏸ หยุด';
      playTimer = setInterval(() => {
        at = Math.min(end, at + 6);
        slider.value = String(at);
        refreshParts();
        if (at >= end) { stopPlay(); if (isToday()) { at = null; render(); } }
      }, 60);
    };
  }

  function openSheet(role) {
    const c = d.characters.find((x) => x.role === role);
    const acts = actsOf(role);
    const cnt = (o) => acts.filter((a) => o.includes(a.outcome)).length;
    const avg = acts.length ? Math.round(acts.reduce((t, a) => t + (a.ms || 0), 0) / acts.length) : 0;
    const st = stateAt(c, at);
    const dlg = $('#sheet');
    dlg.innerHTML = html`<div class="sheet-in">
      <div class="sheet-head">${raw(avatar(role, 96))}
        <div class="stack" style="gap:6px"><h2 style="margin:0">${c.name}</h2><span class="muted">${c.title}</span>
          <span class="chip ${st.kind === 'busy' ? 'paid' : st.kind === 'paused' || st.kind === 'off' ? 'cancelled' : 'new'}">${{ busy: 'กำลังทำงาน', recent: 'เพิ่งทำงาน', idle: 'ว่าง', sleep: 'ว่าง', paused: 'ถูกพัก', off: 'ปิดอยู่' }[st.kind]}</span></div>
        <button type="button" class="btn ghost sm" data-close aria-label="ปิด" style="margin-left:auto">✕</button></div>
      <div class="tstats"><div><b>${acts.length}</b><span>งานวันนี้</span></div><div><b>${cnt(['ok'])}</b><span>เรียบร้อย</span></div>
        <div><b>${cnt(['held', 'blocked'])}</b><span>ส่งเจ้าของ/ไม่ให้ผ่าน</span></div><div class="${cnt(['error', 'failed']) ? 'bad' : ''}"><b>${cnt(['error', 'failed'])}</b><span>ล่ม</span></div></div>
      <p class="small muted">เวลาเฉลี่ยต่องาน ${acts.length ? secs(avg) : '-'}</p>
      ${c.paused ? html`<p class="alert small">⏸ ${nameOf('manager')}พักไว้เมื่อ ${hhmm(minOf(c.paused.at))}: ${c.paused.reason} — เปิดกลับได้ที่ <a href="#/settings">ตั้งค่า</a></p>` : ''}
      <div class="two-col"><div><h3>หน้าที่</h3><ul class="small">${c.does.map((x) => html`<li>${x}</li>`)}</ul></div>
        <div><h3>ทำไม่ได้ (กฎในโค้ด)</h3><ul class="small">${c.cannot.map((x) => html`<li>${x}</li>`)}</ul></div></div>
      <form id="rename" class="row" style="align-items:end"><label class="small">ชื่อตัวละคร <input type="text" name="n" maxlength="20" value="${c.name}" required></label>
        <button class="btn sm" type="submit">เปลี่ยนชื่อ</button>${c.name !== c.default_name ? html`<button class="btn ghost sm" type="button" id="resetname">ใช้ชื่อเดิม (${c.default_name})</button>` : ''}</form>
      <h3>สมุดงานของ${c.name}</h3>
      <ul class="tlog">${acts.slice(0, 80).map((a) => html`<li class="o-${OUT_CLASS[a.outcome] || ''}"><span class="t">${hhmm(minOf(a.at))}</span><span>${a.note || d.tasks[`${a.role}.${a.kind}`]}${a.ref ? html` · <code>${a.ref}</code>` : ''}<span class="small muted"> · ${d.outcomes[a.outcome]}${a.ms ? ` · ${secs(a.ms)}` : ''}</span></span></li>`)}
        ${acts.length ? '' : html`<li class="empty">วันนี้ยังไม่มีงาน</li>`}</ul></div>`.s;
    dlg.showModal();
    $('[data-close]', dlg).onclick = () => dlg.close();
    dlg.onclick = (ev) => { if (ev.target === dlg) dlg.close(); };
    const names = () => Object.fromEntries(d.characters.filter((x) => x.name !== x.default_name).map((x) => [x.role, x.name]));
    const save = async (value) => {
      const n = { ...names() };
      if (value && value !== c.default_name) n[role] = value; else delete n[role];
      await api('settings', { method: 'PUT', body: { agent_names: n } });
      await load();
      toast('เปลี่ยนชื่อแล้ว');
      dlg.close();
      render();
    };
    $('#rename', dlg).onsubmit = async (ev) => { ev.preventDefault(); try { await save(ev.target.n.value.trim()); } catch (e) { toast(e.message); } };
    const rs = $('#resetname', dlg);
    if (rs) rs.onclick = () => save('').catch((e) => toast(e.message));
  }

  await load();
  render();
  timer = setInterval(async () => {
    if (location.hash.split('?')[0] !== '#/team') { clearInterval(timer); clearInterval(playTimer); return; }
    if (document.hidden || at !== null || !isToday() || playTimer || ($('#sheet') && $('#sheet').open)) return;
    try { await load(); refreshParts(); } catch { /* keep the last view */ }
  }, 20000);
}

function addDays(ymd, n) { const x = new Date(ymd + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
