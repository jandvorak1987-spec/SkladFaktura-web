import { handleVatCheckRequest } from '../server-lib/vatCheck.js';
import { requireWorkspaceMember } from '../server-lib/apiAuth.js';

export default async function handler(req, res) {
  if (!(await requireWorkspaceMember(req, res, { endpoint: 'vat-check' }))) return;
  return handleVatCheckRequest(req, res);
}
