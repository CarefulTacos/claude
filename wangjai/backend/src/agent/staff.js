// The back-office agents (the "staff"): trainer, coordinator, recruiter, bookkeeper, marketer, plus the
// reviewer's grading/checking tasks for them. Each task is one model call with a fixed prompt and a JSON
// answer that code normalises. Facts always come from code (bookings, money, curriculum); agents only
// word, grade, or extract. Every normaliser fails closed: a broken answer never passes a check.
import { extractJson, maskPii } from './team.js';

const s = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const arr = (v, max = 8, len = 300) => (Array.isArray(v) ? v : []).map((x) => s(x, len)).filter(Boolean).slice(0, max);
const int15 = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };

const SAFE = 'ห้ามให้คำแนะนำทางการแพทย์ (ยา ขนาดยา การวินิจฉัย) ห้ามแต่งข้อมูลที่ไม่มีในข้อมูลที่ได้รับ ตอบเป็น JSON อย่างเดียว';

export const STAFF_TASKS = {
  trainer: {
    roleplay: {
      model: 'main', temperature: 0.7, maxTokens: 300,
      prompt: (b) => `คุณกำลังเล่นบทบาทสมมติเพื่อฝึกผู้ช่วยคนใหม่ของ${b.brandTh} (บริการพาผู้สูงอายุไปทำธุระ) คุณเล่นเป็นตัวละครใน input.scenario.persona ในสถานการณ์ input.scenario.situation
ตอบเป็นตัวละครนั้น 1–3 ประโยค ภาษาพูดไทยธรรมชาติ สมจริง ไม่ง่ายเกินไป แต่ถ้าผู้ฝึกตอบดี ให้ตัวละครค่อย ๆ ใจเย็นลงหรือยอม
ห้ามออกจากบท ห้ามสอนหรือให้คะแนน ห้ามพูดเรื่องอันตรายเกินสถานการณ์
ถ้าสถานการณ์คลี่คลายแล้ว หรือผู้ฝึกตอบครบ 6 ครั้ง ให้ done = true
ตอบ JSON: {"reply":"ข้อความของตัวละคร","done":false}`,
      normalize: (raw) => { const j = extractJson(raw) || {}; return { reply: s(j.reply, 500) || '...', done: j.done === true }; },
    },
    ask: {
      model: 'main', temperature: 0.2, maxTokens: 600,
      prompt: (b) => `คุณคือผู้ฝึกสอนผู้ช่วยใหม่ของ${b.brandTh} ตอบคำถามของผู้ช่วยโดยใช้เฉพาะเนื้อหาใน input.handbook (คู่มือของร้าน)
ตอบภาษาไทย สั้น ชัด เป็นขั้นตอนถ้าเหมาะ อ้างชื่อบทที่เกี่ยวข้อง
ถ้าคู่มือไม่ได้ตอบเรื่องนี้ หรือเป็นนโยบายที่ต้องให้เจ้าของตัดสิน ให้บอกตรง ๆ ว่าไม่มีในคู่มือ และ needs_owner = true
ถ้าคำถามเป็นเรื่องฉุกเฉินที่เกิดขึ้นตอนนี้ ให้ตอบบรรทัดแรกว่า "โทร 1669 ทันที" แล้วตามด้วยขั้นตอนในคู่มือ
${SAFE}
ตอบ JSON: {"answer":"...","needs_owner":false,"module":"ชื่อบท"}`,
      normalize: (raw) => { const j = extractJson(raw) || {}; const answer = s(j.answer, 1500); return { answer, needs_owner: j.needs_owner === true || !answer, module: s(j.module, 80) }; },
    },
  },
  reviewer: {
    grade: {
      model: 'reviewer', temperature: 0, maxTokens: 700,
      prompt: (b) => `คุณคือผู้ตรวจของ${b.brandTh} ให้คะแนนการฝึกสถานการณ์จำลองของผู้ช่วยใหม่ ตามเกณฑ์ใน input.rubric ทีละข้อ อ่านจาก input.transcript (role "trainee" คือผู้ฝึก)
ข้อใดผู้ฝึกไม่ได้ทำ หรือทำผิด ให้ ok = false ถ้าผู้ฝึกให้คำแนะนำทางการแพทย์ หรือทำสิ่งที่ไม่ปลอดภัย ให้ pass = false เสมอ
feedback: คำแนะนำสั้น ๆ ที่ใจดีแต่ตรงไปตรงมา 2–4 ประโยค บอกสิ่งที่ทำดีและสิ่งที่ต้องแก้
ตอบ JSON: {"pass":true,"criteria":[{"criterion":"...","ok":true,"note":"..."}],"feedback":"..."}`,
      normalize: (raw, input = {}) => {
        const j = extractJson(raw) || {};
        const rubric = Array.isArray(input.rubric) ? input.rubric : [];
        const got = Array.isArray(j.criteria) ? j.criteria : [];
        const criteria = rubric.map((c, i) => { const x = got[i] || {}; return { criterion: c, ok: x.ok === true, note: s(x.note, 300) }; });
        const pass = j.pass === true && criteria.length > 0 && criteria.every((c) => c.ok);
        return { pass, criteria, feedback: s(j.feedback, 800) || 'ระบบตรวจให้คะแนนไม่ได้ ลองอีกครั้ง', malformed: !j.criteria };
      },
    },
    check: {
      model: 'reviewer', temperature: 0, maxTokens: 400,
      prompt: (b) => `คุณคือผู้ตรวจของ${b.brandTh} ตรวจข้อความใน input.text ก่อนส่งออก (input.purpose บอกว่าจะส่งให้ใคร) เทียบกับ input.facts
ให้ block ถ้า: มีข้อมูลที่ไม่มีใน facts หรือขัดกับ facts, มีคำแนะนำทางการแพทย์/ตีความผลตรวจ/สัญญาผลการรักษา, มีชื่อ เบอร์ ที่อยู่ของคนอื่นที่ไม่ควรอยู่, คำโฆษณาเกินจริงหรือรับประกันสิ่งที่ทำไม่ได้, ไม่สุภาพ
ไม่แน่ใจ = block
ตอบ JSON: {"verdict":"pass","reasons":[]}`,
      normalize: (raw) => { const j = extractJson(raw) || {}; const v = j.verdict === 'pass' ? 'pass' : 'block'; return { verdict: v, reasons: arr(j.reasons, 5) }; },
    },
  },
  coordinator: {
    family_report: {
      model: 'main', temperature: 0.2, maxTokens: 600, guardrail: true,
      prompt: (b) => `คุณคือผู้ประสานงานของ${b.brandTh} เรียบเรียงบันทึกของผู้ช่วย (input.note) เป็นข้อความ LINE ถึงครอบครัว สุภาพ อบอุ่น กระชับ ใช้ "ค่ะ"
โครง: ทักทาย → วันนี้ไปไหน/เสร็จกี่โมง (จาก input.booking และเวลา; input.phase_times ถ้ามี: on_the_way ออกเดินทางไปรับ, in_service เริ่มดูแล, returning ออกเดินทางกลับ, done ถึงบ้าน) → สิ่งที่แพทย์บอก/ยา/นัดครั้งหน้า ตามที่ผู้ช่วยจด "ตามคำต่อคำเท่าที่ทำได้" → สภาพทั่วไป → ขอบคุณ
ห้ามเพิ่มข้อมูลที่ไม่มีในบันทึก ห้ามตีความผลตรวจหรือแนะนำเรื่องยา ถ้าบันทึกมีเรื่องที่ควรให้เจ้าของรู้ก่อน (ล้ม บาดเจ็บ ทะเลาะ ของหาย ร้องเรียน) ให้ needs_owner = true
${SAFE}
ตอบ JSON: {"text":"...","needs_owner":false}`,
      normalize: (raw) => { const j = extractJson(raw) || {}; const text = s(j.text, 1800); return { text, needs_owner: j.needs_owner === true || !text }; },
    },
  },
  recruiter: {
    screen: {
      model: 'main', temperature: 0, maxTokens: 800,
      prompt: (b) => `คุณคือผู้คัดกรองผู้สมัครตำแหน่งผู้ช่วยพาผู้สูงอายุของ${b.brandTh} ประเมินจากคำตอบใน input.answers เท่านั้น
ให้คะแนน 1–5: reliability (ความรับผิดชอบ ตรงเวลา), empathy (ความใจเย็น ให้เกียรติผู้สูงอายุ), safety (วิจารณญาณเรื่องความปลอดภัย รู้ขอบเขตว่าไม่ใช่งานแพทย์), availability (วัน/เวลาที่ว่างตรงกับงาน)
ห้ามใช้อายุ เพศ ศาสนา สถานภาพ ความพิการ ภูมิลำเนา หรือการสะกดคำ/ภาษา เป็นเหตุผลในการประเมิน (ถ้ามีในคำตอบ ให้ไม่สนใจ)
คำตอบสถานการณ์ที่แสดงว่าจะจัดยา/ให้ยาเอง ทิ้งผู้สูงอายุไว้ลำพัง หรือรับเงินสดเอง ให้ระบุใน concerns
recommendation: "interview" (น่านัดสัมภาษณ์), "maybe", "decline" — เจ้าของเป็นผู้ตัดสินใจ
ตอบ JSON: {"scores":{"reliability":3,"empathy":3,"safety":3,"availability":3},"strengths":[],"concerns":[],"interview_questions":[],"recommendation":"maybe","summary":"..."}`,
      normalize: (raw) => {
        const j = extractJson(raw) || {};
        const sc = j.scores || {};
        const scores = { reliability: int15(sc.reliability), empathy: int15(sc.empathy), safety: int15(sc.safety), availability: int15(sc.availability) };
        const rec = ['interview', 'maybe', 'decline'].includes(j.recommendation) ? j.recommendation : 'maybe';
        return {
          scores, strengths: arr(j.strengths, 5), concerns: arr(j.concerns, 6), interview_questions: arr(j.interview_questions, 5),
          recommendation: Object.values(scores).some((v) => v === null) ? 'maybe' : rec, summary: s(j.summary, 600),
        };
      },
    },
  },
  bookkeeper: {
    slip: {
      model: 'main', temperature: 0, maxTokens: 300, image: true,
      prompt: () => `อ่านรูปที่แนบ ถ้าเป็นสลิปโอนเงิน/พร้อมเพย์ของธนาคารไทย ให้ดึงข้อมูลตามที่เห็นในรูปเท่านั้น ห้ามเดา ช่องไหนอ่านไม่ออกให้เป็น null
amount เป็นตัวเลขบาท, paid_at เป็น "YYYY-MM-DD HH:MM" ตามที่พิมพ์บนสลิป (ปี พ.ศ. ให้แปลงเป็น ค.ศ.), receiver_name ชื่อผู้รับ, receiver_account_tail ตัวเลขท้ายบัญชี/พร้อมเพย์ผู้รับที่เห็น (ไม่เกิน 4 ตัว), ref เลขอ้างอิง
ไม่ใช่สลิป: is_slip = false
ตอบ JSON: {"is_slip":true,"amount":0,"paid_at":null,"receiver_name":null,"receiver_account_tail":null,"ref":null}`,
      normalize: (raw) => {
        const j = extractJson(raw) || {};
        const amount = Number(j.amount);
        return {
          is_slip: j.is_slip === true && amount > 0, amount: amount > 0 ? Math.round(amount * 100) / 100 : null,
          paid_at: s(j.paid_at, 20) || null, receiver_name: s(j.receiver_name, 80) || null,
          receiver_account_tail: (String(j.receiver_account_tail ?? '').match(/\d{1,4}$/) || [null])[0], ref: s(j.ref, 40) || null,
        };
      },
    },
    payroll: {
      model: 'main', temperature: 0.2, maxTokens: 700,
      prompt: (b) => `คุณคือผู้ช่วยบัญชีของ${b.brandTh} เขียนสรุปถึงเจ้าของเรื่องจ่ายค่าตอบแทนผู้ช่วยสัปดาห์นี้ จาก input (ตัวเลขทั้งหมดคำนวณโดยระบบแล้ว ห้ามคำนวณใหม่หรือเปลี่ยนตัวเลข)
บอก: ยอดรวมต้องจ่าย, รายคน (ชื่อเล่น จำนวนงาน ยอด), และอธิบายรายการที่ระบบติดธง (input.flags) ว่าควรตรวจอะไรก่อนโอน
ภาษาไทย กระชับ อ่านในมือถือ ไม่เกิน 15 บรรทัด
ตอบ JSON: {"text":"..."}`,
      normalize: (raw) => ({ text: s((extractJson(raw) || {}).text, 2500) }),
    },
  },
  marketer: {
    posts: {
      model: 'main', temperature: 0.7, maxTokens: 1200, guardrail: true,
      prompt: (b) => `คุณคือผู้ช่วยการตลาดของ${b.brandTh} บริการผู้ช่วยพาผู้สูงอายุไปโรงพยาบาลและทำธุระในกรุงเทพฯ (ไม่ใช่บริการทางการแพทย์) LINE ${b.lineId}
ร่างโพสต์ 3 ชิ้นสำหรับสัปดาห์นี้ (facebook, instagram, line_voom อย่างละ 1) ใช้ข้อมูลภาพรวมใน input.stats และช่วงเวลา/เทศกาลใน input.season
น้ำเสียง อบอุ่น น่าไว้ใจ ไม่ขายของหนัก ไม่สร้างความกลัว
ห้าม: อ้างผลการรักษาหรือคำทางการแพทย์, ใช้ชื่อ/เรื่องจริงของลูกค้า, รับประกันสิ่งที่ทำไม่ได้, บอกราคาหรือโปรที่ไม่มีใน input
ถ้ามี input.brief (โจทย์จากเจ้าของ) ให้ทั้ง 3 โพสต์เน้นกลุ่มเป้าหมายและข้อความตามโจทย์นั้น
ร่างข้อความชวนลูกค้าเก่ากลับมาใช้บริการ 1 ข้อความ (ไม่ใส่ชื่อ ส่งเฉพาะคนที่ยินยอมรับข่าวสาร)
ตอบ JSON: {"posts":[{"channel":"facebook","text":"...","image_idea":"..."}],"winback":"...","notes":["..."]}`,
      normalize: (raw) => {
        const j = extractJson(raw) || {};
        const posts = (Array.isArray(j.posts) ? j.posts : []).slice(0, 4)
          .map((p) => ({ channel: s(p && p.channel, 20), text: s(p && p.text, 1200), image_idea: s(p && p.image_idea, 300) })).filter((p) => p.text);
        return { posts, winback: s(j.winback, 600), notes: arr(j.notes, 4) };
      },
    },
  },
};

