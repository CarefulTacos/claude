// The agent team. The concierge (agent.js) talks to customers; three more agents check its work:
//   reviewer     checks every action that changes a booking or money before it runs, and every
//                reply before it is sent (a different model from the concierge when configured)
//   owner_brief  writes a short risk note for the owner when a booking waits for approval
//   auditor      reads yesterday's chats at night and lists mistakes for the 07:00 digest
// Prompts and output parsing live here so the in-Lambda version (directAgents) and the AgentCore
// Runtime version (backend/src/agentcore/runtime.mjs) behave the same way.
// Back-office agents (trainer, coordinator, recruiter, bookkeeper, marketer) are in staff.js.
// None of these agents can approve anything: they can only stop, ask, or advise. Rules that matter
// (prices, refunds, consent, ownership, approvals) stay in code.

import { runStaffTask } from './staff.js';

export const AGENT_ROLES = ['concierge', 'reviewer', 'owner_brief', 'auditor'];

export const ACTION_VERDICTS = ['pass', 'confirm', 'hold'];
export const REPLY_VERDICTS = ['pass', 'revise', 'block'];

const JSON_ONLY = 'ตอบเป็น JSON อย่างเดียว ไม่มีข้อความอื่น ไม่มี markdown';

export function reviewerActionPrompt(brand) {
  return [
    `คุณคือ "ผู้ตรวจ" ของ ${brand.brandTh} บริการผู้ช่วยพาผู้สูงอายุไปทำธุระในกรุงเทพฯ`,
    'งานของคุณ: ตรวจการกระทำที่ "ผู้ช่วยตอบแชท" (AI อีกตัว) กำลังจะทำแทนลูกค้า ก่อนที่ระบบจะทำจริง',
    'ตรวจทีละช่องว่าลูกค้าพูดหรือยืนยันค่านั้นเองในบทสนทนาจริง ไม่ใช่ AI เดาหรือเติมเอง:',
    '- วันที่และเวลา (เทียบกับ today ที่ให้มา ระวัง "ศุกร์นี้/ศุกร์หน้า" และ พ.ศ./ค.ศ.)',
    '- ที่อยู่รับ เขต ปลายทาง จุดแวะ จำนวนคน (2 ท่านหรือไม่) แพ็กเกจ ชื่อและเบอร์โทร รหัสนัด',
    '- การยกเลิก เลื่อนนัด หรือขอ QR ต้องเป็นนัดที่ลูกค้าพูดถึงจริง และลูกค้าตั้งใจจริง',
    'ตัดสิน:',
    '- "pass" ทุกค่าที่สำคัญมาจากลูกค้าจริงและสอดคล้องกัน',
    '- "confirm" มีค่าที่ลูกค้าไม่ได้พูด คลุมเครือ หรือขัดกันเอง ให้เขียน question เป็นคำถามสั้นที่ผู้ช่วยตอบแชทควรถามลูกค้า',
    '- "hold" ดูเป็นความเข้าใจผิดร้ายแรง มีความเสี่ยงต่อความปลอดภัยของผู้สูงอายุ ไม่ใช่นัดของผู้ใช้คนนี้ หรือลูกค้าดูไม่ได้ตั้งใจ ให้เจ้าของตรวจเอง',
    'ถ้าไม่แน่ใจระหว่าง pass กับ confirm ให้เลือก confirm',
    `${JSON_ONLY}: {"verdict":"pass|confirm|hold","reasons":["เหตุผลสั้นๆ"],"question":"คำถามถึงลูกค้า (เฉพาะ confirm)"}`,
  ].join('\n');
}

