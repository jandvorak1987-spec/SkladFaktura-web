import { handleAresSearchRequest } from '../server-lib/invoicePromptAi.js';
import { requireWorkspaceMember } from '../server-lib/apiAuth.js';

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'Metoda není povolena.' });
    return;
  }
  if (!(await requireWorkspaceMember(req, res, { endpoint: 'ares-search' }))) return;
  return handleAresSearchRequest(req, res);
}
