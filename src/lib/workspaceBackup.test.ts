import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { Timestamp } from 'firebase/firestore';
import { buildZipUint8Array } from './zipBuilder.ts';
import {
  BACKUP_COLLECTIONS,
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  IMPORT_BATCH_SIZE,
  attachmentPath,
  buildBackupZipEntries,
  buildImportPlan,
  buildManifest,
  chunk,
  deserializeDocData,
  emptyCollections,
  parseBackupBytes,
  retargetDocData,
  serializeDocData,
  serializeValue,
  validateBackupPayload,
  type BackupAttachmentEntry,
  type BackupCollectionName,
  type BackupPayload,
  type ExistingAttachmentInfo,
  type FirestoreValueFactory,
} from './workspaceBackup.ts';

const realFactory: FirestoreValueFactory = {
  timestamp: (s, n) => new Timestamp(s, n),
};

function emptyExisting(): Record<BackupCollectionName, Set<string>> {
  return Object.fromEntries(BACKUP_COLLECTIONS.map((c) => [c, new Set<string>()])) as Record<
    BackupCollectionName,
    Set<string>
  >;
}

function noAttachments(): ExistingAttachmentInfo {
  return { expense: new Map(), stockIn: new Map() };
}

function payloadFixture(overrides: { attachments?: BackupAttachmentEntry[] } = {}): BackupPayload {
  const collections = emptyCollections();
  collections.clients = [
    {
      id: 'client_a',
      data: {
        workspaceId: 'ws_src',
        name: 'Alfa s.r.o.',
        memberEmails: ['honza@example.cz', 'kolega@example.cz'],
      },
    },
    {
      id: 'client_b',
      data: { workspaceId: 'ws_src', name: 'Beta a.s.', memberEmails: ['honza@example.cz'] },
    },
  ];
  collections.invoices = [
    {
      id: 'inv_1',
      data: {
        workspaceId: 'ws_src',
        number: 'FA2026001',
        memberEmails: ['honza@example.cz'],
        createdAt: { __type: 'timestamp', seconds: 1_766_000_000, nanoseconds: 123_456_789 },
      },
    },
  ];
  const attachments = overrides.attachments ?? [];
  return {
    manifest: buildManifest({
      workspaceId: 'ws_src',
      workspaceName: 'Venix',
      exportedBy: 'honza@example.cz',
      collections,
      attachments,
      now: new Date('2026-12-23T10:00:00.000Z'),
    }),
    workspace: { id: 'ws_src', data: { name: 'Venix', memberEmails: ['honza@example.cz'] } },
    collections,
    attachments,
  };
}

// ---------------------------------------------------------------------------
// Serializace Timestampů
// ---------------------------------------------------------------------------

test('Timestamp se serializuje s označeným typem a nanosekundami beze ztráty', () => {
  const ts = new Timestamp(1_766_484_000, 987_654_321);
  const out = serializeValue(ts);
  assert.deepEqual(out, { __type: 'timestamp', seconds: 1_766_484_000, nanoseconds: 987_654_321 });
});

test('round-trip dokumentu přes JSON obnoví Timestamp (vnořený i v poli) přesně', () => {
  const original = {
    name: 'Faktura',
    total: 1210.5,
    paid: false,
    note: null,
    createdAt: new Timestamp(1_700_000_000, 1),
    items: [{ qty: 2, addedAt: new Timestamp(1_700_000_100, 999_999_999) }],
    meta: { updatedAt: new Timestamp(0, 0), tags: ['a', 'b'] },
  };
  const json = JSON.stringify(serializeDocData(original));
  const restored = deserializeDocData(JSON.parse(json), realFactory) as typeof original;

  assert.ok(restored.createdAt instanceof Timestamp);
  assert.ok(restored.createdAt.isEqual(original.createdAt));
  assert.equal(restored.items[0].addedAt.nanoseconds, 999_999_999);
  assert.ok(restored.meta.updatedAt instanceof Timestamp);
  assert.equal(restored.meta.updatedAt.seconds, 0);
  assert.equal(restored.total, 1210.5);
  assert.equal(restored.paid, false);
  assert.equal(restored.note, null);
  assert.deepEqual(restored.meta.tags, ['a', 'b']);
});

