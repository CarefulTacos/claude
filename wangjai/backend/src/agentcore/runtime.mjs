// Entry point for the four agents on Amazon Bedrock AgentCore Runtime (NODE_22, direct code deployment).
// One bundle, nine runtimes: AGENT_ROLE picks concierge | reviewer | owner_brief | auditor | trainer |
// coordinator | recruiter | bookkeeper | marketer.
// Built with Strands Agents (TypeScript SDK) and the AgentCore SDK's runtime server (/invocations, /ping).
// Tools are never local: every tool call goes through this agent's own AgentCore Gateway (IAM auth),
// where AgentCore Policy and the tools Lambda check it.
import { BedrockAgentCoreApp } from 'bedrock-agentcore/runtime';
import { Agent, BedrockModel, tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { BedrockAgentCoreClient, CreateEventCommand, RetrieveMemoryRecordsCommand } from '@aws-sdk/client-bedrock-agentcore';
import { TOOL_SPECS } from '../agent/tools.js';
import { GATEWAY_TARGETS } from './gateway-tools.js';
import { gatewayClient, sigv4Signer, TOOL_NAME_DELIMITER } from './client.js';
import { brandFromEnv } from '../lib/brand.js';
import { STAFF_TASKS, runStaffTask } from '../agent/staff.js';
import {
  reviewerActionPrompt, reviewerReplyPrompt, ownerBriefPrompt, auditorPrompt, normalizeVerdict, normalizeAudit, taskMessage,
} from '../agent/team.js';

const env = process.env;
const ROLE = env.AGENT_ROLE;
const REGION = env.AWS_REGION || env.AWS_DEFAULT_REGION;
const brand = brandFromEnv(env);
const TARGET = { concierge: 'concierge-tools', reviewer: 'reviewer-tools', owner_brief: 'brief-tools', auditor: null }[ROLE];

let gateway;
async function gw() {
  if (!gateway) gateway = gatewayClient({ url: env.GATEWAY_URL, sign: await sigv4Signer({ region: REGION }) });
  return gateway;
}

function model({ temperature, maxTokens, guardrail = true }) {
  return new BedrockModel({
    modelId: env.MODEL_ID, region: REGION, temperature, maxTokens,
    ...(guardrail && env.GUARDRAIL_ID ? { guardrailConfig: { guardrailIdentifier: env.GUARDRAIL_ID, guardrailVersion: env.GUARDRAIL_VERSION || 'DRAFT' } } : {}),
  });
}

/** Strands tools that forward to the gateway, with the turn id added by code (the model never sees _ctx). */
function gatewayTools(turnId) {
  if (!TARGET || !env.GATEWAY_URL) return [];
  const specs = ROLE === 'concierge' ? TOOL_SPECS : GATEWAY_TARGETS[TARGET].specs;
  return specs.map((s) => tool({
    name: s.name, description: s.description, inputSchema: s.inputSchema.json,
    callback: async (input) => (await gw()).callTool(`${TARGET}${TOOL_NAME_DELIMITER}${s.name}`, { ...(input || {}), ...(turnId ? { _ctx: { turnId } } : {}) }),
  }));
}

const textOf = (result) => ((result && result.lastMessage && result.lastMessage.content) || [])
  .map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n').trim();

// ---------- AgentCore Memory (concierge only, after consent) ----------
const memoryClient = env.MEMORY_ID ? new BedrockAgentCoreClient({ region: REGION }) : null;
const memoryNamespace = (actorId) => `/customers/${actorId}/`;

async function recall(actorId, query) {
  if (!memoryClient) return [];
  try {
    const r = await memoryClient.send(new RetrieveMemoryRecordsCommand({
      memoryId: env.MEMORY_ID, namespace: memoryNamespace(actorId), searchCriteria: { searchQuery: String(query).slice(0, 500), topK: 5 }, maxResults: 5,
    }));
    return (r.memoryRecordSummaries || []).map((m) => m.content && m.content.text).filter(Boolean).slice(0, 5);
  } catch (err) { console.warn('memory recall failed', err.message); return []; }
}

async function remember(actorId, userText, reply) {
  if (!memoryClient) return;
  try {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    await memoryClient.send(new CreateEventCommand({
      memoryId: env.MEMORY_ID, actorId, sessionId: `line-${actorId}-${day}`, eventTimestamp: new Date(),
      payload: [
        { conversational: { role: 'USER', content: { text: String(userText).slice(0, 2000) } } },
        { conversational: { role: 'ASSISTANT', content: { text: String(reply).slice(0, 2000) } } },
      ],
    }));
  } catch (err) { console.warn('memory save failed', err.message); }
}

// ---------- roles ----------
async function concierge(req) {
  const msgs = Array.isArray(req.messages) ? req.messages.filter((m) => m && m.text) : [];
  const last = msgs.pop();
  if (!last || last.role !== 'user') return { error: 'last message must be from the user' };
  const mem = req.memory && req.memory.enabled && req.memory.actorId ? req.memory : null;
  const facts = mem ? await recall(mem.actorId, last.text) : [];
  const system = String(req.system || '') + (facts.length
    ? `\n\nสิ่งที่เคยรู้จากการคุยครั้งก่อน (อาจไม่ถูกต้องหรือเปลี่ยนแล้ว ใช้ทวนถามลูกค้า ห้ามใช้แทนการถาม):\n- ${facts.join('\n- ')}`
    : '');
  const agent = new Agent({
    model: model({ temperature: 0.2, maxTokens: 1000 }), systemPrompt: system, printer: false, toolExecutor: 'sequential',
    messages: msgs.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: [{ text: m.text }] })),
    tools: gatewayTools(req.turnId), name: 'concierge', traceAttributes: { 'wangjai.turn': String(req.turnId || '') },
  });
  const result = await agent.invoke(last.text);
  const reply = textOf(result);
  if (mem && reply) await remember(mem.actorId, last.text, reply);
  return { reply, guardrail: result.stopReason === 'guardrailIntervened' || result.stopReason === 'guardrail_intervened' };
}

