// Activity log for the "AI team office" page: one short line per agent call, built by code (no AI text,
// no names, phones or health data, only reference codes such as WJ-0123, APP-…, or a customer ref C1a2b3c4).
// Kept 30 days, one partition per Bangkok day. A small "now" record per agent says whether it is busy.
import { bkkToday } from '../../../web/src/shared/booking-rules.js';

const TTL_DAYS = 30;
export const BUSY_STALE_MS = 3 * 60e3;

/** The cast. name/title are the defaults; the owner can rename in the office page (settings.agent_names). */
export const CHARACTERS = [
  { role: 'concierge', name: 'ใบเตย', title: 'พนักงานหน้าร้าน LINE', zone: 'front', flag: 'bot_enabled',
    does: ['คุยกับลูกค้าใน LINE ตลอด 24 ชม.', 'ตรวจคิว คิดราคา จอง เลื่อน ยกเลิก ส่ง QR'], cannot: ['ข้ามกฎราคา ส่วนลด การอนุมัติ หรือกฎฉุกเฉินในโค้ด', 'รับงานที่ต้องยกหรืออุ้มทั้งตัว'] },
  { role: 'reviewer', name: 'ภูมิ', title: 'ผู้ตรวจ (ด่านความปลอดภัย)', zone: 'front', flag: 'agents_reviewer_enabled',
    does: ['ตรวจก่อนจอง/ยกเลิก/ส่ง QR', 'ตรวจทุกคำตอบก่อนส่งลูกค้า', 'ให้คะแนนสถานการณ์จำลองของผู้ช่วยใหม่'], cannot: ['เขียนหรือแก้ข้อมูล (มีแต่สิทธิ์อ่าน)', 'ถูกผู้จัดการพัก (ถ้าล่ม ระบบปิดทางไว้ก่อน)'] },
  { role: 'owner_brief', name: 'ปราง', title: 'เลขาเจ้าของ', zone: 'owner', flag: 'agents_owner_brief_enabled',
    does: ['เขียนความเห็นสั้น ๆ ใต้การ์ดอนุมัติ: ความเสี่ยง ประวัติ สิ่งที่ควรถาม'], cannot: ['อนุมัติแทนเจ้าของ'] },
  { role: 'auditor', name: 'พี่หมอก', title: 'ผู้ตรวจย้อนหลัง (กะดึก)', zone: 'owner', flag: 'agents_audit_enabled',
    does: ['02:30 อ่านแชตเมื่อวาน (ปิดเบอร์/อีเมลแล้ว) หาจุดที่ตอบผิดหรือลืมถาม'], cannot: ['เห็นชื่อหรือ LINE ID ลูกค้า'] },
  { role: 'trainer', name: 'ครูแป้ง', title: 'ผู้ฝึกสอนผู้ช่วยใหม่', zone: 'staff', flag: null,
    does: ['เล่นบทญาติ/ผู้สูงอายุให้ฝึกคุย', 'ตอบคำถามจากคู่มือเท่านั้น'], cannot: ['ให้คะแนนเอง (ภูมิเป็นคนตรวจ)', 'ตอบนอกคู่มือ (ส่งให้เจ้าของ)'] },
  { role: 'coordinator', name: 'ต้นกล้า', title: 'ผู้ประสานงานหน้างาน', zone: 'staff', flag: 'agents_coordinator_enabled',
    does: ['เตือนเมื่อผู้ช่วยยังไม่ยืนยัน/ยังไม่เช็กอิน', 'เรียบเรียงบันทึกผู้ช่วยเป็นรายงานถึงครอบครัว'], cannot: ['ส่งรายงานที่ไม่ผ่านผู้ตรวจ', 'เติมข้อมูลที่ผู้ช่วยไม่ได้เขียน'] },
  { role: 'recruiter', name: 'มิว', title: 'ผู้คัดกรองผู้สมัคร', zone: 'staff', flag: 'agents_recruiter_enabled',
    does: ['อ่านคำตอบใบสมัคร ให้คะแนน 4 ด้าน และคำถามสัมภาษณ์'], cannot: ['เห็นชื่อ เบอร์ เขต', 'ตัดสินรับ/ไม่รับ'] },
  { role: 'bookkeeper', name: 'ส้มโอ', title: 'ผู้ช่วยบัญชี', zone: 'back', flag: 'agents_bookkeeper_enabled',
    does: ['อ่านสลิปใน LINE (ที่กรุงเทพฯ ไม่เก็บรูป)', 'วันจันทร์สรุปค่าผู้ช่วย'], cannot: ['เปลี่ยนสถานะเงิน (เจ้าของกดยืนยัน)', 'ใช้ตัวเลขที่โค้ดไม่ได้คำนวณ'] },
  { role: 'marketer', name: 'ป๊อป', title: 'ผู้ช่วยการตลาด', zone: 'back', flag: 'agents_marketer_enabled',
    does: ['วันพฤหัสร่างโพสต์ 3 แบบตามฤดูกาล'], cannot: ['โพสต์เอง', 'ใช้รีวิว ชื่อ หรือรูปลูกค้า'] },
  { role: 'analyst', name: 'ดาว', title: 'นักวิเคราะห์โอกาสตลาด', zone: 'back', flag: 'agents_analyst_enabled',
    does: ['วันพุธอ่านตัวเลขภาพรวม (ไม่มีชื่อ/เบอร์) เสนอโอกาส ความเสี่ยง และการทดลอง'], cannot: ['ใช้ตัวเลขที่ไม่มีในข้อมูล (โค้ดติดธง)', 'ทำอะไรเอง (เจ้าของกดส่งโจทย์ให้ป๊อปเอง)'] },
  { role: 'manager', name: 'คุณเมฆ', title: 'ผู้จัดการทีม', zone: 'manager', flag: 'agents_manager_enabled',
    does: ['เดินตรวจทีมทุกชั่วโมง', 'พักตัวที่ล่มเกินเกณฑ์ และแจ้งเจ้าของ', '07:10 สรุปเมื่อวาน'], cannot: ['พักภูมิ ใบเตย ครูแป้ง', 'อนุมัติ จ่ายเงิน จอง จ้างคน หรือแก้กฎ'] },
  { role: 'guardian', name: 'ฟ้าใส', title: 'ผู้ดูแลเช็กอิน Assure', zone: 'front', flag: 'agents_assure_enabled',
    does: ['ทักทายสมาชิก Assure ทาง LINE ตามเวลา', 'เตือน → โทร → แจ้งผู้ติดต่อฉุกเฉินเมื่อไม่มีคำตอบ', 'ขอเจ้าของส่งผู้ช่วยไปที่บ้าน'],
    cannot: ['ส่งผู้ช่วยเองโดยเจ้าของไม่อนุมัติ', 'อ่านบัตรข้อมูลสุขภาพ หรือส่งข้อมูลสุขภาพให้ AI', 'ทำหน้าที่แทนบริการฉุกเฉิน 1669'] },
];
export const ROLES = CHARACTERS.map((c) => c.role);