test('Date se uloží jako timestamp, undefined pole se vynechá, pole __type se escapuje', () => {
  const out = serializeDocData({
    when: new Date('2026-12-23T10:00:00.250Z'),
    gone: undefined,
    __type: 'uzivatelska-hodnota',
  });
  assert.deepEqual(out.when, {
    __type: 'timestamp',
    seconds: Date.parse('2026-12-23T10:00:00Z') / 1000,
    nanoseconds: 250_000_000,
  });
  assert.equal('gone' in out, false);
  assert.equal(out.__type_escaped, 'uzivatelska-hodnota');
  const back = deserializeDocData(out, realFactory);
  assert.equal(back.__type, 'uzivatelska-hodnota');
});

test('nepodporovaný typ hodnoty vyhodí chybu s cestou pole', () => {
  class Neznamy {
    x = 1;
  }
  assert.throws(() => serializeDocData({ a: { b: new Neznamy() } }), /„\.a\.b“/);
});

// ---------------------------------------------------------------------------
// Manifest a validace
// ---------------------------------------------------------------------------

test('manifest obsahuje formát, verzi, datum, workspaceId a přesné počty', () => {
  const p = payloadFixture({
    attachments: [
      { kind: 'expense', key: 'exp_1', path: 'attachments/expenses/exp_1/a.pdf', meta: {} },
      { kind: 'stockIn', key: 'doc_1', path: null, meta: {} },
      { kind: 'stockIn', key: 'doc_2', path: 'attachments/stock-in/doc_2/b.pdf', meta: {} },
    ],
  });
  const m = p.manifest;
  assert.equal(m.format, BACKUP_FORMAT);
  assert.equal(m.formatVersion, BACKUP_FORMAT_VERSION);
  assert.equal(m.createdAt, '2026-12-23T10:00:00.000Z');
  assert.equal(m.workspaceId, 'ws_src');
  assert.equal(m.counts.clients, 2);
  assert.equal(m.counts.invoices, 1);
  assert.equal(m.counts.expenses, 0);
  assert.deepEqual(Object.keys(m.counts), [...BACKUP_COLLECTIONS]);
  assert.equal(m.totalDocuments, 3);
  assert.deepEqual(m.attachmentCounts, { expense: 1, stockIn: 2 });
  assert.equal(m.totalAttachments, 3);
});

test('validace odmítne cizí formát, novější verzi a nesouhlasné počty', () => {
  const good = JSON.parse(JSON.stringify(payloadFixture()));
  assert.doesNotThrow(() => validateBackupPayload(good));

  const foreign = JSON.parse(JSON.stringify(good));
  foreign.manifest.format = 'neco-jineho';
  assert.throws(() => validateBackupPayload(foreign), /neznámý formát/);

  const newer = JSON.parse(JSON.stringify(good));
  newer.manifest.formatVersion = BACKUP_FORMAT_VERSION + 1;
  assert.throws(() => validateBackupPayload(newer), /novější verzi/);

  const truncated = JSON.parse(JSON.stringify(good));
  truncated.collections.clients.pop();
  assert.throws(() => validateBackupPayload(truncated), /kolekce „clients“ má 1 dokumentů, manifest uvádí 2/);

  const dup = JSON.parse(JSON.stringify(good));
  dup.collections.clients[1].id = 'client_a';
  assert.throws(() => validateBackupPayload(dup), /duplicitní ID/);
});

