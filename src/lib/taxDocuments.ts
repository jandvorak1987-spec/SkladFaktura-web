/**
 * Daňové doklady pro DPH přehledy a EPO exporty (DPHDP3, DPHKH1).
 *
 * Daňový doklad = faktura (INVOICE), prodejka / zjednodušený doklad (SIMPLIFIED)
 * a dobropis (CREDIT_NOTE). Nabídky (QUOTE), zálohové faktury (PROFORMA)
 * a stornované doklady (status CANCELLED) se do DPH nepočítají.
 * Dobropis snižuje základ i daň, proto má znaménko -1.
 * Doklad bez documentType je starší faktura (INVOICE).
 */
import type { Invoice, InvoiceDocumentType } from '../types.ts';
import { lineTotalWithoutVat, round2 } from './format.ts';

export const TAX_DOCUMENT_TYPES: readonly InvoiceDocumentType[] = ['INVOICE', 'SIMPLIFIED', 'CREDIT_NOTE'];

type TaxDocLike = Pick<Invoice, 'documentType' | 'status'>;

export function isTaxDocument(invoice: TaxDocLike): boolean {
  if (invoice.status === 'CANCELLED') return false;
  return TAX_DOCUMENT_TYPES.includes(invoice.documentType || 'INVOICE');
}

export function taxSign(invoice: Pick<Invoice, 'documentType'>): 1 | -1 {
  return invoice.documentType === 'CREDIT_NOTE' ? -1 : 1;
}

export function filterTaxDocuments<T extends TaxDocLike>(list: readonly T[]): T[] {
  return list.filter(isTaxDocument);
}

/** Kurz dokladu do CZK (1 pro CZK nebo chybějící/neplatný kurz). */
export function invoiceCzkRate(invoice: Pick<Invoice, 'currency' | 'exchangeRate'>): number {
  const cur = (invoice.currency || 'CZK').toUpperCase();
  if (cur === 'CZK') return 1;
  const rate = Number(invoice.exchangeRate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Doklad v měně ${cur} nemá platný kurz do CZK, export nelze vytvořit. Doplňte kurz na dokladu.`);
  }
  return rate;
}

export interface StoredVatBreakdown {
  base21: number;
  vat21: number;
  base12: number;
  vat12: number;
  /** Základ bez DPH: 0 % sazba, osvobozeno nebo doklad vystavený jako neplátce. */
  base0: number;
}

const RATES = [21, 12, 0] as const;
type Rate = (typeof RATES)[number];

function bucketRate(rate: number): Rate {
  return rate === 21 ? 21 : rate === 12 ? 12 : 0;
}

/**
 * Rozpis základu a DPH podle sazeb v měně dokladu, bez znaménka a bez kurzu.
 *
 * Součty odpovídají uloženým hodnotám dokladu (totalWithoutVat / totalVat),
 * ne přepočtu podle aktuálního nastavení plátcovství firmy:
 *  - doklad s uloženou DPH 0 jde celý do base0 (byl vystaven bez DPH),
 *  - jinak se poměr mezi sazbami vezme z položek a rozdíl proti uloženým
 *    součtům (zaokrouhlení, pozdější úprava) se přičte k převažující sazbě.
 */
export function storedVatBreakdown(
  invoice: Pick<Invoice, 'items' | 'totalWithoutVat' | 'totalVat'>
): StoredVatBreakdown {
  const storedBase = round2(Number(invoice.totalWithoutVat) || 0);
  const storedVat = round2(Number(invoice.totalVat) || 0);
  const out: StoredVatBreakdown = { base21: 0, vat21: 0, base12: 0, vat12: 0, base0: 0 };

  if (storedVat === 0) {
    out.base0 = storedBase;
    return out;
  }

  const base = new Map<Rate, number>([
    [21, 0],
    [12, 0],
    [0, 0],
  ]);
  for (const item of invoice.items || []) {
    const r = bucketRate(Number(item.vatRate) || 0);
    base.set(r, round2((base.get(r) || 0) + lineTotalWithoutVat(item)));
  }
  const vat = new Map<Rate, number>([
    [21, round2((base.get(21) || 0) * 0.21)],
    [12, round2((base.get(12) || 0) * 0.12)],
    [0, 0],
  ]);

  // Sazba nese DPH, ale položky ji neukazují (prázdné položky / ruční součty):
  // odhad sazby z poměru uložené DPH a základu.
  if ((vat.get(21) || 0) === 0 && (vat.get(12) || 0) === 0) {
    const ratio = storedBase !== 0 ? storedVat / storedBase : 0;
    const guess: Rate = Math.abs(ratio - 0.12) < Math.abs(ratio - 0.21) ? 12 : 21;
    out[guess === 21 ? 'base21' : 'base12'] = storedBase;
    out[guess === 21 ? 'vat21' : 'vat12'] = storedVat;
    return out;
  }

  const sumBase = round2([...base.values()].reduce((s, v) => s + v, 0));
  const sumVat = round2([...vat.values()].reduce((s, v) => s + v, 0));
  const dominantBase = RATES.reduce((a, b) => (Math.abs(base.get(b) || 0) > Math.abs(base.get(a) || 0) ? b : a));
  const dominantVat: Rate = Math.abs(vat.get(12) || 0) > Math.abs(vat.get(21) || 0) ? 12 : 21;
  base.set(dominantBase, round2((base.get(dominantBase) || 0) + storedBase - sumBase));
  vat.set(dominantVat, round2((vat.get(dominantVat) || 0) + storedVat - sumVat));

  out.base21 = base.get(21) || 0;
  out.vat21 = vat.get(21) || 0;
  out.base12 = base.get(12) || 0;
  out.vat12 = vat.get(12) || 0;
  out.base0 = base.get(0) || 0;
  return out;
}

/** Rozpis v CZK se znaménkem dokladu (dobropis záporně). */
export function signedVatBreakdownCzk(
  invoice: Pick<Invoice, 'items' | 'totalWithoutVat' | 'totalVat' | 'documentType' | 'currency' | 'exchangeRate'>
): StoredVatBreakdown {
  const k = invoiceCzkRate(invoice) * taxSign(invoice);
  const b = storedVatBreakdown(invoice);
  // `+ 0` převede -0 (dobropis s nulovou částkou) na 0.
  const conv = (n: number) => round2(n * k) + 0;
  return {
    base21: conv(b.base21),
    vat21: conv(b.vat21),
    base12: conv(b.base12),
    vat12: conv(b.vat12),
    base0: conv(b.base0),
  };
}
