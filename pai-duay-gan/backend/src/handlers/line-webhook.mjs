import { awsDeps } from './deps.js';
import { httpHandler } from './lambda-adapter.js';
import { handleLineWebhook } from '../agent/webhook.js';
export const handler = httpHandler(awsDeps, handleLineWebhook);
