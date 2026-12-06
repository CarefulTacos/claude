// Wangjai Assure (#/assure): today's check-in board, subscribers, incidents, home visits, leads, call settings.
// Owner-only. The medical info card is shown only on the subscriber page here.
const PLAN_NAME = { essential: 'Essential', premium: 'Premium', signature: 'Signature' };
const STATUS_CHIP = { pending_onboarding: 'new', active: 'paid', paused: 'confirmed', cancelled: 'cancelled' };
const STEP = {
  sent: 'ส่งเช็กอิน', remind: 'เตือน', call1: 'โทรครั้งที่ 1', call2: 'โทรครั้งที่ 2', contacts: 'แจ้งผู้ติดต่อฉุกเฉิน', dispatch_requested: 'ขอเจ้าของส่งผู้ช่วย',
  ok: 'ตอบว่าสบายดี', safe: 'ผู้ติดต่อยืนยันปลอดภัย', callback: 'ขอให้ติดต่อกลับ', owner_ok: 'เจ้าของยืนยันปลอดภัย', unreach: 'ผู้ติดต่อแจ้งว่าติดต่อไม่ได้',
  dispatched: 'ส่งผู้ช่วยแล้ว', owner_handled: 'เจ้าของดูแลเอง',
};
const LEAD = { new: 'ใหม่', contacted: 'ติดต่อแล้ว', converted: 'เป็นสมาชิกแล้ว', closed: 'ปิด' };
const baht = (n) => Number(n || 0).toLocaleString('th-TH');
const fmt = (iso) => { if (!iso) return ''; const b = new Date(Date.parse(iso) + 7 * 3600e3).toISOString(); return `${b.slice(8, 10)}/${b.slice(5, 7)} ${b.slice(11, 16)}`; };

/** Two-tap confirm on a button (no browser dialogs). */
function twoTap(btn, label, fn) {
  btn.onclick = async () => {
    if (btn.dataset.armed !== '1') { btn.dataset.armed = '1'; btn.dataset.orig = btn.textContent; btn.textContent = label; setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ''; btn.textContent = btn.dataset.orig; } }, 4000); return; }
    btn.disabled = true;
    try { await fn(); } finally { btn.disabled = false; }
  };
}

