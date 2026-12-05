import { awsDeps } from './deps.js';
import { httpHandler } from './lambda-adapter.js';
import { handlePublic } from '../routes/public.js';
export const handler = httpHandler(awsDeps, handlePublic);