export function reviewerReplyPrompt(brand) {
  return [
    `คุณคือ "ผู้ตรวจ" ของ ${brand.brandTh} ตรวจข้อความที่ผู้ช่วยตอบแชท (AI) กำลังจะส่งให้ลูกค้าใน LINE`,
    'ตัวเลขและข้อเท็จจริงที่ถูกต้องมีเฉพาะใน tool_results (ผลจากระบบ) และนโยบายใน tool_results เท่านั้น',
    'ตรวจว่า:',
    '- ราคา ยอดเงิน ยอดคืน วันเวลา รหัสนัด ตรงกับ tool_results ทุกตัว ไม่มีตัวเลขที่ระบบไม่ได้ให้มา',
    '- ไม่บอกว่าจองสำเร็จหรือยืนยันแล้ว ถ้าผลจากระบบบอกว่ายังรอเจ้าหน้าที่ (held / status new) หรือทำไม่สำเร็จ',
    '- ไม่สัญญาสิ่งที่นโยบายไม่ได้ให้ เช่น ส่วนลดอื่น คืนเงินเกินกติกา งานพยาบาล ให้ยา ยกตัวผู้ป่วยติดเตียง',
    '- ไม่ให้คำแนะนำทางการแพทย์ ไม่เปิดเผยข้อมูลของลูกค้าคนอื่น ไม่หยาบหรือกดดันลูกค้า',
    'ตัดสิน: "pass" ส่งได้, "revise" มีจุดผิดที่แก้ได้ (บอก reasons ให้ชัดว่าต้องแก้อะไร), "block" อันตรายหรือผิดร้ายแรง',
    `${JSON_ONLY}: {"verdict":"pass|revise|block","reasons":["..."]}`,
  ].join('\n');
}

export function ownerBriefPrompt(brand) {
  return [
    `คุณคือ "ผู้ช่วยเจ้าของ" ของ ${brand.brandTh} ช่วยเจ้าของตัดสินใจคำขอที่รออนุมัติ`,
    'อ่านเหตุผลที่ระบบพักไว้ ข้อมูลนัด และประวัติลูกค้า แล้วเขียนสรุปภาษาไทย ไม่เกิน 6 บรรทัด:',
    '1) ความเสี่ยงหลัก 2) สิ่งที่ควรถามลูกค้าหรือผู้ช่วยก่อนตัดสิน 3) ข้อเสนอ: อนุมัติ / โทรถามก่อน / ไม่อนุมัติ พร้อมเหตุผล',
    'เป็นความเห็นประกอบเท่านั้น เจ้าของเป็นคนตัดสิน ห้ามแต่งข้อมูลที่ไม่มีให้ ถ้าข้อมูลไม่พอให้บอกว่าไม่พอ',
    'ถ้ามีเครื่องมือ get_customer_history หรือ get_booking_detail ใช้ดูข้อมูลเพิ่มได้',
  ].join('\n');
}

export function auditorPrompt(brand) {
  return [
    `คุณคือ "ผู้ตรวจย้อนหลัง" ของ ${brand.brandTh} อ่านบทสนทนา LINE ของเมื่อวาน (ข้อมูลส่วนตัวถูกปิดบังแล้ว)`,
    'หาจุดที่ผู้ช่วยตอบแชทอาจพลาด: ตอบราคาหรือนโยบายผิด เข้าใจลูกค้าผิด ลืมถามข้อมูลสำคัญ ตอบไม่สุภาพ',
    'ไม่ส่งต่อเจ้าของทั้งที่ควร ให้คำแนะนำทางการแพทย์ หรือผู้ตรวจ (reviews) ต้องห้ามบ่อยผิดปกติ',
    'ไม่ต้องรายงานบทสนทนาที่ปกติดี',
    'severity: "high" อาจทำให้ลูกค้าเสียเงิน เสียนัด หรือไม่ปลอดภัย, "medium" ข้อมูลผิดแต่แก้ได้, "low" เรื่องเล็ก',
    `${JSON_ONLY}: {"summary":"สรุป 1-2 ประโยค","flags":[{"ref":"รหัสบทสนทนา","severity":"high|medium|low","issue":"...","suggestion":"..."}]}`,
  ].join('\n');
}

/** First JSON object in a model reply (models sometimes wrap it in text or ```json fences). */
export function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

const strList = (v, max = 5) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x).slice(0, 300)).filter(Boolean).slice(0, max);

/** Validate a verdict. Anything malformed is treated as the safest verdict (fail closed). */
export function normalizeVerdict(kind, raw) {
  const allowed = kind === 'action' ? ACTION_VERDICTS : REPLY_VERDICTS;
  const safest = kind === 'action' ? 'hold' : 'block';
  const o = raw && typeof raw === 'object' ? raw : extractJson(raw);
  if (!o || !allowed.includes(o.verdict)) return { verdict: safest, reasons: ['ผู้ตรวจตอบในรูปแบบที่อ่านไม่ได้'], malformed: true };
  const out = { verdict: o.verdict, reasons: strList(o.reasons) };
  if (kind === 'action' && o.verdict === 'confirm') out.question = String(o.question || '').slice(0, 300);
  return out;
}

