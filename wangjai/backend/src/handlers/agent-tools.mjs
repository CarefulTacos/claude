// AgentCore Gateway Lambda target (runs in the AgentCore region, data stays in the main region's table).
// The gateway passes the tool arguments as the event and the tool name as
// context.clientContext.custom.bedrockAgentCoreToolName ("<target>___<tool>").
import { awsDeps } from './deps.js';
import { handleGatewayTool } from '../agentcore/gateway-tools.js';

export const handler = async (event, context) => {
  const custom = (context && context.clientContext && context.clientContext.custom) || {};
  const name = custom.bedrockAgentCoreToolName || custom.bedrockagentcoreToolName || '';
  const deps = await awsDeps();
  try {
    return await handleGatewayTool(deps, name, event);
  } catch (err) {
    console.error('gateway tool failed', name, err);
    return { ok: false, error: 'tool_failed', message: 'ระบบขัดข้องชั่วคราว' };
  }
};
