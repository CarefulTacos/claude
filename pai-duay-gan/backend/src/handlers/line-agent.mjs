// Invoked asynchronously by line-webhook with { kind: 'line-events', events, origin }.
import { awsDeps } from './deps.js';
import { processEvents } from '../agent/webhook.js';
export const handler = async (event) => {
  if (!event || event.kind !== 'line-events' || !Array.isArray(event.events)) return { ok: false };
  const deps = await awsDeps();
  return { ok: true, results: await processEvents(deps, event.events, event.origin) };
};
