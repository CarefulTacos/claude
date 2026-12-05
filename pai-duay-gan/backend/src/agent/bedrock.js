// Thin wrapper so the agent can be tested with a scripted fake.
export function bedrockClient(client, ConverseCommand) {
  return { converse: (input) => client.send(new ConverseCommand(input)) };
}
export function unavailableBedrock() {
  return { converse: async () => { throw new Error('Bedrock is not configured in this environment'); } };
}
/** Returns scripted Converse responses in order and records every request. */
export function scriptedBedrock(responses) {
  const calls = [];
  const queue = [...responses];
  return {
    calls,
    async converse(input) {
      calls.push(structuredClone(input));
      const next = queue.shift();
      if (!next) throw new Error('scripted bedrock: no more responses');
      return typeof next === 'function' ? next(input) : next;
    },
  };
}
/** Helpers to build Converse-shaped responses in tests. */
export const say = (text) => ({ stopReason: 'end_turn', output: { message: { role: 'assistant', content: [{ text }] } } });
export const useTool = (name, input, text = '') => ({
  stopReason: 'tool_use',
  output: { message: { role: 'assistant', content: [...(text ? [{ text }] : []), { toolUse: { toolUseId: 't' + Math.random().toString(36).slice(2, 8), name, input } }] } },
});
