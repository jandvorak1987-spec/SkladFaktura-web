import { handleSendEmailRequest } from '../server-lib/emailSender.js';

export default async function handler(req, res) {
  return handleSendEmailRequest(req, res);
}
