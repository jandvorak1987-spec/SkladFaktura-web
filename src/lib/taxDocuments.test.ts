import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Company, Expense, Invoice, InvoiceDocumentType, InvoiceLineItem, InvoiceStatus } from '../types.ts';
import {
  filterTaxDocuments,
  isTaxDocument,
  signedVatBreakdownCzk,
  storedVatBreakdown,
  taxSign,
} from './taxDocuments.ts';
import { generateEpoDphDp3Xml, generateEpoDphKh1Xml } from './isdocAndTaxXml.ts';

// ---------- vzorová data ----------

function item(unitPrice: number, vatRate: number, quantity = 1): InvoiceLineItem {
  return {
    inventoryItemId: '',
    warehouseId: '',
    sku: '',
    name: `Položka ${unitPrice}`,
    quantity,
    unit: 'ks',
    unitPrice,
    vatRate,
    discountPercent: 0,
  };
}

function invoice(
  invoiceNumber: string,
  documentType: InvoiceDocumentType | undefined,
  items: InvoiceLineItem[],
  opts: { status?: InvoiceStatus; clientDic?: string; vatPayer?: boolean } = {}
): Invoice {
  const vatPayer = opts.vatPayer ?? true;
  let base = 0;
  let vat = 0;
  for (const it of items) {
    const b = it.quantity * it.unitPrice;
    base += b;
    if (vatPayer) vat += Math.round(b * it.vatRate) / 100;
  }
  return {
    id: invoiceNumber,
    companyId: 'c1',
    invoiceNumber,
    documentType,
    status: opts.status ?? 'ISSUED',
    clientDic: opts.clientDic ?? '',
    issueDate: '2026-11-10',
    taxDate: '2026-11-10',
    currency: 'CZK',
    items,
    totalWithoutVat: base,
    totalVat: vat,
    totalWithVat: base + vat,
  } as Invoice;
}

function expense(
  documentNumber: string,
  base21: number,
  opts: { supplierDic?: string; documentType?: Expense['documentType'] } = {}
): Expense {
  const vat21 = Math.round(base21 * 21) / 100;
  return {
    id: documentNumber,
    documentNumber,
    documentType: opts.documentType ?? 'RECEIVED_INVOICE',
    status: 'UNPAID',
    supplierDic: opts.supplierDic ?? '',
    issueDate: '2026-11-05',
    taxDate: '2026-11-05',
    currency: 'CZK',
    exchangeRate: 1,
    amountWithoutVat: base21,
    vatRate: 21,
    vatAmount: vat21,
    totalWithVat: base21 + vat21,
    base21,
    vat21,
    deductibleVat: true,
  } as Expense;
}

const company = {
  id: 'c1',
  name: 'Test s.r.o.',
  ico: '12345678',
  dic: 'CZ12345678',
  street: 'Ulice 1',
  city: 'Praha',
  zip: '110 00',
  email: 'test@example.com',
  phone: '',
  vatPayer: true,
} as Company;

const quote = invoice('NAB-1', 'QUOTE', [item(100000, 21)], { clientDic: 'CZ12345678' });
const proforma = invoice('ZAL-1', 'PROFORMA', [item(50000, 21)], { clientDic: 'CZ12345678' });
const invoiceOver = invoice('FV-1', 'INVOICE', [item(20000, 21)], { clientDic: 'CZ12345678' });
const invoiceUnder = invoice('FV-2', 'INVOICE', [item(5000, 21), item(1000, 12)], {
  clientDic: 'CZ87654321',
});
const creditNote = invoice('DOB-1', 'CREDIT_NOTE', [item(2000, 21)], { clientDic: 'CZ12345678' });
const cancelled = invoice('FV-3', 'INVOICE', [item(30000, 21)], {
  status: 'CANCELLED',
  clientDic: 'CZ12345678',
});
const receipt = invoice('PR-1', 'SIMPLIFIED', [item(1000, 21)]);
const legacyInvoice = invoice('FV-OLD', undefined, [item(100, 21)]);

const sampleInvoices = [quote, proforma, invoiceOver, invoiceUnder, creditNote, cancelled, receipt];