export const TASK_LABEL = {
  'concierge.chat': 'ตอบแชตลูกค้า',
  'reviewer.action': 'ตรวจก่อนทำรายการ', 'reviewer.reply': 'ตรวจคำตอบก่อนส่ง', 'reviewer.grade': 'ให้คะแนนสถานการณ์จำลอง', 'reviewer.check': 'ตรวจข้อความ',
  'owner_brief.brief': 'เขียนความเห็นบนการ์ดอนุมัติ', 'auditor.audit': 'อ่านแชตย้อนหลัง',
  'trainer.roleplay': 'ฝึกคุยกับผู้ช่วยใหม่', 'trainer.ask': 'ตอบคำถามผู้ช่วยใหม่',
  'coordinator.family_report': 'เรียบเรียงรายงานถึงครอบครัว', 'recruiter.screen': 'อ่านใบสมัคร',
  'bookkeeper.slip': 'อ่านสลิปโอนเงิน', 'bookkeeper.payroll': 'สรุปค่าผู้ช่วย', 'marketer.posts': 'ร่างโพสต์', 'analyst.report': 'วิเคราะห์โอกาสตลาด',
  'guardian.checkin': 'ส่งเช็กอิน Assure', 'guardian.remind': 'เตือนเช็กอิน', 'guardian.call': 'โทรหาสมาชิก', 'guardian.contacts': 'แจ้งผู้ติดต่อฉุกเฉิน',
  'guardian.dispatch': 'ขอส่งผู้ช่วยไปที่บ้าน', 'guardian.closed': 'ปิดเรื่องเช็กอิน', 'guardian.link': 'ผูก LINE สมาชิก', 'guardian.away': 'บันทึกไม่อยู่บ้าน',
  'guardian.companion': 'โทรคุยประจำสัปดาห์', 'guardian.summary': 'สรุปรายเดือนถึงครอบครัว',
  'manager.report': 'เขียนรายงานเช้า', 'manager.check': 'เดินตรวจทีม', 'manager.pause': 'พักสมาชิกที่ล่ม',
};
export const OUTCOME_LABEL = { ok: 'เรียบร้อย', held: 'ส่งให้เจ้าของดู', blocked: 'ไม่ให้ผ่าน', failed: 'ทำไม่สำเร็จ', error: 'ระบบล่ม' };

