import { handleAiInvoicePromptRequest } from '../server-lib/invoicePromptAi.js';
import { requireWorkspaceMember } from '../server-lib/apiAuth.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Metoda není povolena.' });
    return;
  }
  if (!(await requireWorkspaceMember(req, res, { endpoint: 'ai-invoice-prompt' }))) return;
  return handleAiInvoicePromptRequest(req, res);
}
