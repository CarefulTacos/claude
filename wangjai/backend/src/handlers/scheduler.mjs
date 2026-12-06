// EventBridge Scheduler target: input { job: 'reminders' | 'payment-expiry' | 'post-visit' | 'digest' | 'followups' | 'approvals' | 'audit' | 'analytics-export' | 'assure' }.
// Also invoked asynchronously with { job: 'owner-brief', approvalId } right after an approval card is sent.
import { awsDeps } from './deps.js';
import { runJob } from '../scheduler/jobs.js';
export const handler = async (event) => {
  const deps = await awsDeps();
  const result = await runJob(deps, event && event.job, Date.now(), event || {});
  console.log(JSON.stringify({ job: event.job, result: Object.fromEntries(Object.entries(result).map(([k, v]) => [k, Array.isArray(v) ? v.length : typeof v === 'string' ? v.length : v])) }));
  return { ok: true };
};
