// Assure voice calls behind one small interface, so the escalation logic never depends on a phone provider.
//   caller.call({ to, lang, purpose, ref }) -> { ok, status: 'placed' | 'skipped' | 'failed', contact_id?, provider }
// Providers:
//   'none'    (default) log only: nothing is dialled; the owner sees "ไม่ได้โทรจริง" in the timeline.
//   'connect' Amazon Connect StartOutboundVoiceContact. The contact flow (built in the Connect console) speaks the
//             message with Amazon Polly and may offer "กด 1 ถ้าสบายดี". IDs are not secret: they come from settings
//             (admin → Assure → การโทร) and can be overridden by env (CONNECT_INSTANCE_ID, CONNECT_CONTACT_FLOW_ID,
//             CONNECT_SOURCE_PHONE). IAM allows the call only for the instance named at deploy time.
// The answer ("pressed 1") is not read back yet: a call is "placed", and the ladder keeps going until someone
// replies on LINE, a contact confirms, or the owner closes the incident.

export const CALLER_PROVIDERS = ['none', 'connect'];

/** Thai mobile/landline → E.164 (+66…). Returns '' when it does not look like a Thai number. */
export function toE164(phone) {
  const d = String(phone || '').replace(/[^\d+]/g, '');
  if (/^\+66\d{8,9}$/.test(d)) return d;
  if (/^0\d{8,9}$/.test(d)) return '+66' + d.slice(1);
  return '';
}

export function connectConfig(settings = {}, env = {}) {
  return {
    instanceId: env.CONNECT_INSTANCE_ID || settings.connect_instance_id || '',
    contactFlowId: env.CONNECT_CONTACT_FLOW_ID || settings.connect_contact_flow_id || '',
    sourcePhone: env.CONNECT_SOURCE_PHONE || settings.connect_source_phone || '',
  };
}

/**
 * @param settings  loaded settings (assure_caller, connect_*)
 * @param env       process env (overrides)
 * @param startOutbound  async (params) => ({ ContactId }) — the Connect SDK call, injected (deps.connectStart)
 */
export function makeCaller(settings = {}, env = {}, startOutbound = null) {
  const provider = CALLER_PROVIDERS.includes(settings.assure_caller) ? settings.assure_caller : 'none';
  if (provider === 'connect') {
    const cfg = connectConfig(settings, env);
    return {
      provider,
      async call({ to, lang = 'th', purpose = 'checkin', ref = '' }) {
        const dest = toE164(to);
        if (!dest) return { ok: false, status: 'failed', provider, error: 'bad number' };
        if (!cfg.instanceId || !cfg.contactFlowId || !cfg.sourcePhone || !startOutbound) {
          return { ok: false, status: 'failed', provider, error: 'Amazon Connect not configured' };
        }
        try {
          const r = await startOutbound({
            InstanceId: cfg.instanceId, ContactFlowId: cfg.contactFlowId, SourcePhoneNumber: cfg.sourcePhone, DestinationPhoneNumber: dest,
            // Attributes the contact flow reads to pick the spoken message. No names, no health data.
            Attributes: { lang: lang === 'en' ? 'en' : 'th', purpose: String(purpose).slice(0, 20), ref: String(ref).slice(0, 40) },
          });
          return { ok: true, status: 'placed', provider, contact_id: r && r.ContactId ? r.ContactId : '' };
        } catch (err) {
          console.warn('Connect call failed', err && err.name);
          return { ok: false, status: 'failed', provider, error: (err && err.name) || 'error' };
        }
      },
    };
  }
  return {
    provider: 'none',
    async call({ to, purpose = 'checkin', ref = '' }) {
      console.log('[assure call: provider none]', purpose, ref, toE164(to) ? 'number ok' : 'no number');
      return { ok: true, status: 'skipped', provider: 'none' };
    },
  };
}
