import { handleVatCheckRequest } from '../server-lib/vatCheck.js';

export default async function handler(req, res) {
  return handleVatCheckRequest(req, res);
}
