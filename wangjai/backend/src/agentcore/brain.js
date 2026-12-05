// The concierge on AgentCore Runtime. The LINE agent Lambda (Bangkok) keeps the hard rules, the
// conversation and the final checks; only the model + tool loop runs on AgentCore (Singapore).
// The tools run in the gateway tools Lambda, which reads and updates this turn record, so tool
// effects (QR codes, consent text, hold notices) come back exactly as in direct mode.
import { userRef } from '../agent/agent.js';

/** Plain text history for the runtime (Converse messages may contain tool blocks in direct mode). */
export function plainMessages(messages) {
  return messages
    .map((m) => ({ role: m.role, text: (m.content || []).filter((c) => typeof c.text === 'string').map((c) => c.text).join('\n') }))
    .filter((m) => m.text);
}

function applyTurn(t, turn) {
  for (const k of Object.keys(t.state)) delete t.state[k];
  Object.assign(t.state, turn.state || {});
  for (const [k, v] of Object.entries(turn.effects || {})) t.effects[k] = v;
  t._turnVersion = turn.version;
}

export function agentCoreBrain({ invoke, arn }) {
  return {
    name: 'agentcore',
    async run({ deps, t, base, messages }) {
      const record = {
        turnId: t.turnId, userId: t.userId, displayName: t.displayName || '', userText: String(t.userText || '').slice(0, 2000),
        transcript: t.transcript, state: t.state, effects: t.effects,
      };
      const saved = await deps.repo.saveTurn(record, { expectVersion: t._turnVersion ?? null });
      if (!saved) throw new Error('turn record conflict');
      t._turnVersion = saved.version;
      const out = await invoke(arn, {
        role: 'concierge', turnId: t.turnId, system: base.system[0].text, messages: plainMessages(messages),
        // Long-term memory only after the customer gave consent in chat.
        memory: { actorId: userRef(t.userId), enabled: !!(t.state.consent && t.state.consent.at) },
      }, { sessionId: t.turnId, userId: userRef(t.userId) });
      const turn = await deps.repo.getTurn(t.turnId);
      if (turn) applyTurn(t, turn);
      return { reply: String((out && out.reply) || '').trim(), guardrail: !!(out && out.guardrail) };
    },
  };
}
