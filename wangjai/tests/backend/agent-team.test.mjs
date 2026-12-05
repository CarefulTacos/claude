// Agent team: reviewer checkpoints (actions + replies, fail closed), owner brief, nightly auditor,
// AgentCore pieces (gateway tools, concierge brain, MCP client) and the Amazon Quick export.
// Models are scripted: these tests check what the code does with each verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleText, REVIEW_HOLD_REPLY, userRef, directBrain } from '../../backend/src/agent/agent.js';
import { say, useTool, scriptedBedrock } from '../../backend/src/agent/bedrock.js';
import { requestApproval } from '../../backend/src/lib/approvals.js';
import { loadSettings, saveSettings } from '../../backend/src/lib/settings.js';
import { runJob } from '../../backend/src/scheduler/jobs.js';
import { analyticsRows, conversationsForAudit } from '../../backend/src/scheduler/agent-jobs.js';
import { extractJson, normalizeVerdict, normalizeAudit, maskPii, directAgents } from '../../backend/src/agent/team.js';
import { needsReview } from '../../backend/src/agent/review.js';
import { handleGatewayTool, gatewaySchema, splitToolName, GATEWAY_TARGETS } from '../../backend/src/agentcore/gateway-tools.js';
import { agentCoreBrain, plainMessages } from '../../backend/src/agentcore/brain.js';
import { gatewayClient, parseRuntimeBody, runtimeSessionId, agentCoreAgents } from '../../backend/src/agentcore/client.js';
import { bkkToday, addDays } from '../../web/src/shared/booking-rules.js';
import { makeDeps, ME, OWNER, pushesTo, textOf, rowFor, giveConsent, seedRepeat, addAssistant } from './helpers/deps.mjs';

const D = addDays(bkkToday(), 5);
const bookingArgs = (over = {}) => ({
  booker_name: 'สมชาย ใจดี', booker_phone: '081-234-5678', relationship: 'ลูก', elder_name: 'แม่สมศรี', elder_age: 78,
  mobility: 'ไม้เท้า', communication: 'ปกติ', health_notes: 'ความดันสูง', emergency_phone: '0899999999',
  date: D, start_time: '09:00', pickup_address: '12 ซอยสุขุมวิท 50', district: 'คลองเตย', purpose: 'พบแพทย์/ตรวจสุขภาพ',
  destination: 'รพ.กล้วยน้ำไท', destination_in_bangkok: true, can_stand: true, fasting: 'no', package_key: 'half', ...over,
});
const lastToolResult = (call) => call.messages.at(-1).content.find((c) => c.toolResult).toolResult.content[0].json;

/** Scripted checking agents: verdicts are taken in order per kind; a function or Error can be queued. */
function fakeAgents({ action = [], reply = [], brief = [], audit = [] } = {}) {
  const calls = [];
  const next = async (queue, kind, input) => {
    calls.push({ kind, input });
    const v = queue.shift();
    if (v instanceof Error) throw v;
    if (typeof v === 'function') return v(input);
    return v ?? (kind === 'action' || kind === 'reply' ? { verdict: 'pass', reasons: [] } : null);
  };
  return {
    calls, kind: 'fake',
    review: (kind, input) => next(kind === 'action' ? action : reply, kind, input),
    brief: (input) => next(brief, 'brief', input),
    audit: (input) => next(audit, 'audit', input),
  };
}

async function repeatCustomer(deps) {
  await seedRepeat(deps.repo, { line_user_id: ME });
  await giveConsent(deps.repo, ME);
  await addAssistant(deps.repo);
}

test('team helpers: JSON extraction, fail-closed verdicts, PII masking, write-tool list', () => {
  assert.deepEqual(extractJson('ok ```json\n{"verdict":"pass","reasons":["a {b}"]}\n```'), { verdict: 'pass', reasons: ['a {b}'] });
  assert.equal(normalizeVerdict('action', 'nonsense').verdict, 'hold');
  assert.equal(normalizeVerdict('reply', { verdict: 'confirm' }).verdict, 'block', 'confirm is not a reply verdict');
  assert.equal(normalizeVerdict('action', { verdict: 'confirm', reasons: 'x', question: 'วันไหนคะ' }).question, 'วันไหนคะ');
  assert.equal(normalizeAudit({ flags: [{ issue: 'x', severity: 'weird' }] }).flags[0].severity, 'medium');
  const m = maskPii('โทร 081-234-5678 หรือ 0812345678 บัตร 1-2345-67890-12-3 mail a.b@c.co');
  assert.ok(!/\d{3}-?\d{4}/.test(m), m);
  assert.match(m, /\[เบอร์\].*\[เบอร์\].*\[เลขบัตร\].*\[อีเมล\]/);
  assert.equal(needsReview('cancel_booking', { confirm: false }), false, 'the cancel preview is read-only');
  assert.equal(needsReview('cancel_booking', { confirm: true }), true);
  assert.equal(needsReview('create_booking', {}), true);
  assert.equal(needsReview('quote_price', {}), false);
});

