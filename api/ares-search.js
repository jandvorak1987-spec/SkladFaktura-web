import { handleAresSearchRequest } from '../server-lib/invoicePromptAi.js';

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'Metoda není povolena.' });
    return;
  }
  return handleAresSearchRequest(req, res);
}
