import { apiFetch } from './apiFetch';
import type { SaveExpenseInput } from './expenseService';
import { round2, toIsoDate } from './format';
import { extractFileLocally, type LocalExtractionMethod } from './localDocumentReader';
import { parseLocaleNumber } from './localInvoiceParser';
import type { ExpenseCategory, ExpenseDocumentType, PaymentMethod } from '../types';

export interface LocalExpenseExtractionResult {
  draft: SaveExpenseInput;
  method: LocalExtractionMethod;
}

interface ParsedAmountToken {
  raw: string;
  value: number;
  isPercent: boolean;
  hasCurrency: boolean;
  hasDecimals: boolean;
}

interface VatSummaryBreakdown {
  base21: number;
  vat21: number;
  base12: number;
  vat12: number;
  base0: number;
  otherBase: number;
  otherVat: number;
  otherRate: number;
  sumBase: number;
  sumVat: number;
  sumGross: number;
  rowCount: number;
}

/**
 * Extracts all numeric/monetary tokens from a text fragment while safely handling:
 * - UK/US format: £1,234.56, $99.50, 1,234.56 GBP
 * - Czech/EU format: 1 234,56 Kč, 1.234,56 EUR, 12 100,-
 * - Percentages: 21 %, 20%, 12%, 0%
 * Automatically ignores dates (01.12.2026) and 8-digit IČO / long account numbers.
 */
function extractAmountTokens(fragment: string): ParsedAmountToken[] {
  const cleaned = fragment
    .replace(/\u00A0/g, ' ')
    // Strip dates like 01.12.2026 or 2026-12-01 so they are never misparsed as money
    .replace(/\b\d{1,2}\.\s*\d{1,2}\.\s*\d{4}\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    // Strip Czech bank accounts like 123456789/0100
    .replace(/\b(?:\d{1,6}-)?\d{2,10}\/\d{4}\b/g, ' ');

  const tokens: ParsedAmountToken[] = [];
  const re =
    /(?:(£|\$|€|GBP|EUR|USD|CZK|PLN)\s*)?(-?(?:\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,3}(?:[ ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?:,-)?)(?:\s*(%|Kč|Kc|CZK|EUR|USD|PLN|GBP|CHF|HUF|€|\$|£|zł))?/gi;

  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const leadingCur = m[1] || '';
    const numRaw = m[2] || '';
    const trailing = m[3] || '';
    const isPercent = trailing === '%';
    const hasCurrency = Boolean(leadingCur || (trailing && !isPercent));
    const hasDecimals = /[.,]\d{1,2}$/.test(numRaw) || numRaw.endsWith(',-');

    const val = parseLocaleNumber(numRaw);
    if (val === null) continue;

    // Skip plain 8-digit integers without decimals/currency (IČO, invoice numbers, variable symbols)
    const digitsOnly = numRaw.replace(/\D/g, '');
    if (!hasDecimals && !hasCurrency && !isPercent && digitsOnly.length >= 7) {
      continue;
    }

    tokens.push({
      raw: m[0].trim(),
      value: round2(val),
      isPercent,
      hasCurrency,
      hasDecimals,
    });
  }
  return tokens;
}

function filterMoneyTokens(tokens: ParsedAmountToken[]): ParsedAmountToken[] {
  return tokens.filter((t) => !t.isPercent);
}

function isTableHeaderLine(line: string): boolean {
  const lower = line.toLowerCase();
  const headerCues = [
    /\b(polo[zž]ka|n[aá]zev|popis|description|item)\b/.test(lower),
    /\b(mno[zž]stv[ií]|qty|quantity|po[cč]et|mj)\b/.test(lower),
    /\b(cena|price|unit\s*price|sazba|rate)\b/.test(lower),
    /\b(celkem|total|amount|dph|vat|z[aá]klad)\b/.test(lower),
  ].filter(Boolean).length;
  return headerCues >= 2 && filterMoneyTokens(extractAmountTokens(line)).length === 0;
}

function parseCzechOrIsoDate(raw: string): string {
  const iso = raw.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const cz = raw.match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (cz) {
    const d = cz[1].padStart(2, '0');
    const m = cz[2].padStart(2, '0');
    const y = cz[3];
    return `${y}-${m}-${d}`;
  }
  // UK/US slash dates: DD/MM/YYYY
  const uk = raw.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (uk) {
    const d = uk[1].padStart(2, '0');
    const m = uk[2].padStart(2, '0');
    const y = uk[3];
    if (Number(m) <= 12) return `${y}-${m}-${d}`;
  }
  return '';
}

function findDateByLabels(text: string, labels: RegExp[]): string {
  const lines = text.split(/\r?\n/);
  for (const label of labels) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!label.test(line)) continue;
      const onSameLine = parseCzechOrIsoDate(line);
      if (onSameLine) return onSameLine;
      if (i + 1 < lines.length) {
        const onNextLine = parseCzechOrIsoDate(lines[i + 1]);
        if (onNextLine) return onNextLine;
      }
    }
  }
  return '';
}

