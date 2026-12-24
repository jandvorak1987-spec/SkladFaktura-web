import { handleSendEmailRequest } from '../server-lib/emailSender.js';
import { requireWorkspaceMember } from '../server-lib/apiAuth.js';

export default async function handler(req, res) {
  if (!(await requireWorkspaceMember(req, res, { endpoint: 'send-email', limitPerMin: 10 }))) return;
  return handleSendEmailRequest(req, res);
}
