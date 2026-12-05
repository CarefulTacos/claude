import { awsDeps } from './deps.js';
import { httpHandler } from './lambda-adapter.js';
import { handleAdmin } from '../routes/admin.js';
export const handler = httpHandler(awsDeps, handleAdmin);