/**
 * Searches invoice lines from BOTTOM to TOP (totals live at the bottom of invoices)
 * for a labeled amount. Supports both same-line and next-line values and avoids
 * grabbing VAT percentages like "21%" or "20%" instead of the monetary amount.
 */
function findLabeledAmount(
  lines: string[],
  labels: RegExp[],
  options: { pick: 'first' | 'last'; allowZero?: boolean } = { pick: 'last' }
): { value: number; found: boolean; lineIndex: number } {
  for (const label of labels) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (isTableHeaderLine(line)) continue;
      const match = line.match(label);
      if (!match) continue;

      const tail = line.slice((match.index || 0) + match[0].length);
      let money = filterMoneyTokens(extractAmountTokens(tail));

      // If no money amount after the label on the same line, check the next line (common in PDF.js layouts)
      if (money.length === 0 && i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim();
        // Only borrow next line if it looks primarily like a value line (few letters)
        const lettersOnly = nextLine.replace(/[^a-zA-ZáčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/g, '');
        if (lettersOnly.length <= 6) {
          money = filterMoneyTokens(extractAmountTokens(nextLine));
        }
      }

      if (money.length === 0) continue;

      // Prefer tokens with currency or decimals when a stray integer (like rate "20" without %) precedes the price
      const preferred = money.filter((t) => t.hasCurrency || t.hasDecimals);
      const pool = preferred.length > 0 ? preferred : money;
      const chosen = options.pick === 'first' ? pool[0] : pool[pool.length - 1];
      const absVal = Math.abs(chosen.value);

      if (absVal > 0 || options.allowZero) {
        return { value: round2(absVal), found: true, lineIndex: i };
      }
    }
  }
  return { value: 0, found: false, lineIndex: -1 };
}

/**
 * Parses Czech / EU / UK VAT summary tables ("Rekapitulace DPH"):
 * e.g.:
 *   "21 %    10 000,00    2 100,00    12 100,00"
 *   "12 %     2 000,00      240,00     2 240,00"
 *   "Standard 20%   £100.00   £20.00   £120.00"
 * Verifies every row arithmetically so random item lines are never confused with VAT summary rows.
 */
