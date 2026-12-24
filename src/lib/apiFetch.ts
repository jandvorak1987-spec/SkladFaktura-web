import { auth } from './firebase';

let currentWorkspaceId: string | null = null;

export function setApiWorkspaceId(id: string | null): void {
  currentWorkspaceId = id && id.trim() ? id.trim() : null;
}

async function buildApiHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  forceRefresh: boolean
): Promise<{ headers: Headers; hasToken: boolean }> {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined)
  );

  let hasToken = false;
  const user = auth.currentUser;
  if (user) {
    try {
      const token = await user.getIdToken(forceRefresh);
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
        hasToken = true;
      }
    } catch {
      // Fallback to request without Authorization header
    }
  }

  if (currentWorkspaceId) {
    headers.set('x-workspace-id', currentWorkspaceId);
  }

  return { headers, hasToken };
}

export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { headers } = await buildApiHeaders(input, init, false);
  const response = await fetch(input, { ...init, headers });

  if (response.status === 401 && auth.currentUser) {
    const { headers: retryHeaders, hasToken } = await buildApiHeaders(input, init, true);
    if (hasToken) {
      return fetch(input, { ...init, headers: retryHeaders });
    }
  }

  return response;
}
