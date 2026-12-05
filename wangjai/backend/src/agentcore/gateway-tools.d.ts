// Types for the parts of gateway-tools.js that the CDK app (infra/) reads to build the gateway targets.
export interface JsonSchema { type?: string; description?: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema; enum?: string[] }
export interface ToolSpec { name: string; description: string; inputSchema: { json: JsonSchema } }
export interface GatewaySchema { type: string; description?: string; properties?: Record<string, GatewaySchema>; required?: string[]; items?: GatewaySchema }
export const GATEWAY_TARGETS: Record<'concierge-tools' | 'reviewer-tools' | 'brief-tools' | 'owner-tools', { role: string; specs: ToolSpec[]; needsTurn: boolean }>;
export function gatewaySchema(schema: JsonSchema, opts?: { withCtx?: boolean }): GatewaySchema;
export function handleGatewayTool(deps: unknown, fullName: string, rawArgs: unknown): Promise<unknown>;
export function splitToolName(full: string): { target: string; tool: string };