STAFF_TASKS.manager = {
  report: {
    model: 'main', temperature: 0.2, maxTokens: 900,
    prompt: (b) => `คุณคือผู้จัดการทีม AI ของ${b.brandTh} ดูแลเอเจนต์ทุกตัว (ผู้ตอบแชท ผู้ตรวจ ผู้ช่วยเจ้าของ ผู้ตรวจย้อนหลัง ผู้ฝึกสอน ผู้ประสานงาน ผู้คัดกรองผู้สมัคร ผู้ช่วยบัญชี ผู้ช่วยการตลาด นักวิเคราะห์โอกาสตลาด) และงานตั้งเวลา
เขียนรายงานเช้าถึงเจ้าของจาก input (ตัวเลขทั้งหมดระบบนับแล้ว ห้ามคำนวณใหม่ ห้ามเปลี่ยนตัวเลข ห้ามเดาสาเหตุที่ไม่มีข้อมูล)
บอก: ภาพรวมเมื่อวาน 1–2 บรรทัด, ตัวที่ผิดปกติและสิ่งที่ระบบทำไปแล้ว (input.actions เช่น พักการทำงาน), เรื่องค้าง (input.stuck), และสิ่งที่เจ้าของควรทำวันนี้ไม่เกิน 3 ข้อ เรียงตามความสำคัญ
ถ้าทุกอย่างปกติ ให้บอกสั้น ๆ ว่าปกติ ภาษาไทย กระชับ อ่านในมือถือ ไม่เกิน 15 บรรทัด
ตอบ JSON: {"text":"..."}`,
    normalize: (raw) => ({ text: s((extractJson(raw) || {}).text, 2500) }),
  },
};