test('reviewer "confirm": the booking is not created, the concierge gets the question to ask', async () => {
  const deps = await makeDeps({ responses: [useTool('create_booking', bookingArgs()), say('ขอยืนยันวันที่อีกครั้งนะคะ')] });
  await repeatCustomer(deps);
  deps.agents = fakeAgents({ action: [{ verdict: 'confirm', reasons: ['ลูกค้าไม่ได้บอกวันที่'], question: 'วันที่ไปคือวันไหนคะ' }] });
  const r = await handleText(deps, { userId: ME, text: 'จองให้หน่อย' });
  const res = lastToolResult(deps.bedrock.calls[1]);
  assert.equal(res.error, 'reviewer_needs_confirmation');
  assert.equal(res.ask_customer, 'วันที่ไปคือวันไหนคะ');
  assert.equal((await deps.repo.listBookingsByLineUser(ME)).filter((b) => b.date === D).length, 0);
  const call = deps.agents.calls.find((c) => c.kind === 'action');
  assert.equal(call.input.tool, 'create_booking');
  assert.equal(call.input.transcript.at(-1).text, 'จองให้หน่อย');
  assert.equal(r.path, 'model_reviewed');
  assert.deepEqual(r.effects.reviews, [{ tool: 'create_booking', verdict: 'confirm', reasons: ['ลูกค้าไม่ได้บอกวันที่'] }]);
});

test('reviewer "hold" on a booking: created but waits for the owner, with the reviewer reason on the card', async () => {
  const deps = await makeDeps({ responses: [useTool('create_booking', bookingArgs()), say('รับคำขอแล้วค่ะ')] });
  await repeatCustomer(deps);
  deps.agents = fakeAgents({ action: [{ verdict: 'hold', reasons: ['ที่อยู่ไม่ตรงกับที่ลูกค้าพิมพ์'] }] });
  const r = await handleText(deps, { userId: ME, text: 'ยืนยันจองค่ะ' });
  assert.equal(lastToolResult(deps.bedrock.calls[1]).status, 'held');
  const b = (await deps.repo.listBookingsByLineUser(ME)).find((x) => x.date === D);
  assert.equal(b.status, 'new');
  const [apr] = await deps.repo.listApprovals({ status: 'pending' });
  assert.ok(apr.reasons.includes('ผู้ตรวจ (AI): ที่อยู่ไม่ตรงกับที่ลูกค้าพิมพ์'), apr.reasons.join());
  assert.ok(!r.messages.some((m) => m.type === 'image'), 'no QR for a held booking');
});

test('reviewer "hold" on a cancellation and a reviewer outage both stop the action (fail closed)', async () => {
  const deps = await makeDeps({ responses: [
    useTool('cancel_booking', { code: 'WJ-0002' }), say('คืน 1,490 บาท ยืนยันไหมคะ'),
    useTool('cancel_booking', { code: 'WJ-0002', confirm: true }), say('...'),
    useTool('create_payment', { code: 'WJ-0002' }), say('...'),
  ] });
  await repeatCustomer(deps);
  const b = await deps.repo.createBooking(rowFor({ date: addDays(bkkToday(), 10), status: 'paid', received_service: 1490, line_user_id: ME, channel: 'line' }));
  deps.agents = fakeAgents({ action: [{ verdict: 'hold', reasons: ['ลูกค้ายังลังเล'] }, new Error('timeout')] });
  await handleText(deps, { userId: ME, text: 'ยกเลิก WJ-0002' });
  await handleText(deps, { userId: ME, text: 'ยืนยันยกเลิก' });
  assert.equal(lastToolResult(deps.bedrock.calls[3]).error, 'held_for_owner');
  assert.equal((await deps.repo.getBooking(b.id)).status, 'paid', 'not cancelled');
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ผู้ตรวจ \(AI\) หยุดรายการ cancel_booking/);
  await deps.repo.updateBooking(b.id, { status: 'confirmed', received_service: 0 });
  await handleText(deps, { userId: ME, text: 'ขอ QR' });
  assert.equal(lastToolResult(deps.bedrock.calls[5]).error, 'held_for_owner', 'reviewer error → hold');
  assert.equal((await deps.repo.listPaymentsForBooking(b.id)).length, 0);
});

