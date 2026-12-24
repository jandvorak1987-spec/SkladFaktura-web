// Serverová autentizace API: ověření Firebase ID tokenu + kontrola členství ve workspace.
// Bez externích závislostí (jen node:crypto a node:https).
import crypto from 'node:crypto';
import https from 'node:https';

export const FIREBASE_PROJECT_ID = 'gen-lang-client-0311793273';
export const FIRESTORE_DATABASE_ID =
  'ai-studio-android-skladfak-22914057-061f-49e4-b795-36f08ccd24cb';
const CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const EXPECTED_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const CLOCK_SKEW_SEC = 300;
const DEFAULT_CERT_TTL_MS = 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 8000;

export const DEFAULT_RATE_LIMIT_PER_MIN = 60;
const MEMBERSHIP_CACHE_TTL_MS = 60 * 1000;
const WORKSPACE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const MSG = {
  noToken: 'Pro tuto akci se musíte přihlásit.',
  badToken: 'Přihlášení vypršelo nebo je neplatné. Přihlaste se prosím znovu.',
  noWorkspace: 'Chybí nebo je neplatná identifikace pracovního prostoru.',
  forbidden: 'K tomuto pracovnímu prostoru nemáte přístup.',
  unavailable: 'Ověření přístupu je dočasně nedostupné. Zkuste to prosím za chvíli.',
  rateLimited: 'Příliš mnoho požadavků. Zkuste to prosím za chvíli znovu.',
};

export class ApiAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiAuthError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// HTTP helper (node:https)
// ---------------------------------------------------------------------------
function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: HTTP_TIMEOUT_MS }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () =>
        resolve({
          status: resp.statusCode || 0,
          headers: resp.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
      resp.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Certifikáty Google (cache podle Cache-Control max-age)
// ---------------------------------------------------------------------------
export function parseMaxAgeMs(cacheControl) {
  const m = String(cacheControl || '').match(/max-age=(\d+)/i);
  return m ? Number(m[1]) * 1000 : DEFAULT_CERT_TTL_MS;
}

/**
 * Vytvoří loader certifikátů s cache. `fetcher()` vrací { status, headers, body }.
 * V testech se podstrčí mock fetcher.
 */
export function createCertLoader(fetcher = () => httpsGet(CERTS_URL), now = () => Date.now()) {
  let cached = null; // { certs, expiresAt }
  let inFlight = null;
  return async function getCerts() {
    if (cached && cached.expiresAt > now()) return cached.certs;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const resp = await fetcher();
        if (resp.status !== 200) throw new Error(`certs HTTP ${resp.status}`);
        const certs = JSON.parse(resp.body);
        if (!certs || typeof certs !== 'object') throw new Error('certs: invalid body');
        const cc = resp.headers?.['cache-control'] ?? resp.headers?.['Cache-Control'];
        cached = { certs, expiresAt: now() + parseMaxAgeMs(cc) };
        return certs;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

const defaultGetCerts = createCertLoader();

// ---------------------------------------------------------------------------
// Ověření Firebase ID tokenu (RS256)
// ---------------------------------------------------------------------------
function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Ověří Firebase ID token. Vrací payload, jinak hodí ApiAuthError(401).
 * @param {string} token
 * @param {{ getCerts?: () => Promise<Record<string,string>>, nowSec?: () => number }} [opts]
 */
export async function verifyFirebaseIdToken(token, opts = {}) {
  const getCerts = opts.getCerts || defaultGetCerts;
  const nowSec = opts.nowSec ? opts.nowSec() : Math.floor(Date.now() / 1000);
  const fail = () => new ApiAuthError(401, MSG.badToken);

  if (typeof token !== 'string' || token.length > 8192) throw fail();
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) throw fail();

  let header;
  let payload;
  try {
    header = b64urlJson(parts[0]);
    payload = b64urlJson(parts[1]);
  } catch {
    throw fail();
  }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw fail();
  }

  let certs;
  try {
    certs = await getCerts();
  } catch {
    throw new ApiAuthError(503, MSG.unavailable);
  }
  const pem = certs[header.kid];
  if (!pem) throw fail();

  let valid = false;
  try {
    const key = crypto.createPublicKey(pem);
    valid = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      key,
      Buffer.from(parts[2], 'base64url')
    );
  } catch {
    valid = false;
  }
  if (!valid) throw fail();

  if (!payload || typeof payload !== 'object') throw fail();
  if (payload.aud !== FIREBASE_PROJECT_ID) throw fail();
  if (payload.iss !== EXPECTED_ISSUER) throw fail();
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) throw fail();
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + CLOCK_SKEW_SEC) throw fail();
  if (payload.auth_time !== undefined) {
    if (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + CLOCK_SKEW_SEC) {
      throw fail();
    }
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) throw fail();

  return payload;
}

// ---------------------------------------------------------------------------
// Kontrola členství přes Firestore REST (vyhodnotí ji security rules)
// ---------------------------------------------------------------------------
async function fetchWorkspaceDoc(databaseId, workspaceId, idToken) {
  const url =
    `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}` +
    `/databases/${databaseId}/documents/workspaces/${encodeURIComponent(workspaceId)}` +
    '?mask.fieldPaths=memberEmails';
  return httpsGet(url, { Authorization: `Bearer ${idToken}`, Accept: 'application/json' });
}