function extractVatSummaryTable(lines: string[]): VatSummaryBreakdown | null {
  const validRates = new Set([0, 5, 10, 12, 15, 19, 20, 21, 23]);
  const rowsByRate = new Map<number, { base: number; vat: number; gross: number }>();

  // Scan bottom-most 65% of document (VAT summary sits at the bottom)
  const startIdx = Math.max(0, Math.floor(lines.length * 0.2));

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (isTableHeaderLine(line)) continue;

    // Must contain an explicit VAT percentage token like "21%", "21 %", "20.0%", "12%", "0%"
    const rateMatch = line.match(
      /(?:sazba|dph|vat|z[aá]kladn[ií]|sn[ií][zž]en[aá]|osvobozen[oé]|standard|reduced|zero)?\s*(?<![\d.,])(\d{1,2})(?:[.,]0+)?\s*%/i
    );
    if (!rateMatch) continue;

    const rate = Number(rateMatch[1]);
    if (!validRates.has(rate)) continue;

    // Skip lines that look like product item rows with quantity units (e.g. "10 ks ... 21% ...")
    if (/\b\d+\s*(ks|kus|bal|kg|pcs|pc|box|pack|hod|m2|m²)\b/i.test(line)) {
      continue;
    }

    const tailAfterRate = line.slice((rateMatch.index || 0) + rateMatch[0].length);
    const tailMoney = filterMoneyTokens(extractAmountTokens(tailAfterRate));
    const allMoney = filterMoneyTokens(extractAmountTokens(line));
    const nums = (tailMoney.length >= 2 ? tailMoney : allMoney).map((t) => Math.abs(t.value));

    if (nums.length >= 3) {
      // Take the last 3 numeric columns: [base, vat, gross]
      const [base, vat, gross] = nums.slice(-3);
      const sumOk = Math.abs(base + vat - gross) <= Math.max(0.1, gross * 0.015);
      const rateOk =
        rate === 0
          ? vat <= 0.05 && base > 0
          : base > 0 && Math.abs((base * rate) / 100 - vat) <= Math.max(1.5, vat * 0.06);
      if (sumOk && rateOk) {
        rowsByRate.set(rate, { base: round2(base), vat: round2(vat), gross: round2(gross) });
        continue;
      }
    }

    if (nums.length === 2) {
      const [a, b] = nums;
      if (rate > 0 && a > 0 && Math.abs((a * rate) / 100 - b) <= Math.max(1.5, b * 0.06)) {
        // [base, vat]
        rowsByRate.set(rate, { base: round2(a), vat: round2(b), gross: round2(a + b) });
        continue;
      }
      if (rate > 0 && a > 0 && Math.abs(a * (1 + rate / 100) - b) <= Math.max(1.5, b * 0.03)) {
        // [base, gross]
        rowsByRate.set(rate, { base: round2(a), vat: round2(b - a), gross: round2(b) });
        continue;
      }
      if (rate === 0 && a > 0 && b <= 0.05) {
        // [base, 0.00]
        rowsByRate.set(0, { base: round2(a), vat: 0, gross: round2(a) });
        continue;
      }
      if (rate === 0 && a > 0 && Math.abs(a - b) <= 0.05) {
        // [base, gross]
        rowsByRate.set(0, { base: round2(a), vat: 0, gross: round2(a) });
        continue;
      }
    }
  }

  if (rowsByRate.size === 0) return null;

  let base21 = 0;
  let vat21 = 0;
  let base12 = 0;
  let vat12 = 0;
  let base0 = 0;
  let otherBase = 0;
  let otherVat = 0;
  let otherRate = 0;

  for (const [rate, row] of rowsByRate.entries()) {
    if (rate === 21) {
      base21 = round2(base21 + row.base);
      vat21 = round2(vat21 + row.vat);
    } else if (rate === 12 || rate === 10 || rate === 15) {
      base12 = round2(base12 + row.base);
      vat12 = round2(vat12 + row.vat);
    } else if (rate === 0) {
      base0 = round2(base0 + row.base);
    } else {
      otherBase = round2(otherBase + row.base);
      otherVat = round2(otherVat + row.vat);
      otherRate = rate;
    }
  }

  const sumBase = round2(base21 + base12 + base0 + otherBase);
  const sumVat = round2(vat21 + vat12 + otherVat);
  const sumGross = round2(sumBase + sumVat);
  if (sumGross <= 0) return null;

  return {
    base21,
    vat21,
    base12,
    vat12,
    base0,
    otherBase,
    otherVat,
    otherRate,
    sumBase,
    sumVat,
    sumGross,
    rowCount: rowsByRate.size,
  };
}

/**
 * Fallback multi-item sum for invoices where items have descriptions + prices on multiple lines
 * (e.g., UK/GBP invoices with "Item A   £45.00" / "Item B   2  £30.00  £60.00")
 * when structured qty+unit parsing missed lines without units.
 */
