// Small clients for Amazon Bedrock AgentCore:
//   runtimeInvoker  calls an agent hosted on AgentCore Runtime (InvokeAgentRuntime, IAM/SigV4 auth)
//   gatewayClient   calls tools behind AgentCore Gateway over MCP (JSON-RPC on HTTPS, SigV4 service
//                   "bedrock-agentcore"), the same protocol the official AgentCore SDK uses
//   agentCoreAgents the reviewer / owner_brief / auditor agents as seen from our Lambdas
//   loadAgentCoreConfig  reads the runtime ARNs the agents stack publishes in SSM Parameter Store

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const TOOL_NAME_DELIMITER = '___';

/** InvokeAgentRuntime needs a session id of at least 33 characters. */
export const runtimeSessionId = (id) => `wangjai-${String(id)}`.padEnd(33, '0').slice(0, 100);

async function bodyText(response) {
  if (!response) return '';
  if (typeof response.transformToString === 'function') return response.transformToString();
  if (typeof response === 'string') return response;
  if (response instanceof Uint8Array) return new TextDecoder().decode(response);
  const chunks = [];
  for await (const c of response) chunks.push(typeof c === 'string' ? Buffer.from(c) : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

/** JSON body, or the last `data:` JSON line of a server-sent-events body. */
export function parseRuntimeBody(text, contentType = '') {
  const s = String(text || '').trim();
  if (!s) return null;
  if (String(contentType).includes('text/event-stream') || s.startsWith('data:')) {
    const lines = s.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch { /* keep looking */ } }
    return null;
  }
  return JSON.parse(s);
}

/** invoke(arn, payload, { sessionId, userId }) -> parsed JSON reply of the agent. */
export function runtimeInvoker(client, InvokeAgentRuntimeCommand) {
  return async (arn, payload, { sessionId, userId } = {}) => {
    const res = await client.send(new InvokeAgentRuntimeCommand({
      agentRuntimeArn: arn,
      runtimeSessionId: runtimeSessionId(sessionId || crypto.randomUUID()),
      ...(userId ? { runtimeUserId: String(userId).slice(0, 128) } : {}),
      contentType: 'application/json', accept: 'application/json',
      payload: new TextEncoder().encode(JSON.stringify(payload)),
    }));
    const out = parseRuntimeBody(await bodyText(res.response), res.contentType);
    if (out && out.error) throw new Error(`agent ${payload.role} failed: ${String(out.error).slice(0, 300)}`);
    return out;
  };
}

/** The checking agents, each on its own AgentCore Runtime. Same interface as directAgents (team.js). */
export function agentCoreAgents({ invoke, arns }) {
  return {
    kind: 'agentcore',
    review: (kind, input, ctx = {}) => invoke(arns.reviewer, { role: 'reviewer', kind, input, turnId: ctx.turnId || null }, { sessionId: ctx.turnId, userId: 'reviewer' }),
    brief: (input, ctx = {}) => invoke(arns.owner_brief, { role: 'owner_brief', input }, { sessionId: `brief-${ctx.approvalId || crypto.randomUUID()}`, userId: 'owner' }),
    audit: (input, ctx = {}) => invoke(arns.auditor, { role: 'auditor', input }, { sessionId: `audit-${ctx.date || ''}-${crypto.randomUUID()}`, userId: 'auditor' }),
    /** Back-office agents. Runs on that role's runtime; reviewer grading/checks run on the reviewer runtime. */
    staff: (role, kind, input, ctx = {}) => {
      if (!arns[role]) throw new Error(`no AgentCore runtime for ${role}`);
      return invoke(arns[role], { role, kind, input }, { sessionId: ctx.sessionId || `${role}-${kind}-${crypto.randomUUID()}`, userId: ctx.userId || role });
    },
  };
}

/**
 * Runtime ARNs written by the agents stack as one JSON SSM parameter, e.g.
 * { "region": "ap-southeast-1", "concierge": "arn:…", "reviewer": "arn:…", "owner_brief": "arn:…", "auditor": "arn:…" }.
 * Returns null when the parameter does not exist (agents stack not deployed): callers fall back to direct mode.
 */
export async function loadAgentCoreConfig(ssm, GetParameterCommand, name) {
  try {
    const r = await ssm.send(new GetParameterCommand({ Name: name }));
    const c = JSON.parse(r.Parameter.Value);
    return c && c.concierge && c.reviewer ? c : null;
  } catch (err) {
    if (err && err.name === 'ParameterNotFound') return null;
    console.warn('AgentCore config not loaded, using direct mode:', err.message);
    return null;
  }
}

function decodeJsonRpc(contentType, text, id) {
  const ct = String(contentType || '').toLowerCase();
  const msgs = ct.includes('text/event-stream')
    ? String(text).split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => { try { return JSON.parse(l.slice(5).trim()); } catch { return null; } }).filter(Boolean)
    : [JSON.parse(text)];
  return msgs.find((m) => m && m.jsonrpc && (m.error !== undefined || m.id === id)) || null;
}