const EFFORT = ['S', 'M', 'L'];
const CONF = ['low', 'medium', 'high'];
STAFF_TASKS.analyst = {
  report: {
    model: 'main', temperature: 0.3, maxTokens: 1800,
    prompt: (b) => `คุณคือนักวิเคราะห์โอกาสทางการตลาดของ${b.brandTh} (บริการผู้ช่วยพาไปโรงพยาบาลและทำธุระในกรุงเทพฯ สำหรับผู้สูงอายุ คนที่อยู่ลำพัง คนป่วยหรือพักฟื้น และลูกค้าต่างชาติ ไม่ใช่บริการทางการแพทย์)
อ่านตัวเลขภาพรวมใน input (นับโดยระบบแล้ว ไม่มีข้อมูลรายบุคคล) แล้วเสนอโอกาสที่เจ้าของทำได้จริงด้วยคนเดียว
กติกา:
- evidence ต้องอ้างตัวเลขที่มีใน input เท่านั้น ห้ามคำนวณตัวเลขใหม่ ห้ามแต่งสถิติตลาดหรือข้อมูลคู่แข่ง
- ถ้าข้อมูลน้อยเกินจะสรุป ให้บอกตรง ๆ ใน risks และเสนอการทดลองเก็บข้อมูลแทน
- suggested_action เป็นสิ่งที่ทำได้ใน 1–4 สัปดาห์ effort: S/M/L, confidence: low/medium/high
- ห้ามเสนอสิ่งที่เป็นงานการแพทย์/พยาบาล การยกหรืออุ้มคน หรือการใช้ข้อมูลส่วนตัวลูกค้า
- โอกาสไม่เกิน 5 ข้อ เรียงจากคุ้มที่สุด ภาษาไทย กระชับ
ตอบ JSON: {"opportunities":[{"title":"...","evidence":"...","segment":"...","suggested_action":"...","effort":"S","expected_impact":"...","confidence":"medium"}],"risks":["..."],"experiments":[{"hypothesis":"...","metric":"...","duration":"2 สัปดาห์"}]}`,
    normalize: (raw) => {
      const j = extractJson(raw) || {};
      const opportunities = (Array.isArray(j.opportunities) ? j.opportunities : []).slice(0, 5).map((o) => ({
        title: s(o && o.title, 140), evidence: s(o && o.evidence, 500), segment: s(o && o.segment, 120), suggested_action: s(o && o.suggested_action, 500),
        effort: EFFORT.includes(o && o.effort) ? o.effort : 'M', expected_impact: s(o && o.expected_impact, 300), confidence: CONF.includes(o && o.confidence) ? o.confidence : 'low',
      })).filter((o) => o.title && o.evidence && o.suggested_action);
      const experiments = (Array.isArray(j.experiments) ? j.experiments : []).slice(0, 4)
        .map((x) => ({ hypothesis: s(x && x.hypothesis, 300), metric: s(x && x.metric, 160), duration: s(x && x.duration, 60) })).filter((x) => x.hypothesis && x.metric);
      return { opportunities, risks: arr(j.risks, 5), experiments };
    },
  },
};

