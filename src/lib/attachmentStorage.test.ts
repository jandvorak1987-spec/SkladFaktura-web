import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  buildAttachmentCustomMetadata,
  buildExpenseAttachmentPath,
  buildStockInDocumentPath,
  classifyStorageError,
  isAllowedAttachmentMimeType,
  resolveAttachmentMimeType,
  sanitizeAttachmentFileName,
  sanitizePathSegment,
  translateStorageError,
  validateAttachmentFile,
} from './attachmentStorage.ts';

describe('sanitizeAttachmentFileName', () => {
  test('ponechá běžný název souboru s příponou', () => {
    assert.equal(sanitizeAttachmentFileName('faktura-2026-01.pdf'), 'faktura-2026-01.pdf');
    assert.equal(sanitizeAttachmentFileName('účtenka_Alza.jpg'), 'účtenka_Alza.jpg');
  });

  test('odstraní lomítka a path traversal', () => {
    assert.equal(sanitizeAttachmentFileName('../../tajne/faktura.pdf'), 'faktura.pdf');
    assert.equal(sanitizeAttachmentFileName('C:\\Users\\Honza\\doklad.png'), 'doklad.png');
    assert.equal(sanitizeAttachmentFileName('a/b\\c/prijemka.xml'), 'prijemka.xml');
  });

  test('odstraní řídicí znaky a nebezpečné URL znaky', () => {
    assert.equal(sanitizeAttachmentFileName('fak\u0000tura\n\t2026?#%*.pdf'), 'faktura2026.pdf');
    assert.equal(sanitizeAttachmentFileName('soubor\u007f:test"<>|.isdoc'), 'soubor_test.isdoc');
  });

  test('sloučí vícenásobné tečky a ořízne okrajové tečky/mezery', () => {
    assert.equal(sanitizeAttachmentFileName('  ...faktura..2026..pdf  '), 'faktura.2026.pdf');
  });

  test('zachová příponu při zkracování dlouhého názvu', () => {
    const longName = `${'a'.repeat(180)}.pdf`;
    const result = sanitizeAttachmentFileName(longName);
    assert.ok(result.length <= 120, `Délka ${result.length} překračuje 120 znaků`);
    assert.ok(result.endsWith('.pdf'), `Přípona .pdf musí zůstat zachována: ${result}`);
  });

  test('použije fallback pro prázdný nebo neplatný název', () => {
    assert.equal(sanitizeAttachmentFileName(''), 'priloha');
    assert.equal(sanitizeAttachmentFileName('///\\\\\\'), 'priloha');
    assert.equal(sanitizeAttachmentFileName('   ...   '), 'priloha');
    assert.equal(sanitizeAttachmentFileName('\u0000\u001f'), 'priloha');
    assert.equal(sanitizeAttachmentFileName(''), 'priloha');
    assert.equal(sanitizeAttachmentFileName('..', 'doklad.pdf'), 'doklad.pdf');
  });

  test('zachová příponu i pokud základ zmizí po sanitizaci', () => {
    assert.equal(sanitizeAttachmentFileName('.pdf'), 'priloha.pdf');
  });
});

describe('sanitizePathSegment', () => {
  test('ponechá platné ID a nahradí nebezpečné znaky', () => {
    assert.equal(sanitizePathSegment('ws_123-abc', 'workspaceId'), 'ws_123-abc');
    assert.equal(sanitizePathSegment('exp/../01', 'expenseId'), 'exp_01');
  });

  test('vyhodí chybu pro prázdný nebo neplatný segment', () => {
    assert.throws(() => sanitizePathSegment('', 'workspaceId'), /workspaceId/);
    assert.throws(() => sanitizePathSegment('///..///', 'expenseId'), /expenseId/);
    assert.throws(() => sanitizePathSegment('\u0000\n', 'docId'), /docId/);
  });
});

describe('sestavení cest ve Storage', () => {
  test('buildExpenseAttachmentPath vytvoří přesný formát cesty', () => {
    assert.equal(
      buildExpenseAttachmentPath('ws_1', 'exp_42', 'faktura 2026.pdf'),
      'workspaces/ws_1/expense-attachments/exp_42/faktura_2026.pdf'
    );
  });

  test('buildStockInDocumentPath vytvoří přesný formát cesty', () => {
    assert.equal(
      buildStockInDocumentPath('ws_1', 'doc_99', '../dodak/prijemka.isdoc'),
      'workspaces/ws_1/stockin-documents/doc_99/prijemka.isdoc'
    );
  });

  test('vyhodí chybu při chybějícím ID workspace nebo dokladu', () => {
    assert.throws(() => buildExpenseAttachmentPath('', 'exp_1', 'a.pdf'));
    assert.throws(() => buildExpenseAttachmentPath('ws_1', '', 'a.pdf'));
    assert.throws(() => buildStockInDocumentPath('ws_1', '   ', 'a.pdf'));
  });
});