/**
 * MCP client for one AgentCore Gateway with AWS_IAM inbound auth.
 * sign(request) must return signed headers (SigV4, service "bedrock-agentcore"); see sigv4Signer.
 */
export function gatewayClient({ url, sign, fetchImpl = (u, i) => globalThis.fetch(u, i), timeoutMs = 60_000 }) {
  let sessionId = null;
  let protocol = MCP_PROTOCOL_VERSION;
  let ready = null;
  let nextId = 0;

  async function post(message, { versionHeader = true } = {}) {
    const body = JSON.stringify(message);
    const extra = {};
    if (sessionId) extra['mcp-session-id'] = sessionId;
    if (versionHeader) extra['mcp-protocol-version'] = protocol;
    const headers = await sign({ url, body, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra } });
    const res = await fetchImpl(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(timeoutMs) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 404 && sessionId) { sessionId = null; ready = null; }
      throw new Error(`gateway HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    if (message.id === undefined || !text) return null;
    const reply = decodeJsonRpc(res.headers.get('content-type'), text, message.id);
    if (!reply) throw new Error('gateway sent no reply');
    if (reply.error) throw new Error(`gateway error ${reply.error.code}: ${reply.error.message}`);
    return reply.result;
  }

  async function init() {
    const r = await post({ jsonrpc: '2.0', id: ++nextId, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'wangjai', version: '1' } } }, { versionHeader: false });
    if (r && r.protocolVersion) protocol = r.protocolVersion;
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  return {
    /** Call `<target>___<tool>`; returns the tool's JSON result (or { ok:false, error } on a tool error). */
    async callTool(name, args) {
      ready ||= init().catch((err) => { ready = null; throw err; });
      await ready;
      const result = await post({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name, arguments: args || {} } });
      const text = ((result && result.content) || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      let value;
      try { value = text ? JSON.parse(text) : null; } catch { value = { text }; }
      if (result && result.isError) return { ok: false, error: 'gateway_tool_error', message: String(text).slice(0, 300) };
      // Lambda targets may wrap the result as { statusCode, body }.
      if (value && typeof value === 'object' && 'statusCode' in value && 'body' in value) {
        try { return typeof value.body === 'string' ? JSON.parse(value.body) : value.body; } catch { return { text: value.body }; }
      }
      return value;
    },
  };
}

/** SigV4 signer for gatewayClient using the Smithy signer and the default credential chain. */
export async function sigv4Signer({ region, service = 'bedrock-agentcore' }) {
  const [{ SignatureV4 }, { HttpRequest }, { Sha256 }, { fromNodeProviderChain }] = await Promise.all([
    import('@smithy/signature-v4'), import('@smithy/protocol-http'), import('@aws-crypto/sha256-js'), import('@aws-sdk/credential-providers'),
  ]);
  const signer = new SignatureV4({ service, region, credentials: fromNodeProviderChain(), sha256: Sha256 });
  return async ({ url, body, headers }) => {
    const u = new URL(url);
    const req = new HttpRequest({
      protocol: u.protocol, hostname: u.hostname, ...(u.port ? { port: Number(u.port) } : {}), path: u.pathname,
      query: Object.fromEntries(u.searchParams.entries()), method: 'POST', body, headers: { host: u.host, ...headers },
    });
    const signed = await signer.sign(req);
    return Object.fromEntries(Object.entries(signed.headers).filter(([, v]) => typeof v === 'string'));
  };
}