test('reply reviewer: "revise" gets one rewrite; "block" sends the holding message only and tells the owner', async () => {
  const deps = await makeDeps({ responses: [
    useTool('quote_price', { package_key: 'half' }), say('ครึ่งวัน 990 บาทค่ะ'), say('ครึ่งวัน 1,490 บาทค่ะ'),
    say('ลด 50% ให้ค่ะ'), say('ลด 50% ให้ค่ะ'),
  ] });
  deps.agents = fakeAgents({ reply: [
    { verdict: 'revise', reasons: ['ราคาไม่ตรงกับ quote_price (1490)'] }, { verdict: 'pass', reasons: [] },
    { verdict: 'revise', reasons: ['ไม่มีส่วนลดนี้'] }, { verdict: 'revise', reasons: ['ยังผิด'] },
  ] });
  let r = await handleText(deps, { userId: ME, text: 'ราคาเท่าไหร่' });
  assert.equal(r.messages[0], 'ครึ่งวัน 1,490 บาทค่ะ');
  assert.match(deps.bedrock.calls[2].messages.at(-1).content[0].text, /ผู้ตรวจขอให้แก้คำตอบ.*1490/);
  const firstReview = deps.agents.calls.find((c) => c.kind === 'reply');
  assert.equal(firstReview.input.tool_results[0].name, 'quote_price');
  r = await handleText(deps, { userId: ME, text: 'ลดได้ไหม' });
  assert.deepEqual(r.messages, [REVIEW_HOLD_REPLY]);
  assert.equal(r.path, 'reply_blocked');
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ไม่ให้ส่งคำตอบนี้[\s\S]*ลด 50%/);
});

test('reply reviewer outage → holding message; reviewer switched off by the owner → no checks', async () => {
  const deps = await makeDeps({ responses: [say('สวัสดีค่ะ'), say('สวัสดีค่ะ')] });
  deps.agents = fakeAgents({ reply: [new Error('runtime down')] });
  let r = await handleText(deps, { userId: ME, text: 'สวัสดี' });
  assert.deepEqual(r.messages, [REVIEW_HOLD_REPLY]);
  const s = await loadSettings(deps.repo, deps.brand);
  await saveSettings(deps.repo, { ...s, agents_reviewer_enabled: false }, deps.brand);
  r = await handleText(deps, { userId: ME, text: 'สวัสดี' });
  assert.equal(r.messages[0], 'สวัสดีค่ะ');
  assert.equal(r.path, 'model');
});

test('chat log (masked) → nightly auditor report → 07:00 digest line + push for high-severity flags', async () => {
  const yesterday = addDays(bkkToday(), -1);
  const deps = await makeDeps({ responses: [say('รับทราบค่ะ')] });
  deps.now = () => Date.parse(`${yesterday}T05:00:00Z`);
  deps.agents = fakeAgents({ audit: [(input) => ({ summary: 'ส่วนใหญ่ดี', flags: [{ ref: input.conversations[0].ref, severity: 'high', issue: 'ไม่ถามเรื่องรถเข็น', suggestion: 'ถามทุกครั้ง' }] })] });
  await handleText(deps, { userId: ME, text: 'เบอร์ผม 0812345678 ครับ' });
  const [log] = await deps.repo.listChatLogs(yesterday);
  assert.equal(log.ref, userRef(ME));
  assert.ok(!log.user_text.includes('0812345678'), 'phone masked in the chat log');
  assert.ok(!JSON.stringify(log).includes(ME), 'no LINE userId in the chat log');
  deps.now = () => Date.now();
  const res = await runJob(deps, 'audit');
  assert.equal(res.stats.conversations, 1);
  const report = await deps.repo.getAuditReport(yesterday);
  assert.equal(report.flags[0].issue, 'ไม่ถามเรื่องรถเข็น');
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ผู้ตรวจย้อนหลังพบเรื่องสำคัญ 1/);
  assert.deepEqual(await runJob(deps, 'audit'), { skipped: 'already' });
  const d = await runJob(deps, 'digest');
  assert.match(d.text, /ผู้ตรวจย้อนหลัง \(เมื่อวาน\): 1 บทสนทนา พบประเด็น 1 \(สำคัญ 1/);
  assert.equal(conversationsForAudit([]).length, 0);
});

