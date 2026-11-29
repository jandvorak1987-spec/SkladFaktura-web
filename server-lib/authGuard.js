import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Overení Firebase ID tokenu bez firebase-admin: využívá stejné REST API
// (identitytoolkit accounts:lookup) a stejný Web API key jako zbytek serveru.
// Chrání drahé / citlivé endpointy (Gemini, Nerx, Fio) před anonymním voláním.

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
const TOKEN_CACHE_MAX = 500;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAP_MAX = 2000;

const tokenCache = new Map(); // sha256(idToken) -> { user, expiresAt }
const rateBuckets = new Map(); // `${scope}:${uid}` -> { count, windowStart }

let cachedApiKey = null;
function getFirebaseWebApiKey() {
  if (cachedApiKey) return cachedApiKey;
  const fromEnv = String(process.env.FIREBASE_WEB_API_KEY || '').trim();
  if (fromEnv) {
    cachedApiKey = fromEnv;
    return cachedApiKey;
  }
  const cfgPath = path.resolve(__dirname, '../firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cachedApiKey = String(raw.apiKey || '').trim();
  return cachedApiKey;
}

function getBearerToken(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || '';
  const value = Array.isArray(header) ? header[0] : String(header);
  const match = /^bearer\s+(.+)$/i.exec(value.trim());
  return match ? match[1].trim() : '';
}

function pruneOldest(map, max) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Ověří Firebase ID token z hlavičky Authorization: Bearer <token>.
 * Vrací { uid, email, emailVerified } nebo null (odpověď 401 je už odeslána).
 */
export async function verifyFirebaseUser(req, res) {
  const idToken = getBearerToken(req);
  if (!idToken) {
    res.status(401).json({ error: 'Pro tuto akci se musíte přihlásit.' });
    return null;
  }

  const cacheKey = crypto.createHash('sha256').update(idToken).digest('hex');
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.user;
  }

  let apiKey = '';
  try {
    apiKey = getFirebaseWebApiKey();
  } catch {
    apiKey = '';
  }
  if (!apiKey) {
    console.error('[authGuard] Chybí Firebase Web API key.');
    res.status(500).json({ error: 'Server není správně nakonfigurován.' });
    return null;
  }

  try {
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!resp.ok) {
      res.status(401).json({ error: 'Přihlášení vypršelo nebo je neplatné. Přihlaste se prosím znovu.' });
      return null;
    }
    const data = await resp.json();
    const account = Array.isArray(data?.users) ? data.users[0] : null;
    if (!account?.localId || account.disabled) {
      res.status(401).json({ error: 'Účet není aktivní nebo token není platný.' });
      return null;
    }
    const user = {
      uid: String(account.localId),
      email: String(account.email || ''),
      emailVerified: Boolean(account.emailVerified),
    };
    if (!user.emailVerified) {
      // Stejné pravidlo jako ve firestore.rules: zápisy jen s ověřeným e-mailem.
      res.status(403).json({ error: 'Nejprve ověřte svůj e-mail.' });
      return null;
    }
    tokenCache.set(cacheKey, { user, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
    pruneOldest(tokenCache, TOKEN_CACHE_MAX);
    return user;
  } catch (err) {
    console.error('[authGuard] Ověření tokenu selhalo:', err);
    res.status(503).json({ error: 'Ověření přihlášení se nepodařilo. Zkuste to prosím za chvíli.' });
    return null;
  }
}

/**
 * Jednoduchý limit počtu volání na uživatele a minutu (best effort: na Vercelu
 * je stav jen v rámci jedné instance funkce). Vrací true, pokud smí pokračovat.
 */
export function checkRateLimit(res, uid, scope, maxPerMinute) {
  const key = `${scope}:${uid}`;
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= RATE_WINDOW_MS) {
    rateBuckets.delete(key);
    rateBuckets.set(key, { count: 1, windowStart: now });
    pruneOldest(rateBuckets, RATE_MAP_MAX);
    return true;
  }
  bucket.count += 1;
  if (bucket.count > maxPerMinute) {
    const retryAfter = Math.max(1, Math.ceil((bucket.windowStart + RATE_WINDOW_MS - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Příliš mnoho požadavků. Zkuste to prosím za chvíli.' });
    return false;
  }
  return true;
}

/** Kombinace: ověří přihlášení a aplikuje limit. Vrací uživatele, nebo null (odpověď odeslána). */
export async function requireUser(req, res, { scope, maxPerMinute }) {
  const user = await verifyFirebaseUser(req, res);
  if (!user) return null;
  if (!checkRateLimit(res, user.uid, scope, maxPerMinute)) return null;
  return user;
}
