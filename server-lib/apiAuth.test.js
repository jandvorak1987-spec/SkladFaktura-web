// Spuštění: node --test server-lib/apiAuth.test.js
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  ApiAuthError,
  FIREBASE_PROJECT_ID,
  createCertLoader,
  parseMaxAgeMs,
  verifyFirebaseIdToken,
  requireWorkspaceMember,
  checkRateLimit,
  _resetApiAuthStateForTests,
} from './apiAuth.js';
import { validateAiDocumentInput } from './aiInputLimits.js';
import { parseRecipients } from './emailSender.js';

// ---------------------------------------------------------------------------
// Testovací klíče a pomocné funkce
// ---------------------------------------------------------------------------
const KID = 'test-kid-1';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
// crypto.createPublicKey přijímá X.509 certifikát (produkce) i SPKI PEM (zde).
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' });

const NOW = 1_800_000_000;
const nowSec = () => NOW;

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function validPayload(overrides = {}) {
  return {
    iss: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
    aud: FIREBASE_PROJECT_ID,
    auth_time: NOW - 100,
    user_id: 'uid-123',
    sub: 'uid-123',
    iat: NOW - 60,
    exp: NOW + 3000,
    email: 'tester@example.com',
    ...overrides,
  };
}

function signToken(payload, { kid = KID, alg = 'RS256', key = privateKey } = {}) {
  const head = b64url({ alg, kid, typ: 'JWT' });
  const body = b64url(payload);
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

function mockCertFetcher(certs = { [KID]: PUBLIC_PEM }, cacheControl = 'public, max-age=3600') {
  const fetcher = async () => {
    fetcher.calls += 1;
    return { status: 200, headers: { 'cache-control': cacheControl }, body: JSON.stringify(certs) };
  };
  fetcher.calls = 0;
  return fetcher;
}

function verifyOpts(fetcher = mockCertFetcher()) {
  return { getCerts: createCertLoader(fetcher), nowSec };
}

async function expectStatus(promise, status) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ApiAuthError, `čekána ApiAuthError, přišlo ${err}`);
    assert.equal(err.status, status);
    return true;
  });
}

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
  };
}

function mockReq({ token = 'tok', workspaceId = 'ws1', body, query } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (workspaceId !== null) headers['x-workspace-id'] = workspaceId;
  return { method: 'POST', url: '/api/test', headers, body, query };
}

const okVerify = async () => ({ sub: 'uid-1', email: 'a@b.cz' });
const okMember = async () => ({ ok: true });