const expenseOver = expense('PF-1', 15000, { supplierDic: 'CZ11111111' }); // B.2
const expenseUnder = expense('PF-2', 2000, { supplierDic: 'CZ22222222' }); // B.3
const expenseProforma = expense('PF-ZAL', 9000, { supplierDic: 'CZ11111111', documentType: 'PROFORMA' });
const sampleExpenses = [expenseOver, expenseUnder, expenseProforma];

function attr(xml: string, tag: string, name: string): string {
  const m = xml.match(new RegExp(`<${tag}\\b[^>]*\\s${name}="([^"]*)"`));
  assert.ok(m, `chybí ${tag}@${name}`);
  return m[1];
}

function count(xml: string, tag: string): number {
  return (xml.match(new RegExp(`<${tag}\\b`, 'g')) || []).length;
}

// ---------- filtr a znaménko ----------

describe('isTaxDocument / filterTaxDocuments', () => {
  test('faktura, prodejka, dobropis a starý doklad bez typu jsou daňové', () => {
    assert.equal(isTaxDocument(invoiceOver), true);
    assert.equal(isTaxDocument(receipt), true);
    assert.equal(isTaxDocument(creditNote), true);
    assert.equal(isTaxDocument(legacyInvoice), true);
  });
  test('nabídka, záloha a storno nejsou daňové', () => {
    assert.equal(isTaxDocument(quote), false);
    assert.equal(isTaxDocument(proforma), false);
    assert.equal(isTaxDocument(cancelled), false);
    assert.equal(isTaxDocument({ documentType: 'CREDIT_NOTE', status: 'CANCELLED' }), false);
  });
  test('filtr vrátí jen daňové doklady ve stejném pořadí', () => {
    assert.deepEqual(
      filterTaxDocuments(sampleInvoices).map((i) => i.invoiceNumber),
      ['FV-1', 'FV-2', 'DOB-1', 'PR-1']
    );
  });
});

describe('taxSign', () => {
  test('dobropis -1, ostatní 1', () => {
    assert.equal(taxSign(creditNote), -1);
    assert.equal(taxSign(invoiceOver), 1);
    assert.equal(taxSign(receipt), 1);
    assert.equal(taxSign(legacyInvoice), 1);
  });
});

// ---------- rozpis z uložených součtů ----------

describe('storedVatBreakdown', () => {
  test('rozdělí základ a DPH podle sazeb položek', () => {
    assert.deepEqual(storedVatBreakdown(invoiceUnder), {
      base21: 5000,
      vat21: 1050,
      base12: 1000,
      vat12: 120,
      base0: 0,
    });
  });
  test('doklad vystavený jako neplátce (uložená DPH 0) jde celý do 0 %', () => {
    const nonPayer = invoice('FV-NP', 'INVOICE', [item(3000, 21)], { vatPayer: false });
    assert.deepEqual(storedVatBreakdown(nonPayer), {
      base21: 0,
      vat21: 0,
      base12: 0,
      vat12: 0,
      base0: 3000,
    });
  });
  test('součty sedí na uložené hodnoty i při rozdílu v zaokrouhlení', () => {
    const inv = { ...invoiceUnder, totalVat: 1170.01, totalWithVat: 7170.01 };
    const b = storedVatBreakdown(inv);
    assert.equal(b.vat21 + b.vat12, 1170.01);
    assert.equal(b.vat21, 1050.01);
    assert.equal(b.base21 + b.base12 + b.base0, 6000);
  });
  test('bez položek odhadne sazbu z poměru DPH a základu', () => {
    const inv = { ...invoiceOver, items: [] };
    assert.deepEqual(storedVatBreakdown(inv), {
      base21: 20000,
      vat21: 4200,
      base12: 0,
      vat12: 0,
      base0: 0,
    });
  });
  test('dobropis a cizí měna: znaménko a kurz', () => {
    assert.deepEqual(signedVatBreakdownCzk(creditNote), {
      base21: -2000,
      vat21: -420,
      base12: 0,
      vat12: 0,
      base0: 0,
    });
    const eur = { ...invoiceOver, currency: 'EUR', exchangeRate: 25 };
    assert.equal(signedVatBreakdownCzk(eur).base21, 500000);
  });
});

