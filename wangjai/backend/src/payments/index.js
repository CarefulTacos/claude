import { staticPromptpay } from './static-promptpay.js';
import { opnProvider } from './opn.js';

export function makeProviders({ secrets, fetchImpl = fetch }) {
  return {
    static_promptpay: staticPromptpay(),
    opn: opnProvider({ getSecretKey: async () => (await secrets.opn()).SECRET_KEY, fetchImpl }),
  };
}

export function providerFor(deps, settings) {
  return deps.providers[settings.payment_provider] || deps.providers.static_promptpay;
}
