import { handleAiExpenseImportRequest } from '../server-lib/expenseAiImport.js';
import { requireWorkspaceMember } from '../server-lib/apiAuth.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Metoda není povolena.' });
    return;
  }
  if (!(await requireWorkspaceMember(req, res, { endpoint: 'ai-expense-import' }))) return;
  return handleAiExpenseImportRequest(req, res);
}
