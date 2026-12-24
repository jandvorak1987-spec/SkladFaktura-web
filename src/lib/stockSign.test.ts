import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  documentStockEffect,
  movementTypeForDelta,
  stockDeltasForCancel,
  stockDeltasForEdit,
  stockSignForDocumentType,
  sumQuantitiesByItem,
} from './stockSign.ts';
import { invoiceDocIdForNumber, invoiceNumberKey, normalizeInvoiceNumber } from './invoiceDocId.ts';

const asObj = (m: Map<string, number>) => Object.fromEntries(m);

describe('stockSignForDocumentType', () => {
  test('faktura a prodejka jsou výdej (-1)', () => {
    assert.equal(stockSignForDocumentType('INVOICE'), -1);
    assert.equal(stockSignForDocumentType('SIMPLIFIED'), -1);
  });
  test('dobropis je příjem (+1)', () => {
    assert.equal(stockSignForDocumentType('CREDIT_NOTE'), 1);
  });
  test('nabídka a záloha sklad nehýbou (0)', () => {
    assert.equal(stockSignForDocumentType('QUOTE'), 0);
    assert.equal(stockSignForDocumentType('PROFORMA'), 0);
  });
  test('chybějící typ (starší data) je faktura', () => {
    assert.equal(stockSignForDocumentType(undefined), -1);
    assert.equal(stockSignForDocumentType(null), -1);
  });
  test('neznámý typ sklad nehýbe', () => {
    assert.equal(stockSignForDocumentType('NECO_JINEHO'), 0);
    assert.equal(stockSignForDocumentType(''), 0);
  });
});

describe('sumQuantitiesByItem', () => {
  test('sečte řádky stejné položky a ignoruje řádky bez skladové položky', () => {
    const m = sumQuantitiesByItem([
      { inventoryItemId: 'a', quantity: 1.1 },
      { inventoryItemId: 'a', quantity: 2.2 },
      { inventoryItemId: '', quantity: 5 },
      { quantity: 5 },
      { inventoryItemId: 'b', quantity: 0 },
      { inventoryItemId: 'c', quantity: -3 },
    ]);
    assert.deepEqual(asObj(m), { a: 3.3 });
  });
  test('respektuje množinu známých položek', () => {
    const m = sumQuantitiesByItem(
      [
        { inventoryItemId: 'a', quantity: 1 },
        { inventoryItemId: 'smazana', quantity: 1 },
      ],
      new Set(['a']),
    );
    assert.deepEqual(asObj(m), { a: 1 });
  });
});

describe('documentStockEffect', () => {
  const lines = [{ inventoryItemId: 'a', quantity: 2 }];
  test('faktura odepisuje, dobropis přidává', () => {
    assert.deepEqual(asObj(documentStockEffect('INVOICE', true, lines)), { a: -2 });
    assert.deepEqual(asObj(documentStockEffect('CREDIT_NOTE', true, lines)), { a: 2 });
  });
  test('bez příznaku odpisu nebo u nabídky nic', () => {
    assert.deepEqual(asObj(documentStockEffect('INVOICE', false, lines)), {});
    assert.deepEqual(asObj(documentStockEffect('QUOTE', true, lines)), {});
  });
});