export async function checkWorkspaceMembershipViaFirestore(workspaceId, idToken) {
  let resp;
  try {
    resp = await fetchWorkspaceDoc(FIRESTORE_DATABASE_ID, workspaceId, idToken);
  } catch {
    return { ok: false, status: 503 };
  }
  if (resp.status === 200) return { ok: true };
  if (resp.status === 401) return { ok: false, status: 401 };
  if (resp.status === 403 || resp.status === 404) {
    // Pravidla pojmenované DB vyžadují ověřený e-mail. Honza rozhodl, že
    // stačí členství, proto záloha přes zrcadlo členů v (default) DB,
    // jehož pravidla ověřený e-mail nevyžadují.
    try {
      const mirror = await fetchWorkspaceDoc('(default)', workspaceId, idToken);
      if (mirror.status === 200) return { ok: true };
      if (mirror.status === 401) return { ok: false, status: 401 };
      if (mirror.status === 403 || mirror.status === 404) return { ok: false, status: 403 };
      return { ok: false, status: 503 };
    } catch {
      return { ok: false, status: 503 };
    }
  }
  return { ok: false, status: 503 };
}

// Krátká cache kladných výsledků, ať každý požadavek nestojí čtení Firestore.
const membershipCache = new Map(); // key -> expiresAt

// ---------------------------------------------------------------------------
// Rate limit (pevné minutové okno, v paměti instance)
// ---------------------------------------------------------------------------
const rateBuckets = new Map(); // key -> { windowStart, count }

export function checkRateLimit(key, limitPerMin, nowMs = Date.now()) {
  const windowMs = 60 * 1000;
  let bucket = rateBuckets.get(key);
  if (!bucket || nowMs - bucket.windowStart >= windowMs) {
    bucket = { windowStart: nowMs, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 5000) {
    for (const [k, b] of rateBuckets) {
      if (nowMs - b.windowStart >= windowMs) rateBuckets.delete(k);
    }
  }
  if (bucket.count > limitPerMin) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.windowStart + windowMs - nowMs) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function _resetApiAuthStateForTests() {
  rateBuckets.clear();
  membershipCache.clear();
}

// ---------------------------------------------------------------------------
// Middleware pro handlery
// ---------------------------------------------------------------------------
function headerValue(req, name) {
  const raw = req.headers?.[name] ?? req.headers?.[name.toLowerCase()];
  return Array.isArray(raw) ? String(raw[0] || '') : String(raw || '');
}

function bodyWorkspaceId(req) {
  // Body jen pokud už je načtené jako objekt (Vercel/Express jej parsují samy).
  const b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b) && typeof b.workspaceId === 'string') {
    return b.workspaceId;
  }
  return '';
}

function queryWorkspaceId(req) {
  const q = req.query?.workspaceId;
  return Array.isArray(q) ? String(q[0] || '') : String(q || '');
}

function sendError(res, status, message) {
  res.status(status).json({ error: message });
}

/**
 * Ověří Bearer token a členství ve workspace. Při neúspěchu sama odešle odpověď a vrátí null.
 * Při úspěchu vrací { uid, email, workspaceId }.
 *
 * @param {object} req
 * @param {object} res
 * @param {{
 *   endpoint?: string,
 *   limitPerMin?: number,
 *   verifyToken?: (token: string) => Promise<object>,
 *   checkMembership?: (workspaceId: string, token: string) => Promise<{ok: boolean, status?: number}>,
 *   nowMs?: () => number,
 * }} [opts]
 */
export async function requireWorkspaceMember(req, res, opts = {}) {
  const endpoint = opts.endpoint || String(req.url || '').split('?')[0] || 'api';
  const limitPerMin = opts.limitPerMin || DEFAULT_RATE_LIMIT_PER_MIN;
  const verifyToken = opts.verifyToken || verifyFirebaseIdToken;
  const checkMembership = opts.checkMembership || checkWorkspaceMembershipViaFirestore;
  const nowMs = opts.nowMs ? opts.nowMs() : Date.now();

  const authHeader = headerValue(req, 'authorization').trim();
  const m = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!m) {
    sendError(res, 401, MSG.noToken);
    return null;
  }
  const token = m[1];

  const workspaceId = (
    headerValue(req, 'x-workspace-id') ||
    bodyWorkspaceId(req) ||
    queryWorkspaceId(req)
  ).trim();
  if (!workspaceId || !WORKSPACE_ID_REGEX.test(workspaceId)) {
    sendError(res, 400, MSG.noWorkspace);
    return null;
  }

  let payload;
  try {
    payload = await verifyToken(token);
  } catch (err) {
    const status = err instanceof ApiAuthError ? err.status : 401;
    sendError(res, status, status === 503 ? MSG.unavailable : MSG.badToken);
    return null;
  }
  const uid = String(payload?.sub || payload?.user_id || '');
  if (!uid) {
    sendError(res, 401, MSG.badToken);
    return null;
  }

  const rl = checkRateLimit(`${endpoint}|${uid}`, limitPerMin, nowMs);
  if (!rl.allowed) {
    res.setHeader?.('Retry-After', String(rl.retryAfterSec));
    sendError(res, 429, MSG.rateLimited);
    return null;
  }

  const cacheKey = `${uid}|${workspaceId}`;
  const cachedUntil = membershipCache.get(cacheKey);
  if (!(cachedUntil && cachedUntil > nowMs)) {
    let result;
    try {
      result = await checkMembership(workspaceId, token);
    } catch {
      result = { ok: false, status: 503 };
    }
    if (!result?.ok) {
      const status = result?.status || 403;
      const msg = status === 401 ? MSG.badToken : status === 503 ? MSG.unavailable : MSG.forbidden;
      sendError(res, status, msg);
      return null;
    }
    membershipCache.set(cacheKey, nowMs + MEMBERSHIP_CACHE_TTL_MS);
    if (membershipCache.size > 5000) {
      for (const [k, exp] of membershipCache) if (exp <= nowMs) membershipCache.delete(k);
    }
  }

  return { uid, email: typeof payload.email === 'string' ? payload.email : '', workspaceId };
}