function sumFallbackPricedItemLines(lines: string[], stopBeforeLineIdx: number): { count: number; sum: number } {
  const limit = stopBeforeLineIdx > 0 ? stopBeforeLineIdx : lines.length;
  const skipMetaRe =
    /(subtotal|sub-?total|total|celkem|k\s+[uú]hrad|dph|vat|tax|shipping\s+tax|balance|amount\s+due|invoice\s*(?:no|num|#|date)|due\s*date|datum|splatnost|iban|swift|bic|sort\s*code|account|ičo|ico|dič|dic|vat\s*reg|company\s*no|strana|page\s+\d)/i;

  let count = 0;
  let sum = 0;
  for (let i = 0; i < limit; i++) {
    const line = lines[i].trim();
    if (line.length < 6 || isTableHeaderLine(line) || skipMetaRe.test(line)) continue;

    // Must contain some product/service text (letters) AND end with a currency/decimal amount
    const letters = line.replace(/[^a-zA-ZáčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/g, '');
    if (letters.length < 3) continue;

    const money = filterMoneyTokens(extractAmountTokens(line)).filter(
      (t) => t.value > 0 && (t.hasCurrency || t.hasDecimals)
    );
    if (money.length === 0) continue;

    // Take the rightmost monetary value on the line (line total)
    const lineTotal = money[money.length - 1].value;
    if (lineTotal > 0) {
      sum = round2(sum + lineTotal);
      count += 1;
    }
  }
  return { count, sum };
}

function snapVatRate(impliedPercent: number): number {
  const standardRates = [0, 5, 10, 12, 15, 19, 20, 21, 23];
  for (const std of standardRates) {
    if (Math.abs(impliedPercent - std) <= 1.2) return std;
  }
  return Math.max(0, Math.round(impliedPercent));
}

function guessCategory(text: string, supplierName: string): ExpenseCategory {
  const hay = `${supplierName} ${text}`.toLowerCase();
  if (/(benzina|orlen|mol|shell|omv|tank\s*ono|pohonn[eé]\s*hmot|nafta|natural\s*95|diesel)/i.test(hay)) {
    return 'PHM';
  }
  if (/(ppl|dpd|gls|z[aá]silkovna|packeta|česk[aá]\s*po[sš]ta|dhl|ups|fedex|doprav[an]|po[sš]tovn[eé]|p[rř]eprav|shipping|freight|courier)/i.test(hay)) {
    return 'DOPRAVA';
  }
  if (/(google\s*ads|meta\s*platforms|facebook|seznam\.cz|sklik|heureka|zbo[zž][ií]\.cz|marketing|reklam)/i.test(hay)) {
    return 'MARKETING';
  }
  if (/(o2\s*czech|t-mobile|vodafone|wedos|shoptet|forpsi|microsoft|adobe|google\s*cloud|aws|amazon\s*web|hosting|dom[eé]n|internet|telefon|software|saas)/i.test(hay)) {
    return 'IT_TELEKOM';
  }
  if (/(čez|cez|pre|innogy|e\.on|elekt[rř]in|plyn|vodn[eé]|sto[cč]n[eé]|energi)/i.test(hay)) {
    return 'ENERGIE';
  }
  if (/(n[aá]jem|pron[aá]jem|n[aá]jemn[eé]|rent)/i.test(hay)) {
    return 'NAJEM';
  }
  if (/(ú[cč]etn|da[nň]ov[eé]\s*porad|advok[aá]t|konzultac|slu[zž]b|consulting|service)/i.test(hay)) {
    return 'SLUZBY';
  }
  if (/(zbo[zž][ií]|velkoobchod|dodac[ií]\s*list|materi[aá]l|wholesale|goods)/i.test(hay)) {
    return 'ZBOZI';
  }
  return 'OSTATNI';
}

function guessDocumentType(text: string, fileName: string): ExpenseDocumentType {
  const hay = `${fileName} ${text.slice(0, 1200)}`.toLowerCase();
  if (/opravn[yý]\s+da[nň]ov[yý]\s+doklad|dobropis|credit\s*note/.test(hay)) return 'CREDIT_NOTE';
  if (/z[aá]lohov[aá]\s+faktura|proforma|v[yý]zva\s+k\s+platb/.test(hay)) return 'PROFORMA';
  if (/zjednodu[sš]en[yý]\s+da[nň]ov[yý]\s+doklad|ú[cč]tenka|paragon|prodejka|pokladn[ií]\s+doklad|receipt/.test(hay)) {
    return 'RECEIPT';
  }
  return 'RECEIVED_INVOICE';
}

function guessPaymentMethod(text: string, docType: ExpenseDocumentType): PaymentMethod {
  const hay = text.toLowerCase();
  if (/platebn[ií]\s*kart|kartou|visa|mastercard|apple\s*pay|gpay|credit\s*card|debit\s*card/.test(hay)) {
    return 'CARD';
  }
  if (/hotov[eě]|v\s+hotovosti|pokladn|cash/.test(hay)) return 'CASH';
  return docType === 'RECEIPT' ? 'CARD' : 'BANK_TRANSFER';
}

function extractSupplierIdentity(
  text: string,
  ownCompanyIco?: string,
  ownCompanyDic?: string
): { ico: string; dic: string } {
  const ownIcoClean = String(ownCompanyIco || '').replace(/\D/g, '');
  const ownDicClean = String(ownCompanyDic || '').replace(/\s+/g, '').toUpperCase();

  let ico = '';
  let dic = '';

  const icoRegex = /\bI[ČC]O?\s*[:.]?\s*(\d{8})\b/gi;
  for (const m of text.matchAll(icoRegex)) {
    const candidate = m[1];
    if (candidate && candidate !== ownIcoClean) {
      ico = candidate;
      break;
    }
  }

  const dicRegex = /\b(?:DI[ČC]|VAT\s*(?:ID|NO\.?|NUMBER|REG\.?\s*NO\.?))\s*[:.]?\s*([A-Z]{2}\s*[\dA-Z]{8,12})\b/gi;
  for (const m of text.matchAll(dicRegex)) {
    const candidate = m[1].replace(/\s+/g, '').toUpperCase();
    if (candidate && candidate !== ownDicClean) {
      dic = candidate;
      break;
    }
  }

  if (!ico && dic.startsWith('CZ') && dic.length === 10) {
    const derived = dic.slice(2);
    if (derived !== ownIcoClean) ico = derived;
  }

  return { ico, dic };
}

function extractBankAccount(text: string, ownBankAccount?: string): string {
  const ownClean = String(ownBankAccount || '').replace(/\s+/g, '');
  const accRegex = /\b((?:\d{1,6}-)?\d{2,10}\/\d{4})\b/g;
  for (const m of text.matchAll(accRegex)) {
    const candidate = m[1];
    if (candidate && candidate !== ownClean) {
      return candidate;
    }
  }
  const ibanRegex = /\b([A-Z]{2}\d{2}[A-Z0-9]{12,26})\b/g;
  for (const m of text.matchAll(ibanRegex)) {
    if (m[1] && m[1] !== ownClean) return m[1];
  }
  return '';
}

function extractVariableSymbol(text: string, docNumber: string): string {
  const vsMatch = text.match(/(?:Variabiln[ií]\s*symbol|Var\.?\s*sym\.?|VS)\s*[:.#-]?\s*(\d{3,12})/i);
  if (vsMatch) return vsMatch[1];
  const digits = docNumber.replace(/\D/g, '');
  return digits.length >= 3 && digits.length <= 12 ? digits : '';
}

/**
 * Extracts a received invoice or receipt 100% locally in the browser (no Gemini API, zero 503s).
 * Supports ISDOC XML (exact), digital PDF (PDF.js), scanned PDF & photos (Tesseract OCR),
 * Czech & international currencies (CZK, EUR, GBP, USD, PLN), VAT summary tables, and ARES lookup.
 */
export async function extractExpenseLocally(
  file: File,
  options: {
    companyId: string;
    vatPayer: boolean;
    ownCompanyIco?: string;
    ownCompanyDic?: string;
    ownBankAccount?: string;
    onProgress?: (label: string) => void;
  }
): Promise<LocalExpenseExtractionResult> {
  const lower = file.name.toLowerCase();
  const today = toIsoDate();

  // 1. Direct ISDOC XML -> exact 100% structured parse
  if (lower.endsWith('.isdoc') || lower.endsWith('.xml') || file.type.includes('xml')) {
    const xmlText = await file.text();
    if (lower.endsWith('.isdoc') || xmlText.includes('isdoc.cz') || /<Invoice[\s>]/i.test(xmlText.slice(0, 3000))) {
      const { parseIsdocXmlToExpense } = await import('./isdocAndTaxXml');
      const parsed = parseIsdocXmlToExpense(xmlText);
      if (parsed) {
        return {
          method: 'ISDOC_XML',
          draft: {
            ...parsed,
            companyId: options.companyId,
            category: guessCategory(parsed.description, parsed.supplierName),
            status: 'UNPAID',
            deductibleVat: options.vatPayer,
            paidDate: '',
            note: 'Importováno z ISDOC XML (bez OCR)',
            sourceFileName: file.name,
          },
        };
      }
    }
  }

  // 2. PDF / Image / Pohoda XML via localDocumentReader (PDF.js + Tesseract OCR + CNB)
  const local = await extractFileLocally(file, {
    ownCompanyIco: options.ownCompanyIco,
    onProgress: options.onProgress,
  });

  const rawText = local.rawText || '';
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/\u00A0/g, ' ').trim())
    .filter(Boolean);
  const note = local.note;

  const { ico: textIco, dic: textDic } = extractSupplierIdentity(
    rawText,
    options.ownCompanyIco,
    options.ownCompanyDic
  );
  const supplierIco = (note.supplierIco || textIco || '').replace(/\D/g, '').slice(0, 8);
  let supplierDic = textDic;
  let supplierName = (note.supplierName || '').trim();

  // Enrich supplier name & DIČ from official ARES when Czech IČO is detected
  if (supplierIco.length === 8) {
    try {
      const aresResp = await apiFetch(`/api/ares/${encodeURIComponent(supplierIco)}`);
      if (aresResp.ok) {
        const ares = (await aresResp.json()) as { name?: string; dic?: string };
        if (ares.name) supplierName = ares.name;
        if (ares.dic && !supplierDic) supplierDic = ares.dic;
      }
    } catch {
      // Non-fatal
    }
  }

  if (!supplierName) {
    supplierName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Neznámý dodavatel';
  }

  const documentType = guessDocumentType(rawText, file.name);
  const paymentMethod = guessPaymentMethod(rawText, documentType);
  const documentNumber = (
    note.documentNumber ||
    rawText.match(/(?:Faktura|Da[nň]ov[yý]\s*doklad|Doklad|Proforma|Invoice)\s*(?:[cč]\.?|nummer|number|no\.?|#)?\s*[:#-]?\s*([A-Z0-9/-]{4,24})/i)?.[1] ||
    ''
  ).trim();
  const variableSymbol = extractVariableSymbol(rawText, documentNumber);
  const supplierBankAccount = extractBankAccount(rawText, options.ownBankAccount);

  const issueDate =
    findDateByLabels(rawText, [
      /datum\s+vystaven[ií]/i,
      /vystaveno/i,
      /invoice\s*date/i,
      /issue\s*date/i,
      /tax\s*point/i,
    ]) || today;
  const taxDate =
    findDateByLabels(rawText, [
      /duzp/i,
      /zdaniteln[eé]ho\s+pln[eě]n[ií]/i,
      /tax\s*date/i,
      /tax\s*point/i,
    ]) || issueDate;
  const dueDate =
    findDateByLabels(rawText, [
      /datum\s+splatnosti/i,
      /splatnost/i,
      /due\s*date/i,
      /payment\s*due/i,
    ]) || issueDate;

  const currency = (note.currency || 'CZK').toUpperCase();
  const exchangeRate = currency === 'CZK' ? 1 : Number(note.exchangeRate || 1) || 1;
  const reverseCharge =
    /reverse\s*charge|p[rř]enesen[aá]\s+da[nň]ov[aá]|intra-?community\s+supply|article\s+196/i.test(rawText);
  const explicitZeroVat =
    reverseCharge ||
    /nen[ií]\s+pl[aá]tcem\s+dph|nepl[aá]tce\s+dph|zero[\s-]*rated|exempt\s+from\s+vat|no\s+vat\s+charged|vat\s+0(?:\.0+)?\s*%/i.test(
      rawText
    );

  // 3. Extract verified VAT summary breakdown table (handles multi-rate Czech 21% + 12% + 0% and UK 20%!)
  const vatSummary = extractVatSummaryTable(lines);

  // 4. Bottom-up labeled financial extraction (Czech + English/GBP/EUR/USD)
  const totalRes = findLabeledAmount(
    lines,
    [
      /celkem\s+k\s+[uú]hrad[eě]\s*[:.]?/i,
      /[cč][aá]stka\s+k\s+[uú]hrad[eě]\s*[:.]?/i,
      /k\s+[uú]hrad[eě]\s*[:.]?/i,
      /k\s+zaplacen[ií]\s*[:.]?/i,
      /celkem\s+s\s+dph\s*[:.]?/i,
      /celkov[aá]\s+[cč][aá]stka\s*[:.]?/i,
      /grand\s+total\s*[:.]?/i,
      /invoice\s+total\s*[:.]?/i,
      /total\s+(?:amount\s+due|amount|due|payable|incl\.?\s*vat|including\s*vat|inc\.?\s*vat)\s*[:.]?/i,
      /(?:amount|balance)\s+(?:due|payable)\s*[:.]?/i,
      /total\s+(?:\(?(?:gbp|eur|usd|czk|pln)\)?)\s*[:.]?/i,
      /^\s*celkem\b(?!\s+bez\s+dph|\s+dph)\s*[:.]?/i,
      /^\s*total\b(?!\s+(?:net|vat|tax|excl|excluding|before|weight|qty|quantity|items|units))\s*[:.]?/i,
    ],
    { pick: 'last' }
  );

  const netRes = findLabeledAmount(
    lines,
    [
      /celkem\s+bez\s+dph\s*[:.]?/i,
      /z[aá]klad\s+(?:dan[eě]|dph)\s*(?:celkem)?\s*[:.]?/i,
      /sou[cč]et\s+bez\s+dph\s*[:.]?/i,
      /bez\s+dph\s*[:.]?/i,
      /sub[\s-]*total\s*[:.]?/i,
      /(?:net\s+total|total\s+net|net\s+amount|goods\s+total)\s*[:.]?/i,
      /total\s+(?:excl\.?|excluding|ex\.?|before)\s+(?:vat|tax)\s*[:.]?/i,
    ],
    { pick: 'first' }
  );

  const vatRes = findLabeledAmount(
    lines,
    [
      /dph\s+celkem\s*[:.]?/i,
      /celkem\s+dph\s*[:.]?/i,
      /da[nň]\s+celkem\s*[:.]?/i,
      /v[yý][sš]e\s+dph\s*[:.]?/i,
      /[cč][aá]stka\s+dph\s*[:.]?/i,
      /total\s+(?:vat|tax)\s*[:.]?/i,
      /(?:vat|tax)\s+total\s*[:.]?/i,
      /(?:standard|uk)\s+vat\s*(?:\(?\d{1,2}(?:[.,]\d+)?\s*%\)?)?\s*[:.]?/i,
      /^\s*\d{1,2}(?:[.,]\d+)?\s*%\s*(?:vat|dph|tax)\s*[:.]?/i,
      /^\s*(?:dph|vat)\s*(?:\(?\d{1,2}(?:[.,]\d+)?\s*%\)?|@\s*\d{1,2}(?:[.,]\d+)?\s*%)?\s*[:.]?/i,
    ],
    { pick: 'last', allowZero: true }
  );

  let totalWithVat = totalRes.found ? totalRes.value : 0;
  let amountWithoutVat = netRes.found ? netRes.value : 0;
  let vatAmount = vatRes.found ? vatRes.value : 0;
  let vatExplicitlyFound = vatRes.found;

  // 5. Compute sum of ALL parsed line items (from localInvoiceParser + fallback line scanner)
  const itemsNet = round2(
    note.items.reduce(
      (s, it) => s + Math.max(0, it.quantity) * Math.max(0, it.originalPurchasePrice ?? it.purchasePrice),
      0
    )
  );
  const itemsVat = round2(
    note.items.reduce(
      (s, it) =>
        s +
        Math.max(0, it.quantity) *
          Math.max(0, it.originalPurchasePrice ?? it.purchasePrice) *
          ((it.vatRate || 0) / 100),
      0
    )
  );
  const itemsGross = round2(itemsNet + itemsVat);

  const summaryStartLine = [netRes.lineIndex, vatRes.lineIndex, totalRes.lineIndex]
    .filter((idx) => idx >= 0)
    .sort((a, b) => a - b)[0] ?? lines.length;
  const fallbackItems = sumFallbackPricedItemLines(lines, summaryStartLine);

  // 6. Reconcile amounts using mathematical verification
  let base21 = 0;
  let vat21 = 0;
  let base12 = 0;
  let vat12 = 0;
  let base0 = 0;
  let vatRate = currency === 'CZK' ? 21 : 0;

  // Prefer verified VAT summary table when present and consistent with total (or when total is missing/smaller)
  const useVatSummary =
    vatSummary !== null &&
    (totalWithVat === 0 ||
      Math.abs(vatSummary.sumGross - totalWithVat) <= Math.max(1.5, totalWithVat * 0.025) ||
      vatSummary.sumGross > totalWithVat * 1.05);

  if (useVatSummary && vatSummary) {
    amountWithoutVat = vatSummary.sumBase;
    vatAmount = vatSummary.sumVat;
    totalWithVat = vatSummary.sumGross;
    base21 = vatSummary.base21;
    vat21 = vatSummary.vat21;
    base12 = vatSummary.base12;
    vat12 = vatSummary.vat12;
    base0 = vatSummary.base0;
    vatExplicitlyFound = true;
    if (vatSummary.otherBase > 0 && vatSummary.otherRate > 0) {
      vatRate = vatSummary.otherRate;
    } else if (vatSummary.base21 > 0) {
      vatRate = 21;
    } else if (vatSummary.base12 > 0) {
      vatRate = 12;
    } else {
      vatRate = 0;
    }
  } else {
    // If labeled total accidentally captured a smaller single row while multiple parsed items sum higher,
    // use the multi-item sum instead (fixes multi-item GBP/foreign invoices where a weak total matched 1 item).
    if (
      totalWithVat > 0 &&
      note.items.length >= 2 &&
      itemsNet > totalWithVat * 1.1 &&
      !netRes.found
    ) {
      amountWithoutVat = itemsNet;
      if (vatExplicitlyFound && vatAmount >= 0 && vatAmount < itemsNet * 0.4) {
        totalWithVat = round2(amountWithoutVat + vatAmount);
      } else {
        totalWithVat = 0;
      }
    }

    // If neither labeled total nor net were found, use parsed items or fallback multi-item lines
    if (totalWithVat === 0 && amountWithoutVat === 0) {
      if (itemsNet > 0 && (note.items.length >= fallbackItems.count || itemsNet >= fallbackItems.sum * 0.85)) {
        amountWithoutVat = itemsNet;
        if (vatExplicitlyFound) {
          totalWithVat = round2(amountWithoutVat + vatAmount);
        } else if (explicitZeroVat || currency !== 'CZK') {
          vatAmount = 0;
          totalWithVat = itemsNet;
        } else {
          vatAmount = itemsVat;
          totalWithVat = itemsGross;
        }
      } else if (fallbackItems.sum > 0) {
        if (vatExplicitlyFound && vatAmount > 0) {
          amountWithoutVat = fallbackItems.sum;
          totalWithVat = round2(amountWithoutVat + vatAmount);
        } else {
          totalWithVat = fallbackItems.sum;
        }
      }
    }

    // Reconcile the triad (amountWithoutVat, vatAmount, totalWithVat)
    if (amountWithoutVat > 0 && totalWithVat > 0) {
      if (totalWithVat < amountWithoutVat - 0.05) {
        // Total was likely misread as a sub-component; trust net + explicit VAT
        totalWithVat = round2(amountWithoutVat + (vatExplicitlyFound ? vatAmount : 0));
      } else {
        const diff = round2(totalWithVat - amountWithoutVat);
        if (!vatExplicitlyFound || Math.abs(diff - vatAmount) > Math.max(0.5, totalWithVat * 0.02)) {
          vatAmount = diff;
        }
      }
    } else if (amountWithoutVat > 0 && totalWithVat === 0) {
      if (vatExplicitlyFound) {
        totalWithVat = round2(amountWithoutVat + vatAmount);
      } else if (explicitZeroVat || currency !== 'CZK') {
        vatAmount = 0;
        totalWithVat = amountWithoutVat;
      } else {
        const rate = rawText.includes('12%') || rawText.includes('12 %')
          ? (!rawText.includes('21%') && !rawText.includes('21 %') ? 12 : 21)
          : 21;
        vatAmount = round2(amountWithoutVat * (rate / 100));
        totalWithVat = round2(amountWithoutVat + vatAmount);
      }
    } else if (totalWithVat > 0 && amountWithoutVat === 0) {
      if (vatExplicitlyFound && vatAmount >= 0 && vatAmount <= totalWithVat * 0.4) {
        amountWithoutVat = round2(totalWithVat - vatAmount);
      } else if (explicitZeroVat || currency !== 'CZK') {
        // Foreign invoice (GBP/EUR/USD) with no explicit VAT line -> 0% VAT (never invent Czech 21%!)
        vatAmount = 0;
        amountWithoutVat = totalWithVat;
      } else {
        const rate =
          (rawText.includes('12%') || rawText.includes('12 %')) &&
          !rawText.includes('21%') &&
          !rawText.includes('21 %')
            ? 12
            : 21;
        amountWithoutVat = round2(totalWithVat / (1 + rate / 100));
        vatAmount = round2(totalWithVat - amountWithoutVat);
      }
    }

    // Derive exact VAT rate from actual reconciled numbers
    if (reverseCharge || vatAmount <= 0.02) {
      vatRate = 0;
      vatAmount = 0;
      if (amountWithoutVat === 0 && totalWithVat > 0) {
        amountWithoutVat = totalWithVat;
      }
    } else if (amountWithoutVat > 0) {
      vatRate = snapVatRate((vatAmount / amountWithoutVat) * 100);
    }

    base21 = !reverseCharge && vatRate === 21 ? amountWithoutVat : 0;
    vat21 = !reverseCharge && vatRate === 21 ? vatAmount : 0;
    base12 = !reverseCharge && vatRate === 12 ? amountWithoutVat : 0;
    vat12 = !reverseCharge && vatRate === 12 ? vatAmount : 0;
    base0 = reverseCharge || vatRate === 0 ? amountWithoutVat : 0;
  }

  // Foreign VAT (e.g. UK 20% GBP VAT) is NOT deductible on Czech DPHDP3 return
  const isCzechVat = currency === 'CZK' || vatRate === 21 || vatRate === 12;
  const deductibleVat = options.vatPayer && !reverseCharge && vatAmount > 0 && isCzechVat;

  const description = note.items.length > 0
    ? note.items
        .slice(0, 3)
        .map((i) => i.name)
        .join(', ')
        .slice(0, 200)
    : '';

  const draft: SaveExpenseInput = {
    companyId: options.companyId,
    documentType,
    category: guessCategory(rawText, supplierName),
    documentNumber,
    variableSymbol,
    supplierName,
    supplierIco,
    supplierDic,
    supplierBankAccount,
    issueDate,
    taxDate,
    dueDate,
    paymentMethod,
    status: documentType === 'RECEIPT' ? 'PAID' : 'UNPAID',
    currency,
    exchangeRate,
    amountWithoutVat: round2(amountWithoutVat),
    vatRate: reverseCharge ? 0 : vatRate,
    vatAmount: reverseCharge ? 0 : round2(vatAmount),
    totalWithVat: round2(totalWithVat),
    base21: round2(base21),
    vat21: round2(vat21),
    base12: round2(base12),
    vat12: round2(vat12),
    base0: round2(base0),
    reverseCharge,
    deductibleVat,
    paidDate: documentType === 'RECEIPT' ? issueDate : '',
    description,
    note:
      note.items.length > 1
        ? `Načteno lokálně (${local.method}, ${note.items.length} položek) bez AI`
        : `Načteno lokálně (${local.method}) bez AI`,
    sourceFileName: file.name,
  };

  return {
    draft,
    method: local.method,
  };
}
