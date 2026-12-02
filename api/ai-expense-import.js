import { handleAiExpenseImportRequest } from '../server-lib/expenseAiImport.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Metoda není povolena.' });
    return;
  }
  return handleAiExpenseImportRequest(req, res);
}