// ---------------------------------------------------------------------------
// verifyFirebaseIdToken
// ---------------------------------------------------------------------------
describe('verifyFirebaseIdToken', () => {
  test('platný token podepsaný testovacím klíčem je přijat', async () => {
    const payload = await verifyFirebaseIdToken(signToken(validPayload()), verifyOpts());
    assert.equal(payload.sub, 'uid-123');
    assert.equal(payload.email, 'tester@example.com');
  });

  test('token bez podpisu je odmítnut', async () => {
    const [h, p] = signToken(validPayload()).split('.');
    await expectStatus(verifyFirebaseIdToken(`${h}.${p}.`, verifyOpts()), 401);
    await expectStatus(verifyFirebaseIdToken(`${h}.${p}`, verifyOpts()), 401);
  });

  test('alg "none" je odmítnut', async () => {
    const token = `${b64url({ alg: 'none', kid: KID })}.${b64url(validPayload())}.x`;
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('token podepsaný cizím klíčem je odmítnut', async () => {
    const token = signToken(validPayload(), { key: other.privateKey });
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('pozměněný payload (podpis nesedí) je odmítnut', async () => {
    const [h, , s] = signToken(validPayload()).split('.');
    const forged = `${h}.${b64url(validPayload({ sub: 'attacker' }))}.${s}`;
    await expectStatus(verifyFirebaseIdToken(forged, verifyOpts()), 401);
  });

  test('neznámý kid je odmítnut', async () => {
    const token = signToken(validPayload(), { kid: 'unknown' });
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('špatný aud je odmítnut', async () => {
    const token = signToken(validPayload({ aud: 'jiny-projekt' }));
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('špatný iss je odmítnut', async () => {
    const token = signToken(validPayload({ iss: 'https://securetoken.google.com/jiny-projekt' }));
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('expirovaný token je odmítnut', async () => {
    const token = signToken(validPayload({ exp: NOW - 1, iat: NOW - 3700 }));
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('iat v budoucnosti (nad toleranci) je odmítnut', async () => {
    const token = signToken(validPayload({ iat: NOW + 3600, exp: NOW + 7200 }));
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('prázdné sub je odmítnuto', async () => {
    const token = signToken(validPayload({ sub: '' }));
    await expectStatus(verifyFirebaseIdToken(token, verifyOpts()), 401);
  });

  test('nesmyslný token je odmítnut', async () => {
    await expectStatus(verifyFirebaseIdToken('abc', verifyOpts()), 401);
    await expectStatus(verifyFirebaseIdToken('', verifyOpts()), 401);
    await expectStatus(verifyFirebaseIdToken(undefined, verifyOpts()), 401);
  });

  test('nedostupné certifikáty = 503', async () => {
    const failing = async () => {
      throw new Error('ECONNRESET');
    };
    await expectStatus(
      verifyFirebaseIdToken(signToken(validPayload()), { getCerts: createCertLoader(failing), nowSec }),
      503
    );
  });

  test('certifikáty se cachují podle max-age', async () => {
    let nowMs = 1_000_000;
    const fetcher = mockCertFetcher(undefined, 'public, max-age=100');
    const getCerts = createCertLoader(fetcher, () => nowMs);
    await getCerts();
    await getCerts();
    assert.equal(fetcher.calls, 1);
    nowMs += 101_000;
    await getCerts();
    assert.equal(fetcher.calls, 2);
  });

  test('parseMaxAgeMs', () => {
    assert.equal(parseMaxAgeMs('public, max-age=19045, must-revalidate'), 19_045_000);
    assert.equal(parseMaxAgeMs(undefined), 60 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// requireWorkspaceMember
// ---------------------------------------------------------------------------
describe('requireWorkspaceMember', () => {
  beforeEach(() => _resetApiAuthStateForTests());

  test('chybí Authorization = 401', async () => {
    const res = mockRes();
    const r = await requireWorkspaceMember(mockReq({ token: null }), res, {
      verifyToken: okVerify,
      checkMembership: okMember,
    });
    assert.equal(r, null);
    assert.equal(res.statusCode, 401);
    assert.match(res.body.error, /přihlásit/);
  });

  test('Authorization bez Bearer = 401', async () => {
    const req = mockReq();
    req.headers.authorization = 'Basic abc';
    const res = mockRes();
    assert.equal(await requireWorkspaceMember(req, res, { verifyToken: okVerify, checkMembership: okMember }), null);
    assert.equal(res.statusCode, 401);
  });

  test('chybí workspaceId = 400', async () => {
    const res = mockRes();
    const r = await requireWorkspaceMember(mockReq({ workspaceId: null }), res, {
      verifyToken: okVerify,
      checkMembership: okMember,
    });
    assert.equal(r, null);
    assert.equal(res.statusCode, 400);
  });

  test('neplatný workspaceId (lomítko) = 400', async () => {
    const res = mockRes();
    await requireWorkspaceMember(mockReq({ workspaceId: '../users/x' }), res, {
      verifyToken: okVerify,
      checkMembership: okMember,
    });
    assert.equal(res.statusCode, 400);
  });

  test('workspaceId z body a z query jako fallback', async () => {
    let seen = [];
    const checkMembership = async (ws) => {
      seen.push(ws);
      return { ok: true };
    };
    const r1 = await requireWorkspaceMember(
      mockReq({ workspaceId: null, body: { workspaceId: 'wsBody' } }),
      mockRes(),
      { verifyToken: okVerify, checkMembership }
    );
    const r2 = await requireWorkspaceMember(
      mockReq({ workspaceId: null, query: { workspaceId: 'wsQuery' } }),
      mockRes(),
      { verifyToken: okVerify, checkMembership }
    );
    assert.equal(r1.workspaceId, 'wsBody');
    assert.equal(r2.workspaceId, 'wsQuery');
    assert.deepEqual(seen, ['wsBody', 'wsQuery']);
  });

  test('hlavička má přednost před body', async () => {
    const r = await requireWorkspaceMember(
      mockReq({ workspaceId: 'wsHeader', body: { workspaceId: 'wsBody' } }),
      mockRes(),
      { verifyToken: okVerify, checkMembership: okMember }
    );
    assert.equal(r.workspaceId, 'wsHeader');
  });

  test('neplatný token = 401 bez interních detailů', async () => {
    const res = mockRes();
    const verifyToken = async () => {
      throw new ApiAuthError(401, 'x');
    };
    await requireWorkspaceMember(mockReq(), res, { verifyToken, checkMembership: okMember });
    assert.equal(res.statusCode, 401);
    assert.doesNotMatch(res.body.error, /aud|iss|kid|securetoken/i);
  });

  test('skutečné ověření tokenu s mock certifikáty projde až k členství', async () => {
    const opts = verifyOpts();
    const token = signToken(validPayload());
    const res = mockRes();
    const r = await requireWorkspaceMember(mockReq({ token }), res, {
      verifyToken: (t) => verifyFirebaseIdToken(t, opts),
      checkMembership: okMember,
    });
    assert.deepEqual(r, { uid: 'uid-123', email: 'tester@example.com', workspaceId: 'ws1' });
  });

  test('nečlen (Firestore 403/404) = 403', async () => {
    const res = mockRes();
    await requireWorkspaceMember(mockReq(), res, {
      verifyToken: okVerify,
      checkMembership: async () => ({ ok: false, status: 403 }),
    });
    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /nemáte přístup/);
  });

  test('síťová chyba při kontrole členství = 503', async () => {
    const res = mockRes();
    await requireWorkspaceMember(mockReq(), res, {
      verifyToken: okVerify,
      checkMembership: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    assert.equal(res.statusCode, 503);
    assert.doesNotMatch(res.body.error, /ENOTFOUND/);
  });

  test('člen projde a vrátí uid/e-mail/workspace', async () => {
    const res = mockRes();
    const r = await requireWorkspaceMember(mockReq(), res, { verifyToken: okVerify, checkMembership: okMember });
    assert.deepEqual(r, { uid: 'uid-1', email: 'a@b.cz', workspaceId: 'ws1' });
    assert.equal(res.body, undefined);
  });

  test('rate limit: 11. požadavek na send-email do minuty = 429 s Retry-After', async () => {
    const opts = {
      endpoint: 'send-email',
      limitPerMin: 10,
      verifyToken: okVerify,
      checkMembership: okMember,
      nowMs: () => 5_000_000,
    };
    for (let i = 0; i < 10; i++) {
      assert.ok(await requireWorkspaceMember(mockReq(), mockRes(), opts), `požadavek ${i + 1}`);
    }
    const res = mockRes();
    assert.equal(await requireWorkspaceMember(mockReq(), res, opts), null);
    assert.equal(res.statusCode, 429);
    assert.ok(Number(res.headers['retry-after']) >= 1);

    // Jiný endpoint má vlastní počítadlo.
    assert.ok(await requireWorkspaceMember(mockReq(), mockRes(), { ...opts, endpoint: 'vat-check', limitPerMin: 60 }));
  });
});

describe('checkRateLimit', () => {
  beforeEach(() => _resetApiAuthStateForTests());

  test('výchozí limit 60/min a reset po minutě', () => {
    const t0 = 10_000_000;
    for (let i = 0; i < 60; i++) assert.equal(checkRateLimit('ep|u', 60, t0).allowed, true);
    const blocked = checkRateLimit('ep|u', 60, t0 + 1000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSec, 59);
    assert.equal(checkRateLimit('ep|jiny', 60, t0).allowed, true);
    assert.equal(checkRateLimit('ep|u', 60, t0 + 60_000).allowed, true);
  });
});

// ---------------------------------------------------------------------------
// Limity vstupů (send-email, AI importy)
// ---------------------------------------------------------------------------
describe('limity vstupů', () => {
  test('send-email: max 10 příjemců, validace adres', () => {
    assert.deepEqual(parseRecipients('a@b.cz').recipients, ['a@b.cz']);
    assert.deepEqual(parseRecipients('a@b.cz, c@d.cz; e@f.cz').recipients, ['a@b.cz', 'c@d.cz', 'e@f.cz']);
    const ten = Array.from({ length: 10 }, (_, i) => `u${i}@x.cz`);
    assert.equal(parseRecipients(ten).recipients.length, 10);
    assert.match(parseRecipients([...ten, 'u10@x.cz']).error, /nejvýše 10/);
    assert.ok(parseRecipients('').error);
    assert.ok(parseRecipients('neplatna-adresa').error);
    assert.ok(parseRecipients('a@b.cz\r\nBcc: x@y.cz').error);
  });

  test('AI importy: limit textu, velikosti souboru a typu', () => {
    assert.equal(validateAiDocumentInput({ rawText: 'faktura' }), null);
    assert.equal(validateAiDocumentInput({ base64Data: 'QUJD', mimeType: 'application/pdf' }), null);
    assert.equal(validateAiDocumentInput({ rawText: 'x'.repeat(100_001) }).status, 413);
    assert.equal(
      validateAiDocumentInput({ base64Data: 'A'.repeat(14 * 1024 * 1024), mimeType: 'image/jpeg' }).status,
      413
    );
    assert.equal(validateAiDocumentInput({ base64Data: 'QUJD', mimeType: 'bad type' }).status, 400);
  });
});
