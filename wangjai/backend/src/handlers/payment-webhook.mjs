import { awsDeps } from './deps.js';
import { httpHandler } from './lambda-adapter.js';
import { handlePaymentWebhook } from '../payments/webhook.js';
export const handler = httpHandler(awsDeps, handlePaymentWebhook);