test('owner brief: queued after the approval card, uses code-computed facts, pushed and stored; off switch works', async () => {
  const deps = await makeDeps();
  const queued = [];
  deps.queueOwnerBrief = async (id) => queued.push(id);
  deps.agents = fakeAgents({ brief: [(input) => ({ text: `ความเสี่ยง: ${input.booking.health_notes} · ประวัติ ${input.customer_history.past_bookings} นัด · ข้อเสนอ: โทรถามก่อน` })] });
  await seedRepeat(deps.repo, { booker_phone: '0812345678' });
  const b = await deps.repo.createBooking(rowFor({ status: 'new', health_notes: 'ใช้ออกซิเจน โทร 0899999999', line_user_id: ME }));
  const s = await loadSettings(deps.repo, deps.brand);
  const a = await requestApproval(deps, s, { type: 'booking', booking: b, reasons: ['คำเสี่ยงสุขภาพ: ออกซิเจน'] });
  assert.deepEqual(queued, [a.id]);
  const r = await runJob(deps, 'owner-brief', Date.now(), { approvalId: a.id });
  assert.match(r.text, /ใช้ออกซิเจน โทร \[เบอร์\] · ประวัติ 1 นัด/);
  const input = deps.agents.calls.find((c) => c.kind === 'brief').input;
  assert.ok(!JSON.stringify(input).includes('สมชาย'), 'no names sent to the brief agent');
  assert.ok(!JSON.stringify(input).includes('12 ซอย 1'), 'no street address');
  assert.equal((await deps.repo.getApproval(a.id)).brief, r.text);
  assert.match(textOf(pushesTo(deps, OWNER).flatMap((m) => m.messages)), /ความเห็นผู้ช่วยเจ้าของ \(AI\)/);
  assert.deepEqual(await runJob(deps, 'owner-brief', Date.now(), { approvalId: a.id }), { skipped: 'already' });
  await saveSettings(deps.repo, { ...s, agents_owner_brief_enabled: false }, deps.brand);
  queued.length = 0;
  await requestApproval(deps, await loadSettings(deps.repo, deps.brand), { type: 'booking', booking: b, reasons: ['x'] });
  assert.deepEqual(queued, []);
});

test('gateway tools: the target decides the role; reviewer cannot write; owner tools are read-only and masked', async () => {
  const deps = await makeDeps();
  await repeatCustomer(deps);
  const b = await deps.repo.createBooking(rowFor({ date: D, status: 'paid', received_service: 1490, line_user_id: ME, channel: 'line' }));
  await deps.repo.saveTurn({ turnId: 'T1', userId: ME, userText: 'ขอดูนัด', transcript: [], state: { consent: { at: 'x' } }, effects: { messages: [], paymentIds: [], toolLog: [], reviews: [] } });
  assert.deepEqual(splitToolName('concierge-tools___get_my_bookings'), { target: 'concierge-tools', tool: 'get_my_bookings' });
  assert.equal((await handleGatewayTool(deps, 'reviewer-tools___create_booking', { _ctx: { turnId: 'T1' } })).error, 'tool_not_allowed');
  assert.equal((await handleGatewayTool(deps, 'owner-tools___create_booking', {})).error, 'tool_not_allowed');
  assert.equal((await handleGatewayTool(deps, 'concierge-tools___get_my_bookings', { _ctx: { turnId: 'nope' } })).error, 'unknown_turn');
  const mine = await handleGatewayTool(deps, 'reviewer-tools___get_my_bookings', { _ctx: { turnId: 'T1' } });
  assert.ok(mine.bookings.some((x) => x.code === b.code), 'reviewer reads the bookings of the turn\'s user, never a model-supplied id');
  const c = await handleGatewayTool(deps, 'concierge-tools___request_consent', { _ctx: { turnId: 'T1' } });
  assert.equal(c.shown_to_user, true);
  const turn = await deps.repo.getTurn('T1');
  assert.equal(turn.state.consent_pending, true, 'tool state saved back to the turn');
  assert.match(turn.effects.consentText, /ยินยอม/);
  assert.equal(turn.effects.toolLog[0].name, 'request_consent');
  const month = await handleGatewayTool(deps, 'owner-tools___owner_month_summary', { month: D.slice(0, 7) });
  assert.ok(month.ok && month.bookings >= 1);
  const list = await handleGatewayTool(deps, 'owner-tools___owner_list_bookings', { from: D, to: D });
  assert.ok(list.bookings.some((x) => x.code === b.code));
  assert.ok(!JSON.stringify(list).includes('0812345678') && !JSON.stringify(list).includes('สมชาย'), 'owner tools for Quick carry no names or phones');
  const schema = gatewaySchema(GATEWAY_TARGETS['concierge-tools'].specs.find((s) => s.name === 'create_booking').inputSchema.json, { withCtx: true });
  assert.ok(schema.properties._ctx && !('additionalProperties' in schema) && !JSON.stringify(schema).includes('"enum"'));
  assert.match(schema.properties.relationship.description, /ค่าที่ใช้ได้/);
});

