import { auth } from './firebase';

/**
 * Vrátí hlavičky pro volání chráněných serverových endpointů (/api/ai-stock-import,
 * /api/nerx-categorize, /api/fio-sync). Server ověřuje Firebase ID token přihlášeného uživatele.
 */
export async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Pro tuto akci se musíte přihlásit.');
  }
  const idToken = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
}