const VerdictAction = z.object({ verdict: z.enum(['pass', 'confirm', 'hold']), reasons: z.array(z.string()).max(5), question: z.string().optional() });
const VerdictReply = z.object({ verdict: z.enum(['pass', 'revise', 'block']), reasons: z.array(z.string()).max(5) });
const AuditOut = z.object({ summary: z.string(), flags: z.array(z.object({ ref: z.string(), severity: z.enum(['high', 'medium', 'low']), issue: z.string(), suggestion: z.string() })).max(30) });

/** Back-office tasks (staff.js): one model call, JSON answer normalised by the same code as direct mode. */
async function staffTask(req) {
  const role = req.role;
  return runStaffTask(async (task, system, input) => {
    const { image: _image, ...rest } = input || {}; // images (payment slips) are read in Bangkok, never sent here
    const agent = new Agent({
      model: model({ temperature: task.temperature, maxTokens: task.maxTokens, guardrail: !!task.guardrail }),
      systemPrompt: system, printer: false, name: `${role}_${req.kind}`,
    });
    return textOf(await agent.invoke(taskMessage(rest)));
  }, brand, role, req.kind, req.input || {});
}

async function reviewer(req) {
  if (STAFF_TASKS.reviewer[req.kind]) return staffTask(req);
  const kind = req.kind === 'action' ? 'action' : 'reply';
  const agent = new Agent({
    model: model({ temperature: 0, maxTokens: 600 }), printer: false, name: 'reviewer',
    systemPrompt: kind === 'action' ? reviewerActionPrompt(brand) : reviewerReplyPrompt(brand),
    tools: gatewayTools(req.turnId), structuredOutputSchema: kind === 'action' ? VerdictAction : VerdictReply,
  });
  try {
    const result = await agent.invoke(taskMessage(req.input || {}));
    return normalizeVerdict(kind, result.structuredOutput || textOf(result));
  } catch (err) {
    console.warn('reviewer failed', err.message);
    return normalizeVerdict(kind, null); // fail closed: hold / block
  }
}

async function ownerBrief(req) {
  const agent = new Agent({ model: model({ temperature: 0.2, maxTokens: 600 }), printer: false, name: 'owner_brief', systemPrompt: ownerBriefPrompt(brand), tools: gatewayTools(null) });
  return { text: textOf(await agent.invoke(taskMessage(req.input || {}))).slice(0, 1200) };
}

async function auditor(req) {
  const agent = new Agent({ model: model({ temperature: 0, maxTokens: 2500 }), printer: false, name: 'auditor', systemPrompt: auditorPrompt(brand), structuredOutputSchema: AuditOut });
  const result = await agent.invoke(taskMessage(req.input || {}));
  return normalizeAudit(result.structuredOutput || textOf(result));
}

export const ROLES = {
  concierge, reviewer, owner_brief: ownerBrief, auditor,
  trainer: staffTask, coordinator: staffTask, recruiter: staffTask, bookkeeper: staffTask, marketer: staffTask, manager: staffTask, analyst: staffTask,
};

/** The request handler, exported for tests. Each runtime only serves its own role. */
export async function handle(req) {
  const role = req && req.role;
  if (!role || role !== ROLE || !ROLES[role]) return { error: `this runtime serves ${ROLE}, not ${role}` };
  return ROLES[role](req);
}

if (env.AGENT_ROLE && !env.WANGJAI_NO_SERVER) {
  const app = new BedrockAgentCoreApp({ invocationHandler: { process: async (request) => handle(request) } });
  app.run();
}
