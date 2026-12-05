// EventBridge Scheduler target: input { job: 'reminders' | 'payment-expiry' | 'post-visit' | 'digest' | 'followups' }.
import { awsDeps } from './deps.js';
import { runJob } from '../scheduler/jobs.js';
export const handler = async (event) => {
  const deps = await awsDeps();
  const result = await runJob(deps, event && event.job);
  console.log(JSON.stringify({ job: event.job, result: Object.fromEntries(Object.entries(result).map(([k, v]) => [k, Array.isArray(v) ? v.length : typeof v === 'string' ? v.length : v])) }));
  return { ok: true };
};