export async function assurePage(h) {
  const { html, api, mount, toast } = h;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const d = await api('assure');
  const s = d.settings;
  const subs = d.subscribers;
  const leadsOpen = d.leads.filter((l) => l.status === 'new').length;
  mount(html`
    <div class="page-head"><h1>วางใจ แอสชัวร์</h1><span class="row"><a class="small" href="/assure.html" target="_blank" rel="noopener">หน้าเว็บ Assure ↗</a><a class="btn sm" href="#/assure/new">+ เพิ่มสมาชิก</a></span></div>
    <p class="note small">เช็กอินทุกวันทาง LINE → ไม่ตอบ: เตือน → AI โทร → แจ้งผู้ติดต่อฉุกเฉิน → การ์ดขอให้คุณอนุมัติส่งผู้ช่วยไปที่บ้าน · <b>ไม่ใช่บริการฉุกเฉิน</b> (ฉุกเฉินโทร 1669) · ${s.agents_assure_enabled === false ? 'ตอนนี้ปิดอยู่' : 'เปิดอยู่'}</p>
    <section class="card stack"><h2>วันนี้ (${d.today})</h2>
      ${d.board.length ? html`<div class="table-wrap"><table class="asboard"><thead><tr><th>สมาชิก</th><th>แพ็กเกจ</th><th>รอบเช็กอิน</th><th>สถานะ</th><th></th></tr></thead><tbody>
        ${d.board.map((b) => html`<tr data-sub="${b.id}"><td><a href="#/assure/${b.id}">${b.name}</a><br><span class="small muted mono">${b.id}</span></td><td>${PLAN_NAME[b.plan] || b.plan}</td>
          <td>${b.slots.map((x) => html`<span class="slot" title="${x.state || ''}">${x.icon} ${x.time}</span>`)}</td>
          <td>${b.away ? html`🏖 ไม่อยู่บ้านถึง ${b.away_until}` : b.latest ? html`${b.latest.icon} ${b.latest.label}` : html`<span class="muted">–</span>`}</td>
          <td>${b.latest ? html`<button class="btn ghost sm" type="button" data-ok>ยืนยันว่าปลอดภัย</button>` : ''}</td></tr>`)}
      </tbody></table></div>
      <p class="small muted">✅ ตอบแล้ว · ⏳ รอคำตอบ · 📞 กำลังโทร · 🚨 แจ้งผู้ติดต่อ/รอส่งผู้ช่วย · 🏖 ไม่อยู่บ้าน</p>` : html`<p class="empty">ยังไม่มีสมาชิกที่เปิดใช้งาน</p>`}
    </section>
    <section class="card stack"><h2>สมาชิก (${subs.length})</h2>
      ${subs.length ? html`<div class="stack">${subs.map((x) => html`<div class="asitem" data-sub="${x.id}"><div class="row" style="justify-content:space-between">
          <a href="#/assure/${x.id}"><b>${(x.people || []).map((p) => p.nickname).join(' · ')}</b> <span class="mono small">${x.id}</span></a>
          <span class="chip ${STATUS_CHIP[x.status] || ''}">${d.statuses[x.status] || x.status}</span></div>
        <p class="small">${PLAN_NAME[x.plan] || x.plan} · ${x.billing === 'annual' ? 'รายปี' : 'รายเดือน'} ฿${baht(x.price && x.price.period)} · เช็กอิน ${(x.checkin_times || []).join(', ')} · ผู้ติดต่อ ${(x.contacts || []).length} ท่าน · LINE ผูกแล้ว ${(x.people || []).filter((p) => p.line_user_id).length}/${(x.people || []).length}</p>
        ${x.gaps.length && x.status === 'pending_onboarding' ? html`<p class="small" style="color:var(--marigold)">ยังขาด: ${x.gaps.join(', ')}</p>` : ''}</div>`)}</div>` : html`<p class="empty">ยังไม่มีสมาชิก กด "+ เพิ่มสมาชิก"</p>`}
    </section>
    <section class="card stack"><h2>ส่งผู้ช่วยไปที่บ้าน</h2>
      ${d.dispatches.length ? html`<ul class="tlog">${d.dispatches.map((x) => html`<li class="${x.status === 'done' ? '' : 'o-held'}" data-dsp="${x.id}"><span class="t">${fmt(x.created_at)}</span>
        <span><b>${x.id}</b> · <a href="#/assure/${x.sub_id}">${x.sub_id}</a> · ${x.fee ? `฿${baht(x.fee)}` : 'รวมในแพ็กเกจ'}${x.senior_required ? ' · ต้องเป็น Senior' : ''} · ${x.status === 'done' ? `เสร็จ ${fmt(x.done_at)}` : 'กำลังดำเนินการ'}</span>
        ${x.status !== 'done' ? html`<button class="btn ghost sm" type="button" data-done>เสร็จแล้ว</button>` : ''}</li>`)}</ul>` : html`<p class="empty small">ยังไม่มี</p>`}
    </section>
    <section class="card stack"><h2>ผู้สนใจจากหน้าเว็บ ${leadsOpen ? html`<span class="badge">${leadsOpen}</span>` : ''}</h2>
      ${d.leads.length ? html`<div class="stack">${d.leads.map((l) => html`<div class="asitem" data-lead="${l.id}"><div class="row" style="justify-content:space-between"><b>${l.name} · ${l.phone}</b>
          <select data-lstatus aria-label="สถานะผู้สนใจ">${Object.entries(LEAD).map(([k, v]) => html`<option value="${k}" ${l.status === k ? 'selected' : ''}>${v}</option>`)}</select></div>
        <p class="small">${l.plan ? PLAN_NAME[l.plan] : 'ยังไม่เลือกแพ็กเกจ'} · ${l.for_whom === 'family' ? 'สมัครให้ครอบครัว' : 'สมัครเอง'} · ${l.language === 'en' ? 'English' : 'ไทย'}${l.line_id ? ` · LINE ${l.line_id}` : ''}${l.email ? ` · ${l.email}` : ''} · ${fmt(l.created_at)}</p>
        ${l.note ? html`<p class="small muted">${l.note}</p>` : ''}</div>`)}</div>` : html`<p class="empty small">ยังไม่มี</p>`}
    </section>
    <section class="card stack"><h2>ตั้งค่า Assure และการโทร</h2>
      <form id="asset" class="stack">
        <label class="check"><input type="checkbox" name="agents_assure_enabled" ${s.agents_assure_enabled !== false ? 'checked' : ''}> เปิดบริการ Assure (ฟ้าใส ส่งเช็กอินและไล่ขั้นตอนเมื่อไม่มีคำตอบ)</label>
        <label>ผู้ให้บริการโทร <select name="assure_caller"><option value="none" ${s.assure_caller !== 'connect' ? 'selected' : ''}>ยังไม่โทรจริง (บันทึกอย่างเดียว)</option><option value="connect" ${s.assure_caller === 'connect' ? 'selected' : ''}>Amazon Connect</option></select></label>
        <div class="grid3">
          <label>Connect Instance ID <input name="connect_instance_id" value="${s.connect_instance_id || ''}" maxlength="36" class="mono"><span class="err" id="err-connect_instance_id"></span></label>
          <label>Contact flow ID <input name="connect_contact_flow_id" value="${s.connect_contact_flow_id || ''}" maxlength="36" class="mono"><span class="err" id="err-connect_contact_flow_id"></span></label>
          <label>เบอร์ต้นทาง (E.164) <input name="connect_source_phone" value="${s.connect_source_phone || ''}" maxlength="16" placeholder="+662…" class="mono"><span class="err" id="err-connect_source_phone"></span></label>
        </div>
        <p class="small muted">รหัสเหล่านี้ไม่ใช่ความลับ ดูวิธีตั้งค่าใน docs/DEPLOY-AWS.md หัวข้อ Assure · ถ้ายังไม่ตั้ง ระบบจะข้ามขั้นโทรแต่ยังแจ้งผู้ติดต่อและส่งการ์ดถึงคุณตามเวลา</p>
        <div><button class="btn sm" type="submit">บันทึกการตั้งค่า</button></div>
      </form>
    </section>`);

  for (const row of $$('.asboard [data-sub]')) {
    const b = $('[data-ok]', row);
    if (b) twoTap(b, 'แตะอีกครั้งเพื่อยืนยัน', async () => { await api(`assure/${row.dataset.sub}/ok`, { method: 'POST', body: {} }); toast('ปิดเรื่องแล้ว'); assurePage(h); });
  }
  for (const li of $$('[data-dsp]')) {
    const b = $('[data-done]', li);
    if (b) twoTap(b, 'แตะอีกครั้ง', async () => { await api(`assure-dispatch/${li.dataset.dsp}/done`, { method: 'POST', body: {} }); toast('บันทึกแล้ว'); assurePage(h); });
  }
  for (const box of $$('[data-lead]')) {
    $('[data-lstatus]', box).onchange = async (e) => { await api(`assure-leads/${box.dataset.lead}/status`, { method: 'POST', body: { status: e.target.value } }); toast('บันทึกแล้ว'); };
  }
  $('#asset').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    for (const x of $$('.err', f)) x.textContent = '';
    try {
      await api('settings', { method: 'PUT', body: {
        agents_assure_enabled: f.agents_assure_enabled.checked, assure_caller: f.assure_caller.value,
        connect_instance_id: f.connect_instance_id.value.trim(), connect_contact_flow_id: f.connect_contact_flow_id.value.trim(), connect_source_phone: f.connect_source_phone.value.trim(),
      } });
      toast('บันทึกแล้ว');
    } catch (err) {
      for (const [k, v] of Object.entries(err.errors || {})) { const el = $('#err-' + k, f); if (el) el.textContent = v; }
      toast(err.message);
    }
  };
}