describe('MIME typy, validace a metadata', () => {
  test('resolveAttachmentMimeType doplní typ podle přípony u octet-stream/prázdného typu', () => {
    assert.equal(resolveAttachmentMimeType('', 'doklad.pdf'), 'application/pdf');
    assert.equal(resolveAttachmentMimeType('application/octet-stream', 'faktura.isdoc'), 'application/xml');
    assert.equal(resolveAttachmentMimeType('', 'foto.JPG'), 'image/jpeg');
    assert.equal(resolveAttachmentMimeType('image/png; charset=binary', 'scan.png'), 'image/png');
  });

  test('isAllowedAttachmentMimeType povolí PDF, rastrové obrázky a XML/ISDOC', () => {
    assert.equal(isAllowedAttachmentMimeType('application/pdf', 'a.pdf'), true);
    assert.equal(isAllowedAttachmentMimeType('image/jpeg', 'a.jpg'), true);
    assert.equal(isAllowedAttachmentMimeType('image/webp', 'a.webp'), true);
    assert.equal(isAllowedAttachmentMimeType('application/xml', 'a.xml'), true);
    assert.equal(isAllowedAttachmentMimeType('text/xml', 'a.xml'), true);
    assert.equal(isAllowedAttachmentMimeType('application/octet-stream', 'a.isdoc'), true);
    assert.equal(isAllowedAttachmentMimeType('application/x-isdoc+xml', 'a.isdoc'), true);
  });

  test('isAllowedAttachmentMimeType odmítne nepovolené typy včetně SVG', () => {
    assert.equal(isAllowedAttachmentMimeType('image/svg+xml', 'evil.svg'), false);
    assert.equal(isAllowedAttachmentMimeType('application/javascript', 'x.js'), false);
    assert.equal(isAllowedAttachmentMimeType('application/x-msdownload', 'x.exe'), false);
    assert.equal(isAllowedAttachmentMimeType('text/plain', 'poznamka.txt'), false);
  });

  test('validateAttachmentFile kontroluje prázdný soubor a limit 25 MB', () => {
    const empty = validateAttachmentFile(0, 'application/pdf', 'a.pdf');
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.error.kind, 'size');

    const tooBig = validateAttachmentFile(MAX_ATTACHMENT_SIZE_BYTES + 1, 'application/pdf', 'a.pdf');
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.equal(tooBig.error.kind, 'size');

    const ok = validateAttachmentFile(MAX_ATTACHMENT_SIZE_BYTES, 'application/octet-stream', 'a.isdoc');
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.mimeType, 'application/xml');
  });

  test('buildAttachmentCustomMetadata převede hodnoty na řetězce a odstraní řídicí znaky', () => {
    const meta = buildAttachmentCustomMetadata(
      {
        documentNumber: 'FV-2026\n01',
        supplierName: ' Dodavatel s.r.o. ',
        createdAtMs: 1735000000000,
      },
      'application/pdf'
    );
    assert.deepEqual(meta, {
      documentNumber: 'FV-202601',
      supplierName: 'Dodavatel s.r.o.',
      mimeType: 'application/pdf',
      createdAtMs: '1735000000000',
    });
  });
});

describe('klasifikace a překlad chyb Storage do češtiny', () => {
  test('rozpozná permission chyby', () => {
    assert.equal(classifyStorageError({ code: 'storage/unauthorized' }), 'permission');
    assert.match(translateStorageError({ code: 'storage/unauthorized' }), /oprávnění/i);
    assert.match(translateStorageError({ code: 'storage/unauthenticated' }), /přihlásit/i);
  });

  test('rozpozná not-found chyby', () => {
    assert.equal(classifyStorageError({ code: 'storage/object-not-found' }), 'not-found');
    assert.match(translateStorageError({ code: 'storage/object-not-found' }), /nebyla.*nalezena/i);
    assert.match(translateStorageError({ code: 'storage/bucket-not-found' }), /bucket/i);
  });

  test('rozpozná offline a síťové chyby', () => {
    assert.equal(classifyStorageError({ code: 'storage/retry-limit-exceeded' }), 'offline');
    assert.equal(classifyStorageError(new Error('Failed to fetch')), 'offline');
    assert.match(translateStorageError({ code: 'storage/network-failed' }), /připojení/i);
  });

  test('rozpozná quota a canceled chyby', () => {
    assert.equal(classifyStorageError({ code: 'storage/quota-exceeded' }), 'quota');
    assert.match(translateStorageError({ code: 'storage/quota-exceeded' }), /kvóta/i);
    assert.equal(classifyStorageError({ code: 'storage/canceled' }), 'canceled');
  });
});