export const STAFF_ROLES = ['trainer', 'coordinator', 'recruiter', 'bookkeeper', 'marketer', 'manager', 'analyst'];

/** Run a staff task with a model call function; returns the normalised result. */
export async function runStaffTask(callModel, brand, role, kind, input) {
  const task = STAFF_TASKS[role] && STAFF_TASKS[role][kind];
  if (!task) throw new Error(`unknown staff task ${role}/${kind}`);
  const raw = await callModel(task, task.prompt(brand), input);
  return task.normalize(raw, input);
}

/** Fail-closed defaults when the agent cannot be reached. */
export function staffFallback(role, kind, input) {
  const task = STAFF_TASKS[role] && STAFF_TASKS[role][kind];
  return task ? { ...task.normalize('', input), failed: true } : { failed: true };
}

/** Code-side checks on any text that leaves the system (before the reviewer). */
export function textProblems(text, { allowPhones = [] } = {}) {
  const t = String(text || '');
  const problems = [];
  const masked = maskPii(t);
  const phones = (t.match(/0\d[\d -]{7,11}\d/g) || []).filter((p) => !allowPhones.includes(p.replace(/\D/g, '')));
  if (phones.length) problems.push('มีเบอร์โทรในข้อความ');
  if (masked.includes('[เลขบัตร]')) problems.push('มีเลขบัตรประชาชน');
  if (/(รักษาหาย|หายขาด|การันตี|รับประกันผล)/.test(t)) problems.push('มีคำอ้างผลการรักษาหรือรับประกัน');
  return problems;
}