test('AgentCore concierge brain: runtime calls tools through the gateway, effects come back to the LINE reply', async () => {
  const deps = await makeDeps();
  await repeatCustomer(deps);
  const invoked = [];
  const invoke = async (arn, payload) => {
    invoked.push({ arn, payload });
    // What the concierge runtime does: call gateway tools with the turn id, then answer.
    await handleGatewayTool(deps, 'concierge-tools___create_booking', { ...bookingArgs(), _ctx: { turnId: payload.turnId } });
    return { reply: 'รับจองแล้วค่ะ ส่ง QR ให้ด้านล่างนะคะ' };
  };
  deps.brain = agentCoreBrain({ invoke, arn: 'arn:aws:bedrock-agentcore:ap-southeast-1:1:runtime/concierge' });
  deps.agents = fakeAgents();
  const r = await handleText(deps, { userId: ME, text: 'จองวันที่ ' + D });
  assert.equal(invoked[0].payload.role, 'concierge');
  assert.equal(invoked[0].payload.memory.actorId, userRef(ME));
  assert.equal(invoked[0].payload.memory.enabled, true, 'memory only because consent was given');
  assert.equal(invoked[0].payload.messages.at(-1).text, 'จองวันที่ ' + D);
  const b = (await deps.repo.listBookingsByLineUser(ME)).find((x) => x.date === D);
  assert.equal(b.status, 'confirmed');
  assert.ok(r.messages.some((m) => m.type === 'image'), 'QR from the tool effect is attached by the LINE Lambda');
  assert.equal(r.effects.reviews[0].tool, 'create_booking', 'the gateway tools Lambda ran the reviewer gate');
  assert.equal(r.path, 'model_reviewed');
  assert.deepEqual(plainMessages([{ role: 'user', content: [{ toolResult: {} }, { text: 'a' }] }]), [{ role: 'user', text: 'a' }]);
  assert.equal(directBrain.name, 'direct');
});

test('AgentCore clients: session ids, SSE bodies, MCP handshake + tools/call, agents payloads', async () => {
  assert.ok(runtimeSessionId('x').length >= 33);
  assert.deepEqual(parseRuntimeBody('data: {"a":1}\n\ndata: {"verdict":"pass"}\n', 'text/event-stream'), { verdict: 'pass' });
  assert.deepEqual(parseRuntimeBody('{"reply":"hi"}', 'application/json'), { reply: 'hi' });
  const sent = [];
  const fetchImpl = async (url, init) => {
    const msg = JSON.parse(init.body);
    sent.push({ msg, headers: init.headers });
    const h = new Headers({ 'content-type': 'application/json', 'mcp-session-id': 'S1' });
    if (msg.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } }), { headers: h });
    if (msg.method === 'notifications/initialized') return new Response('', { status: 202, headers: h });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ statusCode: 200, body: JSON.stringify({ ok: true, n: msg.params.arguments.n }) }) }] } }), { headers: h });
  };
  const gw = gatewayClient({ url: 'https://g.gateway.bedrock-agentcore.ap-southeast-1.amazonaws.com/mcp', sign: async ({ headers }) => ({ ...headers, authorization: 'AWS4-HMAC-SHA256 test' }), fetchImpl });
  assert.deepEqual(await gw.callTool('concierge-tools___quote_price', { n: 1 }), { ok: true, n: 1 });
  assert.deepEqual(await gw.callTool('concierge-tools___quote_price', { n: 2 }), { ok: true, n: 2 });
  assert.deepEqual(sent.map((s) => s.msg.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call'], 'handshake once');
  assert.equal(sent[2].headers['mcp-session-id'], 'S1');
  assert.ok(sent.every((s) => s.headers.authorization), 'every request signed');
  const calls = [];
  const agents = agentCoreAgents({ invoke: async (arn, p, o) => { calls.push({ arn, p, o }); return { verdict: 'pass' }; }, arns: { reviewer: 'R', owner_brief: 'B', auditor: 'A' } });
  await agents.review('action', { tool: 'x' }, { turnId: 'T9' });
  assert.deepEqual([calls[0].arn, calls[0].p.role, calls[0].p.kind, calls[0].p.turnId], ['R', 'reviewer', 'action', 'T9']);
});