test('ZIP záloha jde přečíst zpět i s přílohou (backup.json + attachments/…)', async () => {
  const path = attachmentPath('expense', 'exp_1', 'Faktura č. 5/2026.pdf');
  assert.equal(path, 'attachments/expenses/exp_1/Faktura č. 5_2026.pdf');
  const p = payloadFixture({
    attachments: [{ kind: 'expense', key: 'exp_1', path, meta: { fileName: 'Faktura č. 5/2026.pdf' } }],
  });
  const fileBytes = new Uint8Array([37, 80, 68, 70, 0, 255]);
  const zip = buildZipUint8Array(buildBackupZipEntries(p, new Map([[path, fileBytes]])));

  const parsed = await parseBackupBytes(zip);
  assert.equal(parsed.source, 'zip');
  assert.equal(parsed.payload.manifest.totalDocuments, 3);
  assert.deepEqual([...parsed.files.keys()], [path]);
  assert.deepEqual([...parsed.files.get(path)!], [...fileBytes]);

  const fromJson = await parseBackupBytes(new TextEncoder().encode(JSON.stringify(p)));
  assert.equal(fromJson.source, 'json');
  assert.equal(fromJson.files.size, 0);
});

test('ZIP komprimovaný metodou Deflate (přebalený ve Windows/7-Zip) jde také přečíst', async () => {
  const json = new TextEncoder().encode(JSON.stringify(payloadFixture()));
  const deflated = new Uint8Array(deflateRawSync(json));
  const zip = buildZipUint8Array([{ name: 'slozka/backup.json', data: deflated }]);
  const view = new DataView(zip.buffer);
  view.setUint16(8, 8, true); // lokální hlavička: metoda 8 = deflate
  const cd = view.getUint32(zip.length - 22 + 16, true);
  view.setUint16(cd + 10, 8, true); // centrální adresář: metoda 8
  view.setUint32(cd + 24, json.length, true);
  const parsed = await parseBackupBytes(zip);
  assert.equal(parsed.payload.manifest.counts.clients, 2);
});

// ---------------------------------------------------------------------------
// Plán importu
// ---------------------------------------------------------------------------

test('režim „přepsat existující“ zapíše vše, existující počítá jako přepsané', () => {
  const existing = emptyExisting();
  existing.clients.add('client_a');
  const plan = buildImportPlan({
    payload: payloadFixture(),
    mode: 'overwrite',
    target: { workspaceId: 'ws_src', memberEmails: ['honza@example.cz'] },
    existingIds: existing,
    availableAttachmentPaths: new Set(),
    existingAttachments: noAttachments(),
  });
  assert.equal(plan.sameWorkspace, true);
  assert.equal(plan.writes.length, 3);
  assert.deepEqual(plan.perCollection.clients, { inBackup: 2, toCreate: 1, toOverwrite: 1, toSkip: 0 });
  assert.deepEqual(plan.totals, { inBackup: 3, toCreate: 2, toOverwrite: 1, toSkip: 0 });
  assert.equal(plan.writes.find((w) => w.id === 'client_a')!.existed, true);
});

test('režim „jen chybějící“ existující přeskočí a nezapíše je', () => {
  const existing = emptyExisting();
  existing.clients.add('client_a');
  existing.invoices.add('inv_1');
  const plan = buildImportPlan({
    payload: payloadFixture(),
    mode: 'missingOnly',
    target: { workspaceId: 'ws_src', memberEmails: ['honza@example.cz'] },
    existingIds: existing,
    availableAttachmentPaths: new Set(),
    existingAttachments: noAttachments(),
  });
  assert.deepEqual(
    plan.writes.map((w) => `${w.collection}/${w.id}`),
    ['clients/client_b']
  );
  assert.deepEqual(plan.totals, { inBackup: 3, toCreate: 1, toOverwrite: 0, toSkip: 2 });
});

test('stejný workspace: memberEmails se přepíšou na aktuální členy, workspaceId zůstane', () => {
  const plan = buildImportPlan({
    payload: payloadFixture(),
    mode: 'overwrite',
    target: { workspaceId: 'ws_src', memberEmails: ['jiny@example.cz'] },
    existingIds: emptyExisting(),
    availableAttachmentPaths: new Set(),
    existingAttachments: noAttachments(),
  });
  const a = plan.writes.find((w) => w.id === 'client_a')!;
  assert.deepEqual(a.data.memberEmails, ['jiny@example.cz']);
  assert.equal(a.data.workspaceId, 'ws_src');
});