describe('stockDeltasForEdit', () => {
  test('zvýšení množství na faktuře odepíše rozdíl', () => {
    const d = stockDeltasForEdit(
      { documentType: 'INVOICE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 2 }] },
      { documentType: 'INVOICE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 5 }] },
    );
    assert.deepEqual(asObj(d), { a: -3 });
  });
  test('snížení množství na dobropisu ubere ze skladu (dřív opačný směr)', () => {
    const d = stockDeltasForEdit(
      { documentType: 'CREDIT_NOTE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 5 }] },
      { documentType: 'CREDIT_NOTE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 2 }] },
    );
    assert.deepEqual(asObj(d), { a: -3 });
  });
  test('zvýšení množství na dobropisu přidá na sklad', () => {
    const d = stockDeltasForEdit(
      { documentType: 'CREDIT_NOTE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 1 }] },
      { documentType: 'CREDIT_NOTE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 4 }] },
    );
    assert.deepEqual(asObj(d), { a: 3 });
  });
  test('změna faktura → dobropis vrátí odepsané a přidá vratku', () => {
    const lines = [{ inventoryItemId: 'a', quantity: 2 }];
    const d = stockDeltasForEdit(
      { documentType: 'INVOICE', movesStock: true, lines },
      { documentType: 'CREDIT_NOTE', movesStock: true, lines },
    );
    assert.deepEqual(asObj(d), { a: 4 });
  });
  test('změna faktura → nabídka vrátí zboží', () => {
    const lines = [{ inventoryItemId: 'a', quantity: 2 }];
    const d = stockDeltasForEdit(
      { documentType: 'INVOICE', movesStock: true, lines },
      { documentType: 'QUOTE', movesStock: true, lines },
    );
    assert.deepEqual(asObj(d), { a: 2 });
  });
  test('vypnutí odpisu vrátí zboží, výměna položky přesune pohyb', () => {
    const d1 = stockDeltasForEdit(
      { documentType: 'INVOICE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 2 }] },
      { documentType: 'INVOICE', movesStock: false, lines: [{ inventoryItemId: 'a', quantity: 2 }] },
    );
    assert.deepEqual(asObj(d1), { a: 2 });
    const d2 = stockDeltasForEdit(
      { documentType: 'INVOICE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 2 }] },
      { documentType: 'INVOICE', movesStock: true, lines: [{ inventoryItemId: 'b', quantity: 2 }] },
    );
    assert.deepEqual(asObj(d2), { a: 2, b: -2 });
  });
  test('beze změny žádné pohyby', () => {
    const s = { documentType: 'INVOICE', movesStock: true, lines: [{ inventoryItemId: 'a', quantity: 2 }] };
    assert.deepEqual(asObj(stockDeltasForEdit(s, s)), {});
  });
});

describe('stockDeltasForCancel', () => {
  const lines = [
    { inventoryItemId: 'a', quantity: 2 },
    { inventoryItemId: 'b', quantity: 0.5 },
  ];
  test('storno faktury a prodejky vrací zboží', () => {
    assert.deepEqual(asObj(stockDeltasForCancel('INVOICE', true, lines)), { a: 2, b: 0.5 });
    assert.deepEqual(asObj(stockDeltasForCancel('SIMPLIFIED', true, lines)), { a: 2, b: 0.5 });
  });
  test('storno dobropisu vrácené zboží znovu odepíše', () => {
    assert.deepEqual(asObj(stockDeltasForCancel('CREDIT_NOTE', true, lines)), { a: -2, b: -0.5 });
  });
  test('storno bez odpisu, nabídky či zálohy nic nevrací', () => {
    assert.deepEqual(asObj(stockDeltasForCancel('INVOICE', false, lines)), {});
    assert.deepEqual(asObj(stockDeltasForCancel('QUOTE', true, lines)), {});
    assert.deepEqual(asObj(stockDeltasForCancel('PROFORMA', true, lines)), {});
  });
});

describe('movementTypeForDelta', () => {
  test('kladná změna je příjem, záporná výdej', () => {
    assert.equal(movementTypeForDelta(3), 'RECEIPT');
    assert.equal(movementTypeForDelta(-3), 'ISSUE');
  });
});

describe('invoiceDocIdForNumber', () => {
  test('ignoruje velikost písmen a okrajové mezery', () => {
    assert.equal(invoiceDocIdForNumber('company_1', ' FV2026-001 '), 'inv_company_1_fv2026-001');
    assert.equal(
      invoiceDocIdForNumber('company_1', 'fv2026-001'),
      invoiceDocIdForNumber('company_1', 'FV2026-001')
    );
    assert.equal(normalizeInvoiceNumber(' AbC '), 'abc');
  });
  test('kóduje lomítko a podtržítko tak, aby se čísla nesrazila', () => {
    assert.equal(invoiceNumberKey('2026/001'), '2026_002f001');
    assert.notEqual(invoiceNumberKey('2026/001'), invoiceNumberKey('2026_001'));
    assert.notEqual(invoiceNumberKey('2026_002f001'), invoiceNumberKey('2026/001'));
  });
  test('stejné číslo u jiné firmy dává jiné ID', () => {
    assert.notEqual(
      invoiceDocIdForNumber('company_1', '20260001'),
      invoiceDocIdForNumber('company_2', '20260001')
    );
  });
  test('výsledek projde isValidId z firestore.rules (i dlouhá „speciální“ čísla)', () => {
    const many = ['2026/001', 'Č. 15', 'FA 2026 #7', 'x_y', '/'.repeat(40), 'ěščřžýáíé'.repeat(5).slice(0, 40)];
    for (const n of many) {
      assert.match(invoiceDocIdForNumber('company_1', n), /^[a-zA-Z0-9_-]{1,128}$/);
    }
  });
  test('zkrácené klíče jsou deterministické a navzájem se liší', () => {
    const a = invoiceDocIdForNumber('company_1', '/'.repeat(40));
    const b = invoiceDocIdForNumber('company_1', '/'.repeat(39) + '#');
    assert.equal(a, invoiceDocIdForNumber('company_1', '/'.repeat(40)));
    assert.notEqual(a, b);
    assert.match(a, /_h[0-9a-z]+$/);
  });
  test('prázdné číslo nebo neplatné ID firmy odmítne česky', () => {
    assert.throws(() => invoiceDocIdForNumber('company_1', '   '), /Vyplňte číslo dokladu/);
    assert.throws(() => invoiceDocIdForNumber('firma/1', '1'), /Neplatné ID firmy/);
  });
});