test('direct agents: reviewer uses its own model at temperature 0; brief uses the concierge model', async () => {
  const bedrock = scriptedBedrock([say('{"verdict":"pass","reasons":[]}'), say('สรุป')]);
  const a = directAgents({ bedrock, brand: { brandTh: 'วางใจ' }, modelId: 'main', reviewerModelId: 'checker', guardrail: { id: 'g', version: '2' } });
  assert.equal((await a.review('reply', { reply: 'x' })).verdict, 'pass');
  assert.equal((await a.brief({})).text, 'สรุป');
  assert.deepEqual([bedrock.calls[0].modelId, bedrock.calls[0].inferenceConfig.temperature, bedrock.calls[1].modelId], ['checker', 0, 'main']);
  assert.equal(bedrock.calls[0].guardrailConfig.guardrailIdentifier, 'g');
});

test('Amazon Quick export: no names, phones, addresses or LINE ids; JSON Lines per dataset', async () => {
  const deps = await makeDeps();
  const files = {};
  deps.analytics = { put: async (k, body) => { files[k] = body; } };
  await deps.repo.createBooking(rowFor({ date: D, line_user_id: ME, status: 'paid', received_service: 1490 }));
  const r = await runJob(deps, 'analytics-export');
  assert.equal(r.bookings, 1);
  const y = addDays(bkkToday(), -1);
  assert.deepEqual(Object.keys(files).sort(), ['approvals/approvals.jsonl', `audit/dt=${y}/audit.jsonl`, 'bookings/bookings.jsonl', `chats/dt=${y}/chats.jsonl`].sort());
  const all = Object.values(files).join('\n');
  for (const secret of ['สมชาย', '0812345678', '0899999999', '12 ซอย 1', ME, 'ความดันสูง']) assert.ok(!all.includes(secret), `leaked ${secret}`);
  const row = JSON.parse(files['bookings/bookings.jsonl'].trim());
  assert.equal(row.customer_total, 1490);
  assert.equal(row.district, 'คลองเตย');
  assert.ok((await analyticsRows(deps, y)).bookings.length === 1);
  delete deps.analytics;
  assert.deepEqual(await runJob(deps, 'analytics-export'), { skipped: 'no analytics bucket' });
});

test('analytics export columns match the Glue schema used by Amazon Quick', async () => {
  const { default: schema } = await import('../../backend/src/scheduler/analytics-schema.json', { with: { type: 'json' } });
  const deps = await makeDeps();
  const y = addDays(bkkToday(), -1);
  await deps.repo.createBooking(rowFor({ date: D, line_user_id: ME }));
  await deps.repo.createApproval({ type: 'booking', reasons: ['x'], summary: 's' });
  await deps.repo.addChatLog({ at: `${y}T03:00:00.000Z`, date: y, ref: 'Cabc', path: 'model', tools: ['quote_price'], reviews: [], reply_review: { verdict: 'pass' }, brain: 'direct' });
  await deps.repo.saveAuditReport(y, { date: y, summary: '', flags: [{ ref: 'Cabc', severity: 'low', issue: 'i', suggestion: 's' }] });
  const rows = await analyticsRows(deps, y);
  for (const k of ['bookings', 'approvals', 'chats', 'audit']) {
    assert.ok(rows[k].length, k);
    assert.deepEqual(Object.keys(rows[k][0]).sort(), Object.keys(schema[k].columns).sort(), k);
  }
});

test('AgentCore runtime only serves its own role', async () => {
  process.env.AGENT_ROLE = 'reviewer';
  process.env.WANGJAI_NO_SERVER = '1';
  const { handle } = await import('../../backend/src/agentcore/runtime.mjs');
  assert.match((await handle({ role: 'auditor' })).error, /serves reviewer/);
  assert.match((await handle({})).error, /serves reviewer/);
});