const REF_RE = /\b(?:APP-[A-Z0-9]{6,20}|[A-Z]{1,5}-\d{4}|C[0-9a-f]{8})\b/;
/** First reference code found in the input (booking code, application id, customer ref); never names. */
export function refOf(input) {
  try { const m = REF_RE.exec(typeof input === 'string' ? input : JSON.stringify(input ?? '')); return m ? m[0] : ''; } catch { return ''; }
}

const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Mark an agent busy (shown as "working" in the office). Never throws. */
export async function markBusy(repo, role, kind, ref = '', nowMs = Date.now()) {
  try {
    if (!repo || !repo.putRecord) return;
    await repo.putRecord('agentnow', role, { role, state: 'busy', kind, ref: clean(ref, 30), started_at: new Date(nowMs).toISOString() }, { ttlDays: TTL_DAYS });
  } catch (err) { console.warn('agent busy not recorded', role, err.message); }
}

/** One finished piece of work. Never throws. */
export async function logActivity(repo, { role, kind, outcome = 'ok', ref = '', ms = 0, note = '' }, nowMs = Date.now()) {
  try {
    if (!repo || !repo.putRecord) return;
    const at = new Date(nowMs).toISOString();
    const item = { role, kind, outcome: OUTCOME_LABEL[outcome] ? outcome : 'ok', ref: clean(ref, 30), ms: Math.max(0, Math.round(ms)), note: clean(note, 140), at };
    await repo.putRecord(`activity-${bkkToday(nowMs)}`, `${at}#${Math.random().toString(36).slice(2, 7)}`, item, { ttlDays: TTL_DAYS });
    await repo.putRecord('agentnow', role, { role, state: 'idle', kind, ref: item.ref, outcome: item.outcome, last_at: at }, { ttlDays: TTL_DAYS });
  } catch (err) { console.warn('activity not recorded', role, err.message); }
}

export async function listActivity(repo, date) {
  const rows = await repo.listRecords(`activity-${date}`);
  return rows.map(({ id, version, ...x }) => x).sort((a, b) => b.at.localeCompare(a.at));
}

/** Concierge turn path → outcome + short note (code-made). */
export function conciergeOutcome(path, created = 0) {
  const map = {
    emergency: ['held', 'ข้อความฉุกเฉิน: ตอบ 1669 และแจ้งเจ้าของ'], complaint: ['held', 'ข้อร้องเรียน: ส่งต่อเจ้าของ'],
    owner_handling: ['held', 'เจ้าของกำลังดูแลลูกค้ารายนี้ (เงียบไว้)'], medical_refusal: ['ok', 'ขอคำแนะนำการรักษา: ปฏิเสธสุภาพ'],
    bot_disabled: ['held', 'บอทปิดอยู่: ส่งต่อเจ้าของ'], reply_blocked: ['blocked', 'ผู้ตรวจไม่ให้ส่งคำตอบ เจ้าของตอบแทน'],
    medical_output_blocked: ['blocked', 'คำตอบคล้ายคำแนะนำการรักษา: เปลี่ยนเป็นข้อความปฏิเสธ'], guardrail: ['blocked', 'ตัวกรองความปลอดภัยหยุดคำตอบ'],
    error: ['error', 'ตอบไม่ได้ ส่งข้อความสำรองและแจ้งเจ้าของ'], model_reviewed: ['ok', 'ตอบแล้ว (ผ่านผู้ตรวจ)'], model: ['ok', 'ตอบแล้ว'],
  };
  const [outcome, note] = map[path] || ['ok', 'ตอบแล้ว'];
  return { outcome, note: created ? `${note} · สร้างนัดใหม่ ${created} นัด` : note };
}