// ---------- EPO součty na vzorové sadě ----------

describe('generateEpoDphKh1Xml — vzorová sada', () => {
  const xml = generateEpoDphKh1Xml({
    company,
    year: 2026,
    month: 11,
    issuedInvoices: sampleInvoices,
    expenses: sampleExpenses,
  });

  test('A.4 jen faktura nad 10 000 s DIČ, nabídka/záloha/storno chybí', () => {
    assert.equal(count(xml, 'VetaA4'), 1);
    assert.equal(attr(xml, 'VetaA4', 'c_evid_dd'), 'FV-1');
    assert.equal(attr(xml, 'VetaA4', 'zakl_dane1'), '20000.00');
    assert.equal(attr(xml, 'VetaA4', 'dan1'), '4200.00');
    for (const n of ['NAB-1', 'ZAL-1', 'FV-3']) assert.ok(!xml.includes(n), `${n} nemá být v KH`);
  });

  test('A.5 = faktura pod 10 000 + prodejka − dobropis', () => {
    // 21 %: 5000 + 1000 − 2000 ; DPH 1050 + 210 − 420 ; 12 %: 1000 / 120
    assert.equal(attr(xml, 'VetaA5', 'zakl_dane1'), '4000.00');
    assert.equal(attr(xml, 'VetaA5', 'dan1'), '840.00');
    assert.equal(attr(xml, 'VetaA5', 'zakl_dane2'), '1000.00');
    assert.equal(attr(xml, 'VetaA5', 'dan2'), '120.00');
  });

  test('B.2 / B.3 bez zálohy na náklad', () => {
    assert.equal(count(xml, 'VetaB2'), 1);
    assert.equal(attr(xml, 'VetaB2', 'zakl_dane1'), '15000.00');
    assert.equal(attr(xml, 'VetaB3', 'zakl_dane1'), '2000.00');
    assert.ok(!xml.includes('PF-ZAL'));
  });

  test('VetaC: obrat23 = A.4 + A.5, pln23 = B.2 + B.3', () => {
    assert.equal(attr(xml, 'VetaC', 'obrat23'), '24000');
    assert.equal(attr(xml, 'VetaC', 'obrat5'), '1000');
    assert.equal(attr(xml, 'VetaC', 'pln23'), '17000');
    assert.equal(attr(xml, 'VetaC', 'pln5'), '0');
  });
});

describe('generateEpoDphDp3Xml — vzorová sada', () => {
  const params = {
    company,
    year: 2026,
    month: 11,
    issuedInvoices: sampleInvoices,
    expenses: sampleExpenses,
  };
  const xml = generateEpoDphDp3Xml(params);

  test('Veta1 výstup bez nabídek/záloh/storen, dobropis odečten', () => {
    assert.equal(attr(xml, 'Veta1', 'obrat23'), '24000');
    assert.equal(attr(xml, 'Veta1', 'dan23'), '5040');
    assert.equal(attr(xml, 'Veta1', 'obrat5'), '1000');
    assert.equal(attr(xml, 'Veta1', 'dan5'), '120');
  });

  test('Veta4 vstup bez zálohy na náklad, Veta6 vlastní daň', () => {
    assert.equal(attr(xml, 'Veta4', 'pln23'), '17000');
    assert.equal(attr(xml, 'Veta4', 'odp_tuz23_nar'), '3570');
    assert.equal(attr(xml, 'Veta6', 'dan_zoc'), '5160');
    assert.equal(attr(xml, 'Veta6', 'odp_zoc'), '3570');
    assert.equal(attr(xml, 'Veta6', 'dano_da'), '1590');
    assert.equal(attr(xml, 'Veta6', 'dano_no'), '0');
  });

  test('součty nezávisí na aktuálním plátcovství firmy (berou se z dokladu)', () => {
    const asNonPayerNow = generateEpoDphDp3Xml({ ...params, company: { ...company, vatPayer: false } });
    assert.equal(attr(asNonPayerNow, 'Veta1', 'dan23'), '5040');
    assert.equal(attr(asNonPayerNow, 'Veta1', 'obrat23'), '24000');
  });
});