export async function assureDetail(h, id) {
  const { html, api, mount, toast } = h;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const isNew = id === 'new';
  const [ov, one] = await Promise.all([api('assure'), isNew ? null : api('assure/' + id)]);
  const x = one ? one.subscriber : { plan: 'premium', billing: 'monthly', language: 'th', people: [], contacts: [], checkin_times: ['09:00'], keyholder: {}, consent: {} };
  const plans = ov.plans;
  const person = (p = {}, i) => html`<div class="grid2" data-person>
      <label>ชื่อเรียกผู้รับบริการ ${i + 1} <input name="nickname" value="${p.nickname || ''}" maxlength="50" ${i === 0 ? 'required' : ''}><span class="err" id="err-people.${i}.nickname"></span></label>
      <label>เบอร์โทร <input name="phone" type="tel" value="${p.phone || ''}" maxlength="20"><span class="err" id="err-people.${i}.phone"></span>${p.line_user_id ? html`<span class="hint">LINE ผูกแล้ว ✓</span>` : ''}</label></div>`;
  const contact = (c = {}, i) => html`<div class="grid3" data-contact>
      <label>ผู้ติดต่อฉุกเฉิน ${i + 1} <input name="name" value="${c.name || ''}" maxlength="60"><span class="err" id="err-contacts.${i}.name"></span></label>
      <label>ความสัมพันธ์ <input name="relation" value="${c.relation || ''}" maxlength="40"></label>
      <label>เบอร์โทร <input name="phone" type="tel" value="${c.phone || ''}" maxlength="20"><span class="err" id="err-contacts.${i}.phone"></span>${c.line_user_id ? html`<span class="hint">LINE ผูกแล้ว ✓</span>` : ''}</label></div>`;
  const k = x.keyholder || {};
  mount(html`
    <div class="page-head"><h1>${isNew ? 'เพิ่มสมาชิก Assure' : html`${(x.people || []).map((p) => p.nickname).join(' · ')} <span class="mono small">${x.id}</span>`}</h1><a class="small" href="#/assure">← กลับ</a></div>
    ${!isNew ? html`<section class="card stack"><div class="row" style="justify-content:space-between"><b>สถานะ: ${ov.statuses[x.status]}</b>
        <span class="row">
          ${x.status !== 'active' && x.status !== 'cancelled' ? html`<button class="btn sm" type="button" id="act">เริ่มบริการ (ยืนยันว่าตั้งค่าเสร็จ)</button>` : ''}
          ${x.status === 'active' ? html`<button class="btn ghost sm" type="button" id="pause">พักบริการ</button>` : ''}
          ${x.status !== 'cancelled' ? html`<button class="btn ghost sm" type="button" id="cancel">ยกเลิกสมาชิก</button>` : ''}</span></div>
      ${one.subscriber.gaps.length ? html`<p class="small" style="color:var(--marigold)">ก่อนเริ่มบริการ ยังขาด: ${one.subscriber.gaps.join(', ')}</p>` : ''}
      <div class="row"><label class="small">ไม่อยู่บ้านถึงวันที่ <input type="date" id="away" value="${x.away_until || ''}" min="${ov.today}"></label><button class="btn ghost sm" type="button" id="awaysave">บันทึก</button>
        <button class="btn ghost sm" type="button" id="codes">ออกรหัสผูก LINE</button></div>
      <div id="codesout"></div>
      ${x.status === 'cancelled' ? html`<p class="small muted">ยกเลิกแล้ว: ข้อมูลจะถูกลบอัตโนมัติ 30 วันหลังยกเลิก${x.dispute_hold ? ' (ยกเว้น: ติดข้อโต้แย้ง เก็บไว้ก่อน)' : ''}</p>` : ''}
    </section>` : ''}
    <form id="asform" class="card stack" novalidate>
      <div class="grid3">
        <label>แพ็กเกจ <select name="plan">${plans.map((p) => html`<option value="${p.key}" ${x.plan === p.key ? 'selected' : ''}>${p.name} ฿${baht(p.monthly)}/เดือน</option>`)}</select><span class="err" id="err-plan"></span></label>
        <label>รอบบิล <select name="billing"><option value="monthly" ${x.billing !== 'annual' ? 'selected' : ''}>รายเดือน</option><option value="annual" ${x.billing === 'annual' ? 'selected' : ''}>รายปี (จ่าย 10 เดือน)</option></select></label>
        <label>ภาษาในข้อความ <select name="language"><option value="th" ${x.language !== 'en' ? 'selected' : ''}>ไทย</option><option value="en" ${x.language === 'en' ? 'selected' : ''}>English</option></select></label>
      </div>
      <fieldset><legend>ผู้รับบริการ</legend><span class="err" id="err-people"></span>${[0, 1].map((i) => person((x.people || [])[i], i))}<p class="small muted">ท่านที่ 2 เฉพาะแพ็กเกจ Signature (บ้านเดียวกัน)</p></fieldset>
      <label>เวลาเช็กอิน (07:00–20:00 คั่นด้วยจุลภาค) <input name="checkin_times" value="${(x.checkin_times || []).join(', ')}" class="mono"><span class="err" id="err-checkin_times"></span></label>
      <fieldset><legend>ผู้ติดต่อฉุกเฉิน</legend><span class="err" id="err-contacts"></span>${[0, 1, 2, 3].map((i) => contact((x.contacts || [])[i], i))}</fieldset>
      <fieldset><legend>สำหรับส่งผู้ช่วยไปที่บ้าน</legend>
        <label>ที่อยู่ <textarea name="address" rows="2" maxlength="300">${x.address || ''}</textarea></label>
        <div class="grid3"><label>ผู้ถือกุญแจ / นิติบุคคล <input name="kname" value="${k.name || ''}" maxlength="80"></label>
          <label>เบอร์ <input name="kphone" type="tel" value="${k.phone || ''}" maxlength="20"><span class="err" id="err-keyholder.phone"></span></label>
          <label>หมายเหตุ <input name="knote" value="${k.note || ''}" maxlength="300" placeholder="ตึก ชั้น รหัสประตูไม่ต้องใส่"></label></div>
        <p class="small muted">ผู้ช่วยจะไม่งัดเข้าบ้าน: ติดต่อนิติ/ผู้ถือกุญแจ และโทร 1669 / 191 เมื่อจำเป็น</p>
      </fieldset>
      <label>บัตรข้อมูลสุขภาพ (เห็นเฉพาะคุณ ไม่ส่งให้ AI ไม่ส่งใน LINE) <textarea name="medical_card" rows="3" maxlength="1500" placeholder="โรคประจำตัว ยาที่ใช้ แพ้ยา โรงพยาบาลประจำ">${x.medical_card || ''}</textarea></label>
      <label>บันทึกภายใน <textarea name="notes" rows="2" maxlength="500">${x.notes || ''}</textarea></label>
      <fieldset><legend>ความยินยอม</legend>
        <label class="check"><input type="checkbox" name="consent_subscriber" ${x.consent && x.consent.subscriber ? 'checked' : ''}> ผู้รับบริการยินยอมด้วยตัวเอง (ไม่ใช่แค่ครอบครัว) ให้ทักทาย โทร แจ้งผู้ติดต่อ และส่งผู้ช่วยไปที่บ้าน</label>
        <span class="err" id="err-consent_subscriber"></span>
        <label>วิธีที่ได้รับความยินยอม <select name="consent_method">${[['phone_recorded', 'โทรคุยและบันทึกไว้'], ['in_person', 'พบตัว'], ['self_form', 'กรอกฟอร์มเอง']].map(([v, t]) => html`<option value="${v}" ${(x.consent || {}).method === v ? 'selected' : ''}>${t}</option>`)}</select></label>
        ${x.consent && x.consent.at ? html`<p class="small muted">ยินยอมเมื่อ ${fmt(x.consent.at)} (ฉบับ ${x.consent.version})</p>` : ''}
        <label class="check"><input type="checkbox" name="dispute_hold" ${x.dispute_hold ? 'checked' : ''}> มีข้อโต้แย้ง: เก็บข้อมูลไว้แม้ยกเลิกแล้ว</label>
      </fieldset>
      <div class="row"><button class="btn" type="submit">${isNew ? 'เพิ่มสมาชิก' : 'บันทึก'}</button><span class="small muted">ค่าแรกเข้า ฿1,500 (Signature ไม่มี)</span></div>
    </form>
    ${!isNew ? html`<section class="card stack"><h2>ประวัติเช็กอินและเหตุการณ์</h2>
      ${one.timeline.length ? html`<div class="stack">${one.timeline.map((c) => html`<details class="asitem"><summary>${c.icon} ${c.date} รอบ ${c.slot} · ${c.label}${c.dispatch_id ? ` · ${c.dispatch_id}` : ''}</summary>
        <ul class="tlog" style="margin-top:6px">${c.timeline.map((t) => html`<li><span class="t">${fmt(t.at)}</span><span>${STEP[t.step] || t.step}${t.note ? html` <span class="small muted">· ${t.note}</span>` : ''}</span></li>`)}</ul></details>`)}</div>` : html`<p class="empty small">ยังไม่มี</p>`}
    </section>` : ''}`);

  const f = $('#asform');
  f.onsubmit = async (e) => {
    e.preventDefault();
    for (const el of $$('.err', f)) el.textContent = '';
    const rows = (sel, keys) => $$(sel, f).map((r) => Object.fromEntries(keys.map((kk) => [kk, $(`[name=${kk}]`, r).value.trim()]))).filter((o) => Object.values(o).some(Boolean));
    const body = {
      plan: f.plan.value, billing: f.billing.value, language: f.language.value,
      people: rows('[data-person]', ['nickname', 'phone']), contacts: rows('[data-contact]', ['name', 'relation', 'phone']),
      checkin_times: f.checkin_times.value, address: f.address.value, medical_card: f.medical_card.value, notes: f.notes.value,
      keyholder: { name: f.kname.value, phone: f.kphone.value, note: f.knote.value },
      consent_subscriber: f.consent_subscriber.checked, consent_method: f.consent_method.value, dispute_hold: f.dispute_hold.checked,
    };
    try {
      const r = await api(isNew ? 'assure' : 'assure/' + id, { method: isNew ? 'POST' : 'PATCH', body });
      toast('บันทึกแล้ว');
      if (isNew) location.hash = '#/assure/' + r.subscriber.id; else assureDetail(h, id);
    } catch (err) {
      for (const [kk, v] of Object.entries(err.errors || {})) { const el = document.getElementById('err-' + kk); if (el) el.textContent = v; }
      toast(err.message);
    }
  };
  if (isNew) return;
  const status = (st, label) => async () => { try { await api(`assure/${id}/status`, { method: 'POST', body: { status: st } }); toast(label); assureDetail(h, id); } catch (err) { toast(err.message); } };
  if ($('#act')) $('#act').onclick = status('active', 'เริ่มบริการแล้ว');
  if ($('#pause')) twoTap($('#pause'), 'แตะอีกครั้งเพื่อพัก', status('paused', 'พักแล้ว'));
  if ($('#cancel')) twoTap($('#cancel'), 'แตะอีกครั้งเพื่อยกเลิก', status('cancelled', 'ยกเลิกแล้ว'));
  $('#awaysave').onclick = async () => { try { await api(`assure/${id}/away`, { method: 'POST', body: { until: $('#away').value || null } }); toast('บันทึกแล้ว'); } catch (err) { toast(err.message); } };
  $('#codes').onclick = async () => {
    const r = await api(`assure/${id}/link-codes`, { method: 'POST', body: {} });
    $('#codesout').innerHTML = (r.codes.length
      ? html`<div class="note stack small"><p>ส่งรหัสให้แต่ละท่านพิมพ์ใน LINE {{LINE_ID}} (ใช้ได้ 14 วัน ครั้งเดียว)</p>${r.codes.map((c) => html`<p>${c.who === 'person' ? 'ผู้รับบริการ' : 'ผู้ติดต่อ'} ${c.name}: <code>${c.code}</code></p>`)}</div>`
      : html`<p class="small muted">ทุกท่านผูก LINE แล้ว</p>`).s;
  };
}
