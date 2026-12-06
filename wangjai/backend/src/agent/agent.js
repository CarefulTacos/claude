// The LINE agent loop: hard rules in code, then Amazon Bedrock Converse with tool use.
import { loadSettings } from '../lib/settings.js';
import { notifyOwner } from '../lib/line.js';
import { requestUpfrontPayment } from '../lib/ops.js';
import { MAX_TURNS } from '../repo/contract.js';
import { isComplaint, openComplaint, TEXT } from '../lib/approvals.js';
import { createHash, randomUUID } from 'node:crypto';
import { TOOL_SPECS, guardedRunTool } from './tools.js';
import { reviewReply } from './review.js';
import { maskPii } from './team.js';
import { bkkToday } from '../../../web/src/shared/booking-rules.js';
import { markBusy, logActivity, conciergeOutcome } from '../lib/activity.js';
import { systemPrompt } from './prompt.js';
import {
  isEmergency, EMERGENCY_REPLY, isMedicalAdviceRequest, MEDICAL_REFUSAL, looksLikeMedicalAdvice,
  isAffirmative, LINE_CONSENT_VERSION, consentText,
} from './policy.js';

const MAX_STEPS = 8;
export const DEFAULT_MODEL = 'REPLACE_WITH_BEDROCK_INFERENCE_PROFILE_ID';
const FALLBACK = 'ขออภัยค่ะ ระบบตอบอัตโนมัติขัดข้องชั่วคราว เราแจ้งเจ้าของให้ติดต่อกลับแล้วค่ะ (ถ้าฉุกเฉินโทร 1669)';
export const REVIEW_HOLD_REPLY = 'ขออภัยค่ะ เรื่องนี้ขอให้เจ้าหน้าที่ตรวจสอบรายละเอียดก่อน เจ้าของจะติดต่อกลับโดยเร็วนะคะ (ถ้าฉุกเฉินโทร 1669)';
/** Short, stable reference for a LINE user in logs sent to the auditor (not the userId itself). */
export const userRef = (userId) => 'C' + createHash('sha256').update(String(userId)).digest('hex').slice(0, 8);

/**
 * The concierge "brain": runs the model + tools for one customer message and returns the reply text.
 * directBrain runs Bedrock Converse inside this Lambda. The AgentCore brain (agentcore/brain.js) runs
 * the same conversation on AgentCore Runtime with the tools behind AgentCore Gateway.
 */