test('jiný workspace: memberEmails a workspaceId se přepíšou na cílové, Timestamp zůstane', () => {
  const plan = buildImportPlan({
    payload: payloadFixture(),
    mode: 'overwrite',
    target: { workspaceId: 'ws_dst', memberEmails: ['novy@example.cz', 'honza@example.cz'] },
    existingIds: emptyExisting(),
    availableAttachmentPaths: new Set(),
    existingAttachments: noAttachments(),
  });
  assert.equal(plan.sameWorkspace, false);
  for (const w of plan.writes) {
    assert.deepEqual(w.data.memberEmails, ['novy@example.cz', 'honza@example.cz']);
    assert.equal(w.data.workspaceId, 'ws_dst');
  }
  const inv = plan.writes.find((w) => w.id === 'inv_1')!;
  assert.deepEqual(inv.data.createdAt, {
    __type: 'timestamp',
    seconds: 1_766_000_000,
    nanoseconds: 123_456_789,
  });
  // Původní záloha se nemutuje.
  assert.equal(payloadFixture().collections.clients[0].data.workspaceId, 'ws_src');
  // Dokument bez memberEmails nedostane pole navíc.
  assert.equal('memberEmails' in retargetDocData({ a: 1 }, { workspaceId: 'ws_dst', memberEmails: ['x@example.cz'] }, false), false);
});

test('jiný workspace bez memberEmails cíle import odmítne', () => {
  assert.throws(
    () =>
      buildImportPlan({
        payload: payloadFixture(),
        mode: 'overwrite',
        target: { workspaceId: 'ws_dst', memberEmails: [] },
        existingIds: emptyExisting(),
        availableAttachmentPaths: new Set(),
        existingAttachments: noAttachments(),
      }),
    /zamkl přístup/
  );
});

test('plán příloh: chybějící soubor, cizí workspace, existující v režimu jen chybějící', () => {
  const pA = attachmentPath('expense', 'exp_a', 'a.pdf');
  const pB = attachmentPath('expense', 'exp_b', 'b.pdf');
  const pC = attachmentPath('stockIn', 'doc_c', 'c.pdf');
  const payload = payloadFixture({
    attachments: [
      { kind: 'expense', key: 'exp_a', path: pA, meta: {} }, // existuje v cíli
      { kind: 'expense', key: 'exp_b', path: pB, meta: {} }, // soubor v ZIPu chybí
      { kind: 'stockIn', key: 'doc_c', path: pC, meta: {} }, // patří jinému workspace
      { kind: 'stockIn', key: 'doc_d', path: null, meta: {} }, // bez souboru, nový
    ],
  });
  const existingAttachments: ExistingAttachmentInfo = {
    expense: new Map([['exp_a', 'ws_src']]),
    stockIn: new Map([['doc_c', 'ws_jiny']]),
  };
  const base = {
    payload,
    target: { workspaceId: 'ws_src', memberEmails: ['honza@example.cz'] },
    existingIds: emptyExisting(),
    availableAttachmentPaths: new Set([pA, pC]),
    existingAttachments,
  };

  const missingOnly = buildImportPlan({ ...base, mode: 'missingOnly' });
  assert.deepEqual(
    missingOnly.attachments.map((a) => a.action),
    ['skip-existing', 'skip-missing-file', 'skip-foreign', 'write']
  );
  assert.deepEqual(missingOnly.attachmentTotals, { toWrite: 1, skipped: 1, missingFile: 1, foreign: 1 });

  const overwrite = buildImportPlan({ ...base, mode: 'overwrite' });
  assert.deepEqual(
    overwrite.attachments.map((a) => a.action),
    ['write', 'skip-missing-file', 'skip-foreign', 'write']
  );
});

test('dávky po 400: 1001 zápisů = 3 dávky (400, 400, 201)', () => {
  assert.equal(IMPORT_BATCH_SIZE, 400);
  const parts = chunk(Array.from({ length: 1001 }, (_, i) => i), IMPORT_BATCH_SIZE);
  assert.deepEqual(
    parts.map((p) => p.length),
    [400, 400, 201]
  );
});