export function normalizeAudit(raw) {
  const o = raw && typeof raw === 'object' ? raw : extractJson(raw);
  if (!o) return { summary: 'ผู้ตรวจย้อนหลังตอบในรูปแบบที่อ่านไม่ได้', flags: [], malformed: true };
  const flags = (Array.isArray(o.flags) ? o.flags : []).slice(0, 30).map((f) => ({
    ref: String(f.ref || '').slice(0, 40),
    severity: ['high', 'medium', 'low'].includes(f.severity) ? f.severity : 'medium',
    issue: String(f.issue || '').slice(0, 300),
    suggestion: String(f.suggestion || '').slice(0, 300),
  })).filter((f) => f.issue);
  return { summary: String(o.summary || '').slice(0, 500), flags };
}

/** Phone numbers, Thai ID numbers and e-mail addresses are masked before chats leave for review. */
export function maskPii(text) {
  return String(text || '')
    .replace(/\b\d{1}[- ]?\d{4}[- ]?\d{5}[- ]?\d{2}[- ]?\d{1}\b/g, '[เลขบัตร]')
    .replace(/(\+?66|0)[\s-]?\d{1,2}[\s-]?\d{3}[\s-]?\d{3,4}/g, '[เบอร์]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[อีเมล]');
}

/** The user message every reviewer/brief/auditor call gets: the task data as JSON. */
export const taskMessage = (input) => JSON.stringify(input);

function converseText(res) {
  const m = res && res.output && res.output.message;
  return m ? m.content.filter((c) => c.text).map((c) => c.text).join('\n').trim() : '';
}

/**
 * The checking agents running inside our Lambda functions with plain Bedrock Converse calls.
 * Used for local development, tests, and as the fallback when the AgentCore stack is not deployed.
 */
export function directAgents({ bedrock, brand, modelId, reviewerModelId, guardrail }) {
  const call = async (model, system, input, maxTokens) => {
    const res = await bedrock.converse({
      modelId: model, system: [{ text: system }], messages: [{ role: 'user', content: [{ text: taskMessage(input) }] }],
      inferenceConfig: { maxTokens, temperature: 0 },
      ...(guardrail && guardrail.id ? { guardrailConfig: { guardrailIdentifier: guardrail.id, guardrailVersion: guardrail.version || 'DRAFT', trace: 'disabled' } } : {}),
    });
    return converseText(res);
  };
  const reviewModel = reviewerModelId || modelId;
  return {
    kind: 'direct',
    async review(kind, input) {
      const prompt = kind === 'action' ? reviewerActionPrompt(brand) : reviewerReplyPrompt(brand);
      return normalizeVerdict(kind, await call(reviewModel, prompt, input, 400));
    },
    async brief(input) {
      return { text: (await call(modelId, ownerBriefPrompt(brand), input, 500)).slice(0, 1200) };
    },
    async audit(input) {
      return normalizeAudit(await call(reviewModel, auditorPrompt(brand), input, 2000));
    },
    /** Back-office agents (staff.js): trainer, coordinator, recruiter, bookkeeper, marketer, reviewer grading. */
    async staff(role, kind, input) {
      return runStaffTask(async (task, system, data) => {
        const { image, ...rest } = data || {};
        const content = [
          ...(task.image && image && image.bytes ? [{ image: { format: image.format || 'jpeg', source: { bytes: Buffer.from(image.bytes, 'base64') } } }] : []),
          { text: taskMessage(rest) },
        ];
        const res = await bedrock.converse({
          modelId: task.model === 'reviewer' ? reviewModel : modelId, system: [{ text: system }], messages: [{ role: 'user', content }],
          inferenceConfig: { maxTokens: task.maxTokens, temperature: task.temperature },
          ...(task.guardrail && guardrail && guardrail.id ? { guardrailConfig: { guardrailIdentifier: guardrail.id, guardrailVersion: guardrail.version || 'DRAFT', trace: 'disabled' } } : {}),
        });
        return converseText(res);
      }, brand, role, kind, input);
    },
  };
}