export const directBrain = {
  name: 'direct',
  async run({ deps, t, base, messages }) {
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await deps.bedrock.converse({ ...base, messages });
      const out = res.output && res.output.message ? res.output.message : { role: 'assistant', content: [] };
      messages.push(out);
      if (res.stopReason === 'tool_use') {
        const results = [];
        for (const block of out.content) {
          if (!block.toolUse) continue;
          const r = await guardedRunTool(block.toolUse.name, block.toolUse.input, t);
          results.push({ toolResult: { toolUseId: block.toolUse.toolUseId, content: [{ json: r }], ...(r && r.ok === false ? { status: 'error' } : {}) } });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      return { reply: out.content.filter((c) => c.text).map((c) => c.text).join('\n').trim(), guardrail: res.stopReason === 'guardrail_intervened' };
    }
    return { reply: '' };
  },
};

async function remember(deps, userId, conv, userText, replyText) {
  conv.turns.push({ role: 'user', text: String(userText).slice(0, 2000) }, { role: 'assistant', text: String(replyText).slice(0, 2000) });
  conv.turns = conv.turns.slice(-MAX_TURNS);
  await deps.repo.saveConversation(userId, conv);
}

/**
 * Handle one text message from a LINE user. Returns { messages, path } where messages are LINE
 * message objects/strings to reply with and path says which rule produced them (for tests/logs).
 */
export async function handleText(deps, input) {
  const t0 = Date.now();
  const ref = userRef(input.userId);
  const busy = markBusy(deps.repo, 'concierge', 'chat', ref, t0);
  let r;
  try {
    r = await handleTextInner(deps, input);
    return r;
  } finally {
    await busy;
    const created = r && r.effects ? (r.effects.bookingsCreated || []).length : 0;
    const o = conciergeOutcome(r ? r.path : 'error', created);
    await logActivity(deps.repo, { role: 'concierge', kind: 'chat', outcome: o.outcome, ref, ms: Date.now() - t0, note: o.note });
  }
}

async function handleTextInner(deps, { userId, text, displayName = '' }) {
  const settings = await loadSettings(deps.repo, deps.brand);
  const conv = await deps.repo.getConversation(userId);
  conv.state ||= {};

  // (1) Emergency: fixed reply + owner push, the model is not called.
  if (isEmergency(text)) {
    await notifyOwner(deps, settings, `🚨 ข้อความอาจเป็นเหตุฉุกเฉินจากลูกค้าใน LINE\n"${String(text).slice(0, 300)}"\nบอทตอบให้โทร 1669 แล้ว กรุณาติดต่อกลับ\nuserId: ${userId}`);
    conv.state.handoff_at = new Date().toISOString();
    await remember(deps, userId, conv, text, EMERGENCY_REPLY);
    return { messages: [EMERGENCY_REPLY], path: 'emergency' };
  }
  // (5) Complaint handling: while the owner handles this customer the bot stays silent
  // (emergencies above still get the 1669 reply).
  const until = conv.state.owner_handling_until;
  if (until && Date.parse(until) > Date.now()) {
    conv.turns.push({ role: 'user', text: String(text).slice(0, 2000) });
    conv.turns = conv.turns.slice(-MAX_TURNS);
    await deps.repo.saveConversation(userId, conv);
    return { messages: [], path: 'owner_handling' };
  }
  if (isComplaint(text, settings)) {
    await openComplaint(deps, settings, conv, { userId, text, reason: 'ข้อความมีคำที่เข้าข่ายร้องเรียน/ไม่พอใจ' });
    await remember(deps, userId, conv, text, TEXT.COMPLAINT);
    return { messages: [TEXT.COMPLAINT], path: 'complaint' };
  }
  // (2) Medical advice: fixed refusal, the model is not called.
  if (isMedicalAdviceRequest(text)) {
    await remember(deps, userId, conv, text, MEDICAL_REFUSAL);
    return { messages: [MEDICAL_REFUSAL], path: 'medical_refusal' };
  }
  if (settings.bot_enabled === false) {
    const msg = 'ได้รับข้อความแล้วค่ะ เจ้าของจะตอบกลับโดยเร็ว (ถ้าฉุกเฉินโทร 1669)';
    await notifyOwner(deps, settings, `ข้อความใหม่ใน LINE (บอทปิดอยู่): ${String(text).slice(0, 300)}`);
    return { messages: [msg], path: 'bot_disabled' };
  }

  // (6) Consent: recorded by code when the user answers the consent text we showed.
  let userContent = String(text).slice(0, 2000);
  if (conv.state.consent_pending && isAffirmative(text)) {
    conv.state.consent = { version: LINE_CONSENT_VERSION, at: new Date().toISOString(), text: consentText(deps.brand) };
    conv.state.consent_pending = false;
    userContent += '\n[ระบบ: ผู้ใช้ให้ความยินยอมครบแล้ว ถามข้อมูลสุขภาพได้]';
  }

  const transcript = [...conv.turns.slice(-10), { role: 'user', text: userContent }];
  const t = {
    deps, settings, userId, displayName, userText: text, state: conv.state, transcript, turnId: randomUUID(),
    effects: { messages: [], paymentIds: [], bookingsCreated: [], consentText: null, holdText: null, complaint: null, toolLog: [], reviews: [] },
  };
  const messages = conv.turns.map((x) => ({ role: x.role, content: [{ text: x.text }] }));
  messages.push({ role: 'user', content: [{ text: userContent }] });
  const guardrailId = deps.env.BEDROCK_GUARDRAIL_ID;
  const base = {
    modelId: deps.env.BEDROCK_MODEL_ID || DEFAULT_MODEL,
    system: [{ text: systemPrompt(deps.brand, settings) }],
    toolConfig: { tools: TOOL_SPECS.map((toolSpec) => ({ toolSpec })) },
    inferenceConfig: { maxTokens: 1000, temperature: 0.2 },
    ...(guardrailId ? { guardrailConfig: { guardrailIdentifier: guardrailId, guardrailVersion: deps.env.BEDROCK_GUARDRAIL_VERSION || 'DRAFT', trace: 'disabled' } } : {}),
  };
  const brain = deps.brain || directBrain;

  let reply = '';
  let path = 'model';
  let review = null;
  try {
    let r = await brain.run({ deps, t, base, messages });
    reply = r.reply;
    if (r.guardrail) path = 'guardrail';
    if (!reply) reply = 'ขออภัยค่ะ ช่วยพิมพ์อีกครั้งได้ไหมคะ';
    // Reviewer checks the reply against what the tools returned. One rewrite is allowed.
    if (!t.effects.complaint) {
      review = await reviewReply(t, reply);
      if (review.verdict === 'revise') {
        messages.push({ role: 'assistant', content: [{ text: reply }] });
        messages.push({ role: 'user', content: [{ text: `[ระบบ: ผู้ตรวจขอให้แก้คำตอบก่อนส่ง เพราะ ${review.reasons.join(' / ') || 'มีจุดไม่ตรงกับข้อมูลจากระบบ'} ตอบลูกค้าใหม่ทั้งข้อความ ใช้เฉพาะข้อมูลจากเครื่องมือ]` }] });
        r = await brain.run({ deps, t, base, messages });
        reply = r.reply || reply;
        review = await reviewReply(t, reply);
        if (review.verdict === 'revise') review = { ...review, verdict: 'block' };
      }
      if (review.verdict === 'block') {
        await notifyOwner(deps, settings, `🛑 ผู้ตรวจ (AI) ไม่ให้ส่งคำตอบนี้ ลูกค้าได้ข้อความรอเจ้าหน้าที่แทน\nเหตุผล: ${review.reasons.join(' / ').slice(0, 300)}\nลูกค้าพิมพ์: ${String(text).slice(0, 200)}\nคำตอบที่ถูกหยุด: ${reply.slice(0, 300)}\nuserId: ${userId}`);
        conv.state.handoff_at = new Date().toISOString();
        reply = REVIEW_HOLD_REPLY;
        path = 'reply_blocked';
      } else if (review.verdict === 'pass' && !review.skipped && path === 'model') path = 'model_reviewed';
    }
  } catch (err) {
    console.error('agent error', err);
    await notifyOwner(deps, settings, `⚠️ บอท LINE ตอบไม่ได้ (${err.name || 'error'}) ลูกค้าพิมพ์: ${String(text).slice(0, 200)}\nuserId: ${userId}`);
    reply = FALLBACK;
    path = 'error';
  }
  await chatLog(deps, { userId, text, reply, path, t, review });

  // flag_complaint from the model: same fixed path as the keyword rule.
  if (t.effects.complaint) {
    await openComplaint(deps, settings, conv, { userId, text, reason: `บอทประเมินว่าเป็นข้อร้องเรียน: ${t.effects.complaint}` });
    await remember(deps, userId, conv, text, TEXT.COMPLAINT);
    return { messages: [TEXT.COMPLAINT], path: 'complaint', effects: t.effects };
  }

  // (2b) Output check: anything that reads like medical advice is replaced.
  if (looksLikeMedicalAdvice(reply)) { reply = MEDICAL_REFUSAL; path = 'medical_output_blocked'; }

  // When the reviewer stopped the reply, only the holding message goes out; the owner follows up.
  if (path === 'reply_blocked') {
    await remember(deps, userId, conv, text, reply);
    return { messages: [reply], path, effects: t.effects };
  }

  // A booking created this turn always gets its payment QR, even if the model forgot to ask.
  for (const id of t.effects.bookingsCreated) {
    const b = await deps.repo.getBooking(id);
    if (b && b.status === 'confirmed' && !t.effects.paymentIds.some(Boolean)) {
      try {
        const r = await requestUpfrontPayment(deps, b, settings);
        if (r.payment) { t.effects.paymentIds.push(r.payment.id); t.effects.messages.push(...r.messages); }
      } catch (err) { console.warn('auto payment request failed', err.message); }
    }
  }

  const out = [reply + (t.effects.holdText ? '\n\n' + t.effects.holdText : '') + (t.effects.consentText ? '\n\n' + t.effects.consentText : '')];
  out.push(...t.effects.messages);
  await remember(deps, userId, conv, text, out[0]);
  return { messages: out.slice(0, 5), path, effects: t.effects };
}

/** One line per LINE reply for the nightly auditor (PII masked, kept 35 days). Never blocks the reply. */
async function chatLog(deps, { userId, text, reply, path, t, review }) {
  if (!deps.repo.addChatLog) return;
  try {
    const now = deps.now ? deps.now() : Date.now();
    await deps.repo.addChatLog({
      date: bkkToday(now), at: new Date(now).toISOString(), ref: userRef(userId), path,
      user_text: maskPii(text).slice(0, 600), reply: maskPii(reply).slice(0, 900),
      tools: (t.effects.toolLog || []).map((x) => x.name), reviews: t.effects.reviews || [],
      reply_review: review && !review.skipped ? { verdict: review.verdict, reasons: review.reasons } : null,
      brain: (deps.brain || directBrain).name,
    });
  } catch (err) { console.warn('chat log failed', err.message); }
}

export function greeting(brand) {
  return `สวัสดีค่ะ ยินดีต้อนรับสู่ ${brand.brandTh} 🙏\nเราจัดผู้ช่วยไปรับคุณพ่อคุณแม่ที่บ้าน พาไปทำธุระ (หาหมอ ธนาคาร ราชการ ซื้อของ ทำบุญ ฯลฯ) อยู่ด้วยตลอด แล้วส่งกลับบ้าน ในกรุงเทพฯ\n\nพิมพ์บอกได้เลยค่ะ เช่น "อยากจองพาแม่ไปโรงพยาบาลวันศุกร์" หรือ "ราคาเท่าไหร่"\nตอบอัตโนมัติ 24 ชม. · เหตุฉุกเฉินโทร 1669`;
}
